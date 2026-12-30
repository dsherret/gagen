import * as internal from "./internal.ts";
import {
  ComparisonCondition,
  Condition,
  conditions,
  containsStatusCheck,
  type ExpressionSource,
  ExpressionValue,
  FunctionCallCondition,
  hasAnyWrapperOnlySources,
  hasWrapperOnlySources,
  isAlwaysFalse,
  isAlwaysTrue,
  mergeDuplicateSources,
  mergeMatchingAndChildSources,
  mergeMatchingDisjunctiveChildSources,
  mergeMatchingSubtreeSources,
  orConditions,
  propertyAccess,
  RawCondition,
  wrapperSourcesOf,
} from "./expression.ts";
import {
  defineMatrix,
  type ExtractMatrixKeys,
  Matrix,
  matrixDefOf,
  type MatrixWithExprs,
} from "./matrix.ts";
import { type Permissions, serializePermissions } from "./permissions.ts";
import {
  type ConditionLike,
  type ConfigValue,
  crossJobDepsOf,
  isDeadWaitCancelRef,
  normalizeStepLike,
  serializeConditionLike,
  serializeConfigValues,
  Step,
  type StepLike,
  StepRef,
  toCondition,
  unwrapStep,
  unwrapSteps,
} from "./step.ts";

/** A Docker container used as a job `container` or as a job service. */
export interface ServiceContainer {
  image: string;
  credentials?: { username: string; password: string | ExpressionValue };
  env?: Record<string, ConfigValue>;
  ports?: string[];
  volumes?: string[];
  options?: string;
}

/** The runner(s) a job runs on. */
export type RunsOn =
  | string
  | ExpressionValue
  | readonly string[]
  | { group?: string; labels?: string | readonly string[] };

/** Default settings applied to every `run` step of a job or workflow. */
export interface JobDefaults {
  run?: { shell?: string; workingDirectory?: string };
}

/** Configuration shared by every job that runs its own steps. */
export interface StepsJobConfig {
  name?: string | ExpressionValue;
  needs?: Job[];
  if?: ConditionLike;
  permissions?: Permissions;
  concurrency?: { group: string; cancelInProgress?: boolean | string };
  continueOnError?: boolean | string;
  runsOn: RunsOn;
  strategy?: {
    matrix?: unknown;
    failFast?: boolean | ConditionLike;
    maxParallel?: number;
  };
  env?: Record<string, ConfigValue>;
  timeoutMinutes?: number;
  defaults?: JobDefaults;
  environment?:
    | { name: string | ExpressionValue; url?: string }
    | string
    | ExpressionValue;
  services?: Record<string, ServiceContainer>;
  container?: ServiceContainer | string;
}

/** Configuration for a job that calls a reusable workflow. */
export interface ReusableJobConfig {
  name?: string | ExpressionValue;
  needs?: Job[];
  if?: ConditionLike;
  permissions?: Permissions;
  concurrency?: { group: string; cancelInProgress?: boolean | string };
  uses: string;
  with?: Record<string, ConfigValue>;
  secrets?: "inherit" | Record<string, ConfigValue>;
}

/** Configuration for a job, without its identity or steps. */
export type JobConfig =
  | StepsJobConfig
  | (ReusableJobConfig & { continueOnError?: never });

/** A steps job as declared in a `workflow({ jobs })` array. */
export interface StepsJobDef extends StepsJobConfig {
  id?: string;
  steps: StepLike | StepLike[];
  outputs?: Record<string, ExpressionValue>;
}

/** A reusable workflow job as declared in a `workflow({ jobs })` array. */
export interface ReusableJobDef extends ReusableJobConfig {
  id?: string;
}

/** A job as declared in a `workflow({ jobs })` array. */
export type JobDef =
  | StepsJobDef
  | (ReusableJobDef & { continueOnError?: never });

// --- per-job dependency graph ---

interface DirectContext {
  /** Undefined means unconditional (`step(s)`). */
  cond?: ConditionLike;
  /** Top-level listed root step(s) that contributed this context. */
  roots: ReadonlySet<Step<string>>;
  /** True when blocked from widening `contexts` by an unconditional step, kept only for same-root `onlyRoots` forwarding. */
  unwidened?: boolean;
  /** True when minimal-subset root enumeration hit its cap, so `roots` may omit an unsafe conjunctive subset. */
  ambiguous?: boolean;
  /** True for Phase-2 `StepRef.dependencies` deliveries whose context widens `dep`'s Phase-1 `dependsOn` edges. */
  widensDep?: boolean;
  fromLeaf?: boolean;
}

/**
 * Live relative conditions carried on a `dependsOn` target edge:
 * - `null`: at least one unguarded edge exists and no status-check or
 *   wrapper-only-source edge exists.
 * - `readonly (ConditionLike | null)[]`: conditional edge relative conditions,
 *   with a leading `null` when an unguarded edge coexists with status-check or
 *   wrapper-only-source edges.
 */
type DepEdgeCondList = readonly (ConditionLike | null)[] | null;

/**
 * Immutable relative-condition state for a `dependsOn` target edge.
 * `shadowed` retains non-surviving edges suppressed by an unguarded edge, keyed
 * by expression, so a later same-expression surviving twin merges their sources
 * regardless of arrival order.
 */
interface DepEdgeConds {
  readonly live: DepEdgeCondList;
  readonly shadowed?: ReadonlyMap<string, Condition>;
}

const UNGUARDED_DEP_EDGE: DepEdgeConds = { live: null };

interface DepEdgeRootEntry {
  conds: DepEdgeConds;
  roots: Set<Step<string>>;
}

interface Phase1StepDepContext {
  cond: Condition;
  sender: Step<string>;
  senderNeed: Condition;
}

interface GraphEntry {
  deps: Set<Step<string>>;
  /** Relative StepRef conditions carried on each `dependsOn` target edge. */
  depEdgeConditions: Map<Step<string>, DepEdgeConds>;
  /** Per-root `dependsOn` edge conditions so shared roots do not overwrite independent ones. */
  depEdgeEntries?: Map<Step<string>, DepEdgeRootEntry[]>;
  /** Per-encounter `dependsOn` contexts delivered during flattening, with root attribution. */
  initialDepDeliveries?: Map<Step<string>, DirectContext[]>;
  afterDeps: Set<Step<string>>;
  /** individual context conditions from each encounter (OR'd together later) */
  contexts: ConditionLike[];
  /** direct leaf context conditions (used to preserve explicit direct-leaf status checks) */
  leafContexts?: ConditionLike[];
  hasUnconditionalLeaf?: boolean;
  hasUnconditionalContext?: boolean;
  /** contexts from direct listing or already-processed upstream steps */
  directContexts?: DirectContext[];
  /** Phase-2 contexts forwarded from already-processed upstream steps, with root attribution. */
  propagatedDirect?: DirectContext[];
  /** Status-check triggers on globally unconditional steps that still replay `widensDep` `initialDepDeliveries`. */
  uncondTriggerRoots?: DirectContext[];
  /** Phase-1 `dependsOn` contexts carrying live step sources, with exact sender attribution. */
  phase1StepDepContexts?: Phase1StepDepContext[];
  /**
   * Maps a Phase-1 aggregate context expression added by composite flattening
   * to the per-sibling delivered conditions that replace it.
   */
  phase1AggregateSplits?: Map<string, Condition[]>;
}

interface DeferredPhase1Aggregate {
  owner: StepRef<string>;
  dep: Step<string>;
  aggCtx: ConditionLike | undefined;
  relativeCond: ConditionLike;
}

type Phase1SubCollector = Map<
  StepRef<string>,
  Map<Step<string>, Map<string, Condition[]>>
>;

interface FlattenedContribution {
  step: Step<string>;
  relativeCond?: ConditionLike;
}

/**
 * An ordered unit of resolved steps: either a single step (`parallel: false`)
 * or a parallel group whose `steps` run concurrently (`parallel: true`).
 */
interface ResolvedUnit {
  parallel: boolean;
  steps: Step<string>[];
}

function ensureEntry(
  graph: Map<Step<string>, GraphEntry>,
  step: Step<string>,
): GraphEntry {
  let entry = graph.get(step);
  if (!entry) {
    entry = {
      deps: new Set(),
      depEdgeConditions: new Map(),
      afterDeps: new Set(),
      contexts: [],
    };
    graph.set(step, entry);
  }
  return entry;
}

function recordDepEdge(
  entry: GraphEntry,
  dep: Step<string>,
  relativeCond?: ConditionLike,
): void {
  entry.deps.add(dep);
  const existing = entry.depEdgeConditions.get(dep);
  const { next, changed } = mergeDepEdgeConds(existing, relativeCond);
  if (changed) {
    entry.depEdgeConditions.set(dep, next);
  }
}

/**
 * Records a context condition for a graph entry. Contexts from multiple
 * encounters are collected and combined later (via combineContexts) to
 * properly factor out shared terms.
 *
 * A direct unconditional leaf (`isLeaf` with `undefined` or source-free
 * `conditions.isTrue()`) blocks status-check propagation from `dependsOn` and
 * Phase-2 condition-source edges, while unconditional `dependsOn` encounters
 * record `conditions.isTrue()` so they combine with sibling status checks via
 * `success() || ...`.
 */
function applyContextCondition(
  entry: GraphEntry,
  context?: ConditionLike,
  isLeaf = false,
): void {
  const uncond = isUnconditionalCond(context);
  if (isLeaf) {
    if (uncond) {
      entry.hasUnconditionalLeaf = true;
      const directStatusLeafs = entry.leafContexts?.filter((c) =>
        containsStatusCheck(toCondition(c))
      ) ?? [];
      if (directStatusLeafs.length === 0) {
        entry.contexts = [];
        entry.hasUnconditionalContext = true;
        if (entry.directContexts) {
          const kept: DirectContext[] = [];
          for (const dc of entry.directContexts) {
            pushDirectContextForEntry(
              kept,
              dc.cond,
              dc.roots,
              true,
              false,
              Boolean(dc.ambiguous),
              Boolean(dc.fromLeaf),
            );
          }
          entry.directContexts = kept;
        }
        if (entry.propagatedDirect) {
          const kept: DirectContext[] = [];
          for (const dc of entry.propagatedDirect) {
            pushDirectContextForEntry(
              kept,
              dc.cond,
              dc.roots,
              true,
              true,
              Boolean(dc.ambiguous),
            );
          }
          entry.propagatedDirect = kept;
        }
      } else {
        entry.hasUnconditionalContext = false;
        entry.contexts = [conditions.isTrue(), ...directStatusLeafs];
        if (entry.directContexts) {
          const kept: DirectContext[] = [];
          for (const dc of entry.directContexts) {
            if (dc.fromLeaf) {
              pushDirectContextForEntry(
                kept,
                dc.cond ?? conditions.isTrue(),
                dc.roots,
                false,
                false,
                Boolean(dc.ambiguous),
                true,
              );
            } else {
              pushDirectContextForEntry(
                kept,
                dc.cond,
                dc.roots,
                true,
                false,
                Boolean(dc.ambiguous),
              );
            }
          }
          entry.directContexts = kept;
        }
        if (entry.propagatedDirect) {
          const kept: DirectContext[] = [];
          for (const dc of entry.propagatedDirect) {
            pushDirectContextForEntry(
              kept,
              dc.cond,
              dc.roots,
              true,
              true,
              Boolean(dc.ambiguous),
            );
          }
          entry.propagatedDirect = kept;
        }
      }
      return;
    }
    entry.leafContexts ??= [];
    entry.leafContexts.push(context!);
    if (entry.hasUnconditionalLeaf) {
      if (containsStatusCheck(toCondition(context!))) {
        if (entry.hasUnconditionalContext) {
          entry.hasUnconditionalContext = false;
          entry.contexts = [conditions.isTrue(), context!];
          if (entry.directContexts) {
            for (const dc of entry.directContexts) {
              if (dc.cond == null) dc.cond = conditions.isTrue();
            }
          }
        } else {
          entry.contexts.push(context!);
        }
      }
      return;
    }
    entry.contexts.push(context!);
    return;
  }

  if (entry.hasUnconditionalContext || entry.hasUnconditionalLeaf) return;
  entry.contexts.push(uncond ? conditions.isTrue() : context!);
}

function recordDepEdgeEntry(
  entry: GraphEntry,
  dep: Step<string>,
  relativeCond: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>> | undefined,
): void {
  if (!roots || roots.size === 0) return;
  entry.depEdgeEntries ??= new Map();
  let list = entry.depEdgeEntries.get(dep);
  if (!list) {
    list = [];
    entry.depEdgeEntries.set(dep, list);
  }
  const item = list.find((e) => sameStepSet(e.roots, roots));
  if (!item) {
    list.push({
      conds: mergeDepEdgeConds(undefined, relativeCond).next,
      roots: new Set(roots),
    });
    return;
  }
  const { next, changed } = mergeDepEdgeConds(item.conds, relativeCond);
  if (changed) {
    item.conds = next;
  }
}

/**
 * Merges a `dependsOn` edge condition (`undefined` for unguarded) into an
 * existing `DepEdgeConds` without mutating `existing`, preserving status-check
 * and wrapper-only-source edges alongside unguarded (`null`) edges and merging
 * duplicate-expression sources regardless of edge arrival order.
 */
function mergeDepEdgeConds(
  existing: DepEdgeConds | undefined,
  relativeCond?: ConditionLike,
): {
  next: DepEdgeConds;
  changed: boolean;
  added: DepEdgeCondList | undefined;
} {
  if (relativeCond == null) {
    if (existing === undefined) {
      return { next: UNGUARDED_DEP_EDGE, changed: true, added: null };
    }
    if (existing.live === null || existing.live.includes(null)) {
      return { next: existing, changed: false, added: undefined };
    }
    const keptConds: ConditionLike[] = [];
    let shadowed: Map<string, Condition> | undefined;
    for (const c of existing.live) {
      if (c == null) continue;
      const cond = toCondition(c);
      if (survivesUnguardedDepEdge(cond)) {
        keptConds.push(c);
      } else {
        shadowed ??= new Map(existing.shadowed);
        const expr = cond.toExpression();
        const prev = shadowed.get(expr);
        shadowed.set(expr, prev ? mergeDuplicateSources(prev, cond) : cond);
      }
    }
    const nextShadowed = shadowed ?? existing.shadowed;
    const next: DepEdgeConds = keptConds.length === 0
      ? (nextShadowed
        ? { live: null, shadowed: nextShadowed }
        : UNGUARDED_DEP_EDGE)
      : nextShadowed
      ? { live: [null, ...keptConds], shadowed: nextShadowed }
      : { live: [null, ...keptConds] };
    return { next, changed: true, added: null };
  }
  const cond = toCondition(relativeCond);
  if (existing === undefined) {
    return {
      next: { live: [relativeCond] },
      changed: true,
      added: [relativeCond],
    };
  }
  const expr = cond.toExpression();
  if (existing.live !== null) {
    const idx = existing.live.findIndex(
      (c) => c != null && toCondition(c).toExpression() === expr,
    );
    if (idx !== -1) {
      const prev = toCondition(existing.live[idx]!);
      const merged = mergeDuplicateSources(prev, cond);
      if (merged === prev) {
        return { next: existing, changed: false, added: undefined };
      }
      const nextLive = [...existing.live];
      nextLive[idx] = merged;
      return {
        next: existing.shadowed
          ? { live: nextLive, shadowed: existing.shadowed }
          : { live: nextLive },
        changed: true,
        added: [merged],
      };
    }
  }
  const hasUnguarded = existing.live === null || existing.live.includes(null);
  const prevShadow = existing.shadowed?.get(expr);
  const merged = prevShadow ? mergeDuplicateSources(prevShadow, cond) : cond;
  if (hasUnguarded && !survivesUnguardedDepEdge(merged)) {
    if (merged === prevShadow) {
      return { next: existing, changed: false, added: undefined };
    }
    const nextShadowed = new Map(existing.shadowed);
    nextShadowed.set(expr, merged);
    return {
      next: { live: existing.live, shadowed: nextShadowed },
      changed: true,
      added: undefined,
    };
  }
  const toAdd: ConditionLike = prevShadow ? merged : relativeCond;
  let nextShadowed = existing.shadowed;
  if (prevShadow) {
    const trimmed = new Map(existing.shadowed);
    trimmed.delete(expr);
    nextShadowed = trimmed.size > 0 ? trimmed : undefined;
  }
  const nextLive: (ConditionLike | null)[] = existing.live === null
    ? [null, toAdd]
    : [...existing.live, toAdd];
  return {
    next: nextShadowed
      ? { live: nextLive, shadowed: nextShadowed }
      : { live: nextLive },
    changed: true,
    added: [toAdd],
  };
}

function mergeDepEdgeCondsPair(
  existing: DepEdgeConds | undefined,
  incoming: DepEdgeConds,
): DepEdgeConds {
  if (existing === undefined) return incoming;
  let merged: DepEdgeConds | undefined = existing;
  if (incoming.live === null) {
    merged = mergeDepEdgeConds(merged, undefined).next;
  } else {
    for (const c of incoming.live) {
      merged = mergeDepEdgeConds(merged, c ?? undefined).next;
    }
  }
  if (incoming.shadowed) {
    for (const s of incoming.shadowed.values()) {
      merged = mergeDepEdgeConds(merged, s).next;
    }
  }
  return merged!;
}

function survivesUnguardedDepEdge(cond: Condition): boolean {
  return containsStatusCheck(cond) || hasAnyWrapperOnlySources(cond);
}

function sameStepSet(
  a: ReadonlySet<Step<string>>,
  b: ReadonlySet<Step<string>>,
): boolean {
  if (a.size !== b.size) return false;
  for (const s of a) {
    if (!b.has(s)) return false;
  }
  return true;
}

function isStepSetSubset(
  sub: ReadonlySet<Step<string>>,
  sup: ReadonlySet<Step<string>>,
): boolean {
  if (sub.size > sup.size) return false;
  for (const s of sub) {
    if (!sup.has(s)) return false;
  }
  return true;
}

function pushDirectContext(
  list: DirectContext[],
  context: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>>,
  unwidened = false,
  ambiguous = false,
  widensDep = false,
  fromLeaf = false,
): void {
  if (roots.size === 0) return;
  let normalized: Condition | undefined;
  if (context != null) {
    const cond = toCondition(context);
    if (isAlwaysFalse(cond)) return;
    normalized = cond;
  }
  const expr = normalized?.toExpression();
  for (const existing of list) {
    if (!sameStepSet(existing.roots, roots)) continue;
    if (existing.cond == null && normalized == null) {
      if (!unwidened) existing.unwidened = undefined;
      if (ambiguous) existing.ambiguous = true;
      if (widensDep) existing.widensDep = true;
      if (fromLeaf) existing.fromLeaf = true;
      return;
    }
    if (
      existing.cond != null &&
      normalized != null &&
      toCondition(existing.cond).toExpression() === expr
    ) {
      existing.cond = mergeDuplicateSources(
        toCondition(existing.cond),
        normalized,
      );
      if (!unwidened) existing.unwidened = undefined;
      if (ambiguous) existing.ambiguous = true;
      if (widensDep) existing.widensDep = true;
      if (fromLeaf) existing.fromLeaf = true;
      return;
    }
  }
  const dc: DirectContext = { cond: normalized, roots: new Set(roots) };
  if (unwidened) dc.unwidened = true;
  if (ambiguous) dc.ambiguous = true;
  if (widensDep) dc.widensDep = true;
  if (fromLeaf) dc.fromLeaf = true;
  list.push(dc);
}

function pushDirectContextForEntry(
  list: DirectContext[],
  context: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>>,
  dropStatusChecks: boolean,
  unwidened = false,
  ambiguous = false,
  fromLeaf = false,
): void {
  if (roots.size === 0) return;
  if (context == null) {
    pushDirectContext(
      list,
      undefined,
      roots,
      unwidened,
      ambiguous,
      false,
      fromLeaf,
    );
    return;
  }
  const cond = toCondition(context);
  if (isAlwaysFalse(cond)) return;
  // an unconditional listing blocks status-check propagation, so drop
  // status-check disjuncts while keeping non-status disjuncts inside factored
  // conjunctions
  if (dropStatusChecks && containsStatusCheck(cond)) {
    for (const branch of stripUncondStatusBranches(cond)) {
      pushDirectContext(
        list,
        branch,
        roots,
        unwidened,
        ambiguous,
        false,
        fromLeaf,
      );
    }
    return;
  }
  pushDirectContext(list, cond, roots, unwidened, ambiguous, false, fromLeaf);
}

function applyDirectContext(
  entry: GraphEntry,
  context: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>>,
  ambiguous = false,
  fromLeaf = false,
): void {
  if (roots.size === 0) return;
  entry.directContexts ??= [];
  pushDirectContextForEntry(
    entry.directContexts,
    context,
    roots,
    Boolean(
      entry.hasUnconditionalContext ||
        (entry.hasUnconditionalLeaf && !fromLeaf),
    ),
    false,
    ambiguous,
    fromLeaf,
  );
}

function recordInitialDepDelivery(
  ownerEntry: GraphEntry,
  dep: Step<string>,
  context: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>> | undefined,
  ambiguous = false,
  widensDep = false,
): void {
  if (!roots || roots.size === 0) return;
  if (context != null && isAlwaysFalse(toCondition(context))) return;
  // unconditional dependsOn deliveries propagate isTrue() rather than undefined
  // so they combine via success() || ... with sibling status checks instead of
  // acting like a direct unconditional leaf
  const normalized = isUnconditionalCond(context)
    ? conditions.isTrue()
    : context;
  ownerEntry.initialDepDeliveries ??= new Map();
  let list = ownerEntry.initialDepDeliveries.get(dep);
  if (!list) {
    list = [];
    ownerEntry.initialDepDeliveries.set(dep, list);
  }
  pushDirectContext(list, normalized, roots, false, ambiguous, widensDep);
}

function recordUncondTriggerRoot(
  targetEntry: GraphEntry,
  cond: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>>,
  ambiguous = false,
): void {
  if (
    (!targetEntry.hasUnconditionalContext &&
      !targetEntry.hasUnconditionalLeaf) ||
    cond == null ||
    roots.size === 0
  ) {
    return;
  }
  const c = toCondition(cond);
  if (isDeadCondition(c) || !containsStatusCheck(c)) return;
  for (const branch of splitPropagatedOrBranches(c)) {
    if (!containsStatusCheck(branch) || isDeadCondition(branch)) continue;
    targetEntry.uncondTriggerRoots ??= [];
    pushDirectContext(
      targetEntry.uncondTriggerRoots,
      branch,
      roots,
      false,
      ambiguous,
    );
  }
}

function recordPhase1StepDepContexts(
  depEntry: GraphEntry,
  sender: Step<string>,
  senderCtx: ConditionLike | undefined,
  relativeCond: ConditionLike | undefined,
  forcedDropped?: ReadonlySet<Step<string>>,
): void {
  if (relativeCond == null) return;
  const delivered = combineAndConditions(senderCtx, relativeCond);
  if (delivered == null || isDeadCondition(delivered)) return;
  const senderCond = senderCtx != null
    ? toCondition(senderCtx)
    : conditions.isTrue();
  for (const branch of splitPropagatedOrBranches(toCondition(delivered))) {
    if (!hasLiveStepSource(branch, forcedDropped)) continue;
    const senderNeed = resolveBranchSenderNeed(
      branch,
      senderCond,
      relativeCond,
    );
    depEntry.phase1StepDepContexts ??= [];
    const condExpr = branch.toExpression();
    const needExpr = senderNeed.toExpression();
    const existing = depEntry.phase1StepDepContexts.find(
      (p) =>
        p.sender === sender &&
        p.cond.toExpression() === condExpr &&
        p.senderNeed.toExpression() === needExpr,
    );
    if (existing) {
      existing.cond = mergeDuplicateSources(existing.cond, branch);
    } else {
      depEntry.phase1StepDepContexts.push({
        cond: branch,
        sender,
        senderNeed,
      });
    }
  }
}

function collectPhase1Sub(
  collector: Phase1SubCollector,
  owner: StepRef<string>,
  dep: Step<string>,
  relativeCond: ConditionLike | undefined,
  ownerCtx: ConditionLike | undefined,
): void {
  if (relativeCond == null) return;
  const delivered = combineAndConditions(ownerCtx, relativeCond);
  if (delivered == null || isDeadCondition(delivered)) return;
  const relExpr = toCondition(relativeCond).toExpression();
  let byDep = collector.get(owner);
  if (!byDep) {
    byDep = new Map();
    collector.set(owner, byDep);
  }
  let byRel = byDep.get(dep);
  if (!byRel) {
    byRel = new Map();
    byDep.set(dep, byRel);
  }
  let list = byRel.get(relExpr);
  if (!list) {
    list = [];
    byRel.set(relExpr, list);
  }
  list.push(toCondition(delivered));
}

function recordPhase1AggregateSplit(
  depEntry: GraphEntry,
  aggCtx: ConditionLike | undefined,
  relativeCond: ConditionLike | undefined,
  subConds: readonly Condition[] | undefined,
  forcedDropped?: ReadonlySet<Step<string>>,
): void {
  if (relativeCond == null || !subConds || subConds.length === 0) return;
  const aggDelivered = combineAndConditions(aggCtx, relativeCond);
  if (aggDelivered == null || isDeadCondition(aggDelivered)) return;
  const liveSubs: Condition[] = [];
  const subExprs = new Set<string>();
  for (const sub of subConds) {
    for (const branch of splitPropagatedOrBranches(sub)) {
      if (!hasLiveStepSource(branch, forcedDropped)) continue;
      const expr = branch.toExpression();
      if (!subExprs.has(expr)) {
        subExprs.add(expr);
        liveSubs.push(branch);
      }
    }
  }
  if (liveSubs.length === 0) return;
  for (
    const aggBranch of splitPropagatedOrBranches(toCondition(aggDelivered))
  ) {
    if (!hasLiveStepSource(aggBranch, forcedDropped)) continue;
    const aggExpr = aggBranch.toExpression();
    if (subExprs.has(aggExpr)) continue;
    depEntry.phase1AggregateSplits ??= new Map();
    let list = depEntry.phase1AggregateSplits.get(aggExpr);
    if (!list) {
      list = [];
      depEntry.phase1AggregateSplits.set(aggExpr, list);
    }
    for (const sub of liveSubs) {
      const expr = sub.toExpression();
      const idx = list.findIndex((c) => c.toExpression() === expr);
      if (idx !== -1) {
        list[idx] = mergeDuplicateSources(list[idx], sub);
      } else {
        list.push(sub);
      }
    }
  }
}

// 3-bit mask over GitHub Actions job status states:
// bit 0 = success, bit 1 = failure, bit 2 = cancelled
const STATUS_SUCCESS = 1;
const STATUS_FAILURE = 2;
const STATUS_CANCELLED = 4;
const STATUS_ALL = 7;

function statusTermMask(term: Condition): number | undefined {
  if (term.sources.size > 0) return undefined;
  const e = term.toExpression();
  if (e === "always()") return STATUS_ALL;
  if (e === "success()") return STATUS_SUCCESS;
  if (e === "failure()") return STATUS_FAILURE;
  if (e === "cancelled()") return STATUS_CANCELLED;
  if (e === "!success()") return STATUS_FAILURE | STATUS_CANCELLED;
  if (e === "!failure()") return STATUS_SUCCESS | STATUS_CANCELLED;
  if (e === "!cancelled()") return STATUS_SUCCESS | STATUS_FAILURE;
  return undefined;
}

function isUnconditionalCond(cond?: ConditionLike): boolean {
  if (cond == null) return true;
  const c = toCondition(cond);
  return isAlwaysTrue(c) && !containsStatusCheck(c) && c.sources.size === 0;
}

function stepConfigHasStatus(step: Step<string>): boolean {
  return step.config.if != null &&
    containsStatusCheck(toCondition(step.config.if));
}

/**
 * Materializes GitHub Actions' implicit `success()` onto non-status step
 * encounters when ORed with at least one status-check encounter, preventing
 * non-status encounters from widening to `always()`.
 */
function materializeImplicitSuccess(
  conds: readonly Condition[],
): Condition[] {
  return materializeImplicitSuccessForNeed(conds, false);
}

function materializeImplicitSuccessForNeed(
  conds: readonly Condition[],
  needHasStatus: boolean,
): Condition[] {
  if (!needHasStatus && !conds.some(containsStatusCheck)) return [...conds];
  return conds.map((c) => {
    if (containsStatusCheck(c) || isAlwaysFalse(c)) return c;
    if (isAlwaysTrue(c)) {
      return c.sources.size > 0
        ? conditions.status.success()[internal.withSources](c.sources)
        : conditions.status.success();
    }
    return conditions.status.success().and(c);
  });
}

function entryHasUnconditionalNonStatus(entry: GraphEntry): boolean {
  return Boolean(
    entry.hasUnconditionalContext ||
      entry.hasUnconditionalLeaf ||
      entry.contexts.some(isUnconditionalCond),
  );
}

function simplifyEncounterOr(
  input: readonly Condition[],
  materializeSuccess = true,
  tautology?: { hit: boolean },
  factorBudget?: { remaining: number },
): Condition | undefined {
  const prepared = materializeSuccess
    ? materializeImplicitSuccess(input)
    : [...input];
  return simplifyOrConditions(prepared, tautology, factorBudget);
}

/**
 * Simplifies forwarded contexts for propagation down `dependsOn` edges without
 * materializing implicit `success()` onto non-status branches before edge
 * conditions or downstream `config.if` are applied. When the owner's own
 * `config.if` has no status check and `input` mixes non-status and
 * status-bearing branches, simplifies each group separately so non-status
 * tautologies do not collapse with sibling status checks into `always()`.
 */
function simplifyForwardedBranches(
  input: readonly Condition[],
  configHasStatus: boolean,
): Condition[] {
  if (input.length === 0) return [];
  const simplifyGroup = (group: readonly Condition[]): Condition[] => {
    if (group.length === 0) return [];
    if (group.length === 1) return splitPropagatedOrBranches(group[0]);
    const merged = simplifyOrConditions([...group]);
    return merged != null ? splitPropagatedOrBranches(merged) : [];
  };
  if (
    configHasStatus ||
    !input.some(containsStatusCheck) ||
    input.every(containsStatusCheck)
  ) {
    return simplifyGroup(input);
  }
  const nonStatus = input.filter((c) => !containsStatusCheck(c));
  const withStatus = input.filter(containsStatusCheck);
  return [...simplifyGroup(nonStatus), ...simplifyGroup(withStatus)];
}

function simplifyForwardedUnfactored(
  input: readonly Condition[],
  configHasStatus: boolean,
): Condition[] {
  if (
    configHasStatus ||
    !input.some(containsStatusCheck) ||
    input.every(containsStatusCheck)
  ) {
    return simplifyUnfactoredBranches(input);
  }
  const nonStatus = input.filter((c) => !containsStatusCheck(c));
  const withStatus = input.filter(containsStatusCheck);
  return [
    ...simplifyUnfactoredBranches(nonStatus),
    ...simplifyUnfactoredBranches(withStatus),
  ];
}

/**
 * Combines the collected context conditions for a graph entry into a single
 * condition. Factors out common AND-terms so that shared conditions (like
 * `!(matrix.skip)`) appear once rather than being duplicated in each OR branch.
 */
function combineContexts(
  entry: GraphEntry,
  configHasStatus = false,
): Condition | undefined {
  if (entry.hasUnconditionalContext || entry.contexts.length === 0) {
    return undefined;
  }
  if (entry.contexts.length === 1) {
    return toCondition(entry.contexts[0]);
  }
  const conds = entry.contexts.map((c) => toCondition(c));
  return simplifyEncounterOr(conds, !configHasStatus);
}

/** ANDs two optional conditions together (for nesting StepRef conditions). */
function combineAndConditions(
  a?: ConditionLike,
  b?: ConditionLike,
): ConditionLike | undefined {
  if (a != null && b != null) return toCondition(a).and(toCondition(b));
  return a ?? b;
}

/**
 * Returns a condition suitable for passing down to dependencies.
 *
 * Returns `undefined` only when `condition` is `undefined` (a genuinely
 * unconditional encounter). When a condition references step outputs (which
 * would create circular condition dependencies — a dependency cannot be gated
 * on an output produced by a step that runs after it), strips only the
 * top-level AND-terms that reference step outputs (distributing across OR
 * branches when a term is a disjunction) so outer guards and explicit status
 * checks still propagate. If a dropped term contained a status check and the
 * surviving terms do not, prepends `always()`. If no terms survive — or if a
 * `Step` source lives only on an outer wrapper and cannot be attributed to a
 * single child term — falls back to `always()` (when a status check is present)
 * or `conditions.isTrue()`, keeping the dependency ungated without erasing
 * status checks from other dependents.
 */
function propagatableCondition(
  condition: ConditionLike | undefined,
): ConditionLike | undefined {
  if (condition == null) return undefined;
  if (isDeadCondition(condition)) return conditions.isFalse();
  const cond = toCondition(condition);
  if (!hasStepSource(cond)) return condition;

  const terms = cond[internal.flattenAnd]();
  if (terms.length === 1) {
    const orTerms = cond[internal.flattenOr]();
    if (orTerms.length > 1) {
      const orWrapperSources = collectWrapperOnlyNonStepSources(cond, "||");
      if (orWrapperSources === "step") {
        return containsStatusCheck(cond)
          ? conditions.status.always()
          : conditions.isTrue();
      }
      const propagatedBranches = orTerms.map((branch) =>
        toCondition(propagatableCondition(branch)!)
      );
      let result = simplifyOrConditions(propagatedBranches)!;
      if (
        orWrapperSources.size > 0 &&
        !isAlwaysTrue(result) &&
        result.toExpression() !== "always()"
      ) {
        result = result[internal.withSources](orWrapperSources);
      }
      return result;
    }
    return containsStatusCheck(cond)
      ? conditions.status.always()
      : conditions.isTrue();
  }

  const wrapperSources = collectWrapperOnlyNonStepSources(cond, "&&");
  if (wrapperSources === "step") {
    // a Step source on the outer wrapper cannot be attributed to a specific
    // AND-term, so fall back to widening the whole condition
    return containsStatusCheck(cond)
      ? conditions.status.always()
      : conditions.isTrue();
  }

  // strip only the AND-terms that reference step outputs so outer guards
  // (like isTag()) and explicit status checks (like failure() / success())
  // still propagate to dependencies
  const kept: Condition[] = [];
  let droppedHadStatusCheck = false;
  for (const term of terms) {
    if (!hasStepSource(term)) {
      kept.push(term);
      continue;
    }
    if (term[internal.flattenOr]().length > 1) {
      const propagated = toCondition(propagatableCondition(term)!);
      if (isAlwaysTrue(propagated)) continue;
      if (propagated.toExpression() === "always()") {
        droppedHadStatusCheck = true;
        continue;
      }
      kept.push(propagated);
      continue;
    }
    if (containsStatusCheck(term)) droppedHadStatusCheck = true;
  }
  if (kept.length === 0) {
    return droppedHadStatusCheck
      ? conditions.status.always()
      : conditions.isTrue();
  }
  let result = kept[0];
  for (let i = 1; i < kept.length; i++) {
    result = result.and(kept[i]);
  }
  if (droppedHadStatusCheck && !containsStatusCheck(result)) {
    result = conditions.status.always().and(result);
  }
  if (
    wrapperSources.size > 0 &&
    !isAlwaysTrue(result) &&
    result.toExpression() !== "always()"
  ) {
    result = result[internal.withSources](wrapperSources);
  }
  return result;
}

type StepSource = Step<string> | StepRef<string>;

function isStepSource(source: ExpressionSource): source is StepSource {
  return source instanceof Step || source instanceof StepRef;
}

function stepOfSource(source: StepSource): Step<string> {
  return source instanceof StepRef ? source.step : source;
}

function isDeadStepSource(
  source: StepSource,
  forcedDropped?: ReadonlySet<Step<string>>,
): boolean {
  if (source instanceof StepRef) {
    return isDeadStepRef(source, forcedDropped);
  }
  return (
    forcedDropped?.has(source) === true ||
    isDeadCondition(source.config.if)
  );
}

function isDeadStepRef(
  ref: StepRef<string>,
  forcedDropped?: ReadonlySet<Step<string>>,
): boolean {
  return (
    forcedDropped?.has(ref.step) === true ||
    isDeadCondition(ref.condition) ||
    isDeadCondition(ref.step.config.if)
  );
}

function collectWrapperOnlyNonStepSources(
  parent: Condition,
  op: "&&" | "||",
): Set<ExpressionSource> | "step" {
  const nonStepSources = new Set<ExpressionSource>();
  for (const source of wrapperSourcesOf(parent, op)) {
    if (isStepSource(source)) return "step";
    nonStepSources.add(source);
  }
  return nonStepSources;
}

function hasLiveStepSource(
  condition: Condition,
  forcedDropped?: ReadonlySet<Step<string>>,
): boolean {
  for (const source of condition.sources) {
    if (!isStepSource(source) || isDeadStepSource(source, forcedDropped)) {
      continue;
    }
    return true;
  }
  return false;
}

function hasStepSource(condition: Condition): boolean {
  for (const source of condition.sources) {
    if (isStepSource(source)) return true;
  }
  return false;
}

/** Returns a step's config.if if it is safe to propagate to dependencies. */
function propagatableConfigIf(step: Step<string>): ConditionLike | undefined {
  return propagatableCondition(step.config.if);
}

/**
 * Computes the condition under which a step tree runs, for the purpose of
 * gating its dependencies. A group runs when any of its members runs, and a
 * member's own condition is its `StepRef` condition ANDed with its `config.if`
 * — reading only `config.if` would miss `step.if(a)(...)` members, whose
 * condition lives on the wrapping `StepRef`.
 *
 * Returns `undefined` only when the tree may run genuinely unconditionally
 * (no `contextCondition` and an unconditional member). When every path is
 * conditional but simplifies or widens to a tautology, returns
 * `conditions.isTrue()` (or `always()` if a status check is present) so status
 * checks on sibling dependents are preserved.
 */
function propagatableRunCondition(
  item: StepLike,
  forcedDropped?: ReadonlySet<Step<string>>,
  contextCondition?: ConditionLike,
): ConditionLike | undefined {
  const normalized = normalizeStepLike(item);

  if (normalized instanceof StepRef) {
    const nextCtx = combineAndConditions(
      contextCondition,
      propagatableCondition(normalized.condition),
    );
    return propagatableRunCondition(normalized.step, forcedDropped, nextCtx);
  }

  if (normalized.children.length === 0) {
    if (forcedDropped?.has(normalized)) return conditions.isFalse();
    return combineAndConditions(
      contextCondition,
      propagatableConfigIf(normalized),
    );
  }

  const childConditions: Condition[] = [];
  let hasUncondChild = false;
  for (const child of normalized.children) {
    const condition = propagatableRunCondition(
      child,
      forcedDropped,
      contextCondition,
    );
    if (condition == null) {
      hasUncondChild = true;
      childConditions.push(conditions.isTrue());
    } else {
      childConditions.push(toCondition(condition));
    }
  }
  if (hasUncondChild && !childConditions.some(containsStatusCheck)) {
    return undefined;
  }
  return simplifyEncounterOr(childConditions);
}

interface DeferredAfterDep {
  step: Step<string>;
  target: StepLike;
}

/**
 * Tracks which leaf steps are direct concurrent members of a parallel group.
 * A step pulled in only as a dependency is NOT a member — it is hoisted to run
 * before the group.
 */
interface Membership {
  /** member step → the parallel group composite it belongs to */
  memberToGroup: Map<Step<string>, Step<string>>;
  /** parallel group → its member steps, in declaration order */
  groupMembers: Map<Step<string>, Step<string>[]>;
}

function recordMember(
  membership: Membership,
  group: Step<string>,
  step: Step<string>,
): void {
  const c = step.config;
  if (c.background || c.wait != null || c.waitAll || c.cancel != null) {
    // a parallel block already runs each member as a background step with an
    // implicit wait-all, so background/wait/wait-all/cancel members make no sense
    throw new Error(
      "A parallel group member cannot be a background, wait, wait-all, or " +
        "cancel step.",
    );
  }
  if (membership.memberToGroup.has(step)) return;
  membership.memberToGroup.set(step, group);
  let members = membership.groupMembers.get(group);
  if (!members) {
    members = [];
    membership.groupMembers.set(group, members);
  }
  members.push(step);
}

/**
 * Rejects a composite step used directly as a parallel group member. Members
 * run concurrently with no ordering, so a member cannot itself be a nested
 * parallel group or a sequential group of steps.
 */
function throwInvalidParallelMember(composite: Step<string>): never {
  if (composite.kind === "parallel") {
    throw new Error("Parallel groups cannot be nested.");
  }
  throw new Error(
    "A parallel group member cannot itself be a group of steps — " +
      "each member must be a single step.",
  );
}

interface FlattenHooks {
  onLeafContext?: (step: Step<string>, ctx: ConditionLike | undefined) => void;
  onDepEdge?: (owner: Step<string>, dep: Step<string>) => void;
  onDepDelivery?: (
    owner: Step<string>,
    dep: Step<string>,
    ctx: ConditionLike | undefined,
    ancestors?: ReadonlySet<Step<string>>,
  ) => void;
  rootAmbiguous?: boolean;
  widensDep?: boolean;
  shouldSkipWiden?: (
    step: Step<string>,
    ancestors?: ReadonlySet<Step<string>>,
  ) => boolean;
}

/**
 * Recursively flattens a StepLike tree into a flat graph of Steps with
 * per-job dependencies and conditions. Returns the leaf-level Steps that
 * were contributed, so parent composite steps can apply their modifiers.
 *
 * Context conditions are accumulated top-down via AND (nesting) and applied
 * at leaf steps via OR (multiple encounters from different paths).
 *
 * afterDependencies (comesAfter) are NOT flattened into the graph — they are
 * collected in `deferredAfterDeps` and resolved later, so that comesAfter
 * only adds ordering edges for steps already present in the graph.
 */
function flattenStepLike(
  rawItem: StepLike,
  graph: Map<Step<string>, GraphEntry>,
  isLeaf: boolean,
  leafSteps: Step<string>[],
  deferredAfterDeps: DeferredAfterDep[],
  membership: Membership,
  droppedSteps: Set<Step<string>>,
  contextCondition?: ConditionLike,
  parallelGroup?: Step<string>,
  forcedDropped?: ReadonlySet<Step<string>>,
  relativeCondition?: ConditionLike,
  hooks?: FlattenHooks,
  depAncestors?: ReadonlySet<Step<string>>,
  rootSteps?: ReadonlySet<Step<string>>,
  deferredPhase1Aggs?: DeferredPhase1Aggregate[],
): FlattenedContribution[] {
  const item = normalizeStepLike(rawItem);
  if (item instanceof StepRef) {
    const step = item.step as Step<string>;
    // AND this StepRef's condition with the parent context
    const newContext = combineAndConditions(contextCondition, item.condition);
    const newRelative = combineAndConditions(relativeCondition, item.condition);

    if (step.children.length > 0) {
      // StepRef wrapping composite step: recurse with combined context.
      // a parallel composite makes its children concurrent members.
      if (parallelGroup != null) throwInvalidParallelMember(step);
      const childGroup = step.kind === "parallel" ? step : parallelGroup;
      const contributed: FlattenedContribution[] = [];
      for (const child of step.children) {
        contributed.push(
          ...flattenStepLike(
            child,
            graph,
            isLeaf,
            leafSteps,
            deferredAfterDeps,
            membership,
            droppedSteps,
            newContext,
            childGroup,
            forcedDropped,
            newRelative,
            hooks,
            depAncestors,
            rootSteps,
            deferredPhase1Aggs,
          ),
        );
      }
      // compute the aggregate dep context: the OR of each member's propagatable
      // condition under the outer context, filtered so output-referencing
      // conditions do not create circular dependencies
      let compositeDepsCtx: ConditionLike | undefined;
      if (contributed.length === 0) {
        compositeDepsCtx = conditions.isFalse();
      } else {
        const depBaseCtx = propagatableCondition(newContext);
        compositeDepsCtx = item.dependencies.length > 0
          ? propagatableRunCondition(step, forcedDropped, depBaseCtx)
          : depBaseCtx;
      }

      // apply deps once with aggregate context, add to all children's dep sets.
      // deps are not group members — they are hoisted to run before the group.
      const skipCompositeDeps = hooks?.shouldSkipWiden != null &&
        contributed.length > 0 &&
        contributed.every(({ step: s }) =>
          hooks.shouldSkipWiden!(s, depAncestors)
        );
      if (item.dependencies.length > 0 && !skipCompositeDeps) {
        let childAncestors: Set<Step<string>> | undefined;
        if (hooks?.shouldSkipWiden || hooks?.onDepDelivery) {
          childAncestors = new Set(depAncestors);
          for (const { step: s } of contributed) childAncestors.add(s);
        }
        // for a top-level composite (`rootSteps == null`), flatten each dep
        // once under `compositeDepsCtx` with an empty root set, then attribute
        // nested `depEdgeEntries`, `initialDepDeliveries`, and
        // `phase1StepDepContexts` only to siblings whose own context keeps the
        // nested dep live (with a conjunctive fallback if no sibling did)
        const aggregateRoots = rootSteps ?? new Set<Step<string>>();
        const isAggregateNestedPass = rootSteps != null && rootSteps.size === 0;
        for (const dep of item.dependencies) {
          const depDeferredAggs = rootSteps == null
            ? []
            : isAggregateNestedPass
            ? deferredPhase1Aggs
            : undefined;
          const depSteps = flattenStepLike(
            dep,
            graph,
            false,
            [],
            deferredAfterDeps,
            membership,
            droppedSteps,
            compositeDepsCtx,
            undefined,
            forcedDropped,
            undefined,
            hooks,
            childAncestors,
            aggregateRoots,
            depDeferredAggs,
          );
          const siblingDeps = contributed.map(
            ({ step: s, relativeCond: sRelCond }) => {
              const sBaseCtx = combineAndConditions(
                propagatableCondition(contextCondition),
                propagatableCondition(sRelCond),
              );
              const sDepCtx = combineAndConditions(
                sBaseCtx != null
                  ? deduplicateAndTerms(toCondition(sBaseCtx))
                  : undefined,
                propagatableConfigIf(s),
              );
              return { step: s, sDepCtx };
            },
          );
          const hasNonContradictorySibling = siblingDeps.some(
            ({ sDepCtx }) => !isContradictoryCondition(sDepCtx),
          );
          const directSubs: Phase1SubCollector | undefined =
            rootSteps != null && rootSteps.size > 0 ? new Map() : undefined;
          const nonContradictoryEdgeFor = (
            relativeCond: ConditionLike | undefined,
          ): boolean =>
            siblingDeps.some(({ sDepCtx }) =>
              !isContradictoryCondition(sDepCtx) &&
              !isContradictoryCondition(
                combineAndConditions(sDepCtx, relativeCond),
              )
            );
          for (const { step: s, sDepCtx } of siblingDeps) {
            const entry = graph.get(s)!;
            // skip contradictory siblings when another sibling keeps the
            // composite live, matching `depEdgeEntries` root attribution
            const skipS = hasNonContradictorySibling
              ? isContradictoryCondition(sDepCtx)
              : isDeadCondition(sDepCtx);
            for (const { step: ds, relativeCond } of depSteps) {
              recordDepEdge(entry, ds, relativeCond);
              if (rootSteps != null) {
                recordDepEdgeEntry(entry, ds, relativeCond, rootSteps);
                const edgeCtx = combineAndConditions(sDepCtx, relativeCond);
                const skipEdge = skipS || (
                  nonContradictoryEdgeFor(relativeCond)
                    ? isContradictoryCondition(edgeCtx)
                    : isDeadCondition(edgeCtx)
                );
                if (!skipEdge) {
                  recordInitialDepDelivery(
                    entry,
                    ds,
                    edgeCtx,
                    rootSteps,
                    hooks?.rootAmbiguous,
                    hooks?.widensDep,
                  );
                  if (!hooks?.shouldSkipWiden?.(s, depAncestors)) {
                    hooks?.onDepDelivery?.(s, ds, edgeCtx, depAncestors);
                  }
                }
                if (!skipEdge && ds !== s && !isAggregateNestedPass) {
                  recordPhase1StepDepContexts(
                    graph.get(ds)!,
                    s,
                    sDepCtx,
                    relativeCond,
                    forcedDropped,
                  );
                  if (directSubs) {
                    collectPhase1Sub(
                      directSubs,
                      item,
                      ds,
                      relativeCond,
                      sDepCtx,
                    );
                  }
                }
              }
              hooks?.onDepEdge?.(s, ds);
            }
          }
          if (isAggregateNestedPass && deferredPhase1Aggs) {
            for (const { step: ds, relativeCond } of depSteps) {
              if (relativeCond == null) continue;
              const hasNonContradictoryEdge = nonContradictoryEdgeFor(
                relativeCond,
              );
              const hasLiveSibling = siblingDeps.some(
                ({ step: s, sDepCtx }) => {
                  if (ds === s) return false;
                  const skipS = hasNonContradictorySibling
                    ? isContradictoryCondition(sDepCtx)
                    : isDeadCondition(sDepCtx);
                  if (skipS) return false;
                  const edgeCtx = combineAndConditions(sDepCtx, relativeCond);
                  return !(hasNonContradictoryEdge
                    ? isContradictoryCondition(edgeCtx)
                    : isDeadCondition(edgeCtx));
                },
              );
              if (hasLiveSibling) {
                deferredPhase1Aggs.push({
                  owner: item,
                  dep: ds,
                  aggCtx: compositeDepsCtx,
                  relativeCond,
                });
              }
            }
          } else if (directSubs) {
            for (const { step: ds, relativeCond } of depSteps) {
              if (relativeCond == null) continue;
              const subs = directSubs
                .get(item)
                ?.get(ds)
                ?.get(toCondition(relativeCond).toExpression());
              recordPhase1AggregateSplit(
                graph.get(ds)!,
                compositeDepsCtx,
                relativeCond,
                subs,
                forcedDropped,
              );
            }
          }
          if (rootSteps == null && contributed.length > 0) {
            const depSubs: Phase1SubCollector = new Map();
            const attributedDirect = new Map<Step<string>, Set<string>>();
            const relKeyOf = (rc: ConditionLike | undefined): string =>
              rc == null ? "" : toCondition(rc).toExpression();
            const conjunctiveRoots = new Set<Step<string>>();
            for (const { step: s, sDepCtx: childDepCtx } of siblingDeps) {
              conjunctiveRoots.add(s);
              if (isContradictoryCondition(childDepCtx)) continue;
              const sRoots = new Set<Step<string>>([s]);
              const sEntry = graph.get(s)!;
              const childDepContribs = recordDepTreeRootEntries(
                dep,
                childDepCtx,
                undefined,
                sRoots,
                graph,
                forcedDropped,
                false,
                depSubs,
              );
              for (
                const { step: ds, relativeCond: depRelCond } of childDepContribs
              ) {
                if (sEntry.deps.has(ds)) {
                  let keys = attributedDirect.get(ds);
                  if (!keys) {
                    keys = new Set();
                    attributedDirect.set(ds, keys);
                  }
                  keys.add(relKeyOf(depRelCond));
                  recordDepEdgeEntry(sEntry, ds, depRelCond, sRoots);
                  recordInitialDepDelivery(
                    sEntry,
                    ds,
                    combineAndConditions(childDepCtx, depRelCond),
                    sRoots,
                  );
                  if (ds !== s) {
                    recordPhase1StepDepContexts(
                      graph.get(ds)!,
                      s,
                      childDepCtx,
                      depRelCond,
                      forcedDropped,
                    );
                    collectPhase1Sub(
                      depSubs,
                      item,
                      ds,
                      depRelCond,
                      childDepCtx,
                    );
                  }
                }
              }
            }
            recordDepTreeRootEntries(
              dep,
              compositeDepsCtx,
              undefined,
              conjunctiveRoots,
              graph,
              forcedDropped,
              true,
              depSubs,
            );
            for (const { step: s } of contributed) {
              const sEntry = graph.get(s)!;
              for (const { step: ds, relativeCond } of depSteps) {
                if (
                  sEntry.deps.has(ds) &&
                  !(sEntry.depEdgeEntries?.get(ds)?.length)
                ) {
                  recordDepEdgeEntry(
                    sEntry,
                    ds,
                    relativeCond,
                    conjunctiveRoots,
                  );
                  // only attribute aggregate deliveries when no live sibling
                  // already attributed this edge, so contradictory siblings do
                  // not inherit another sibling's live context
                  if (!attributedDirect.get(ds)?.has(relKeyOf(relativeCond))) {
                    recordInitialDepDelivery(
                      sEntry,
                      ds,
                      combineAndConditions(compositeDepsCtx, relativeCond),
                      conjunctiveRoots,
                    );
                    if (ds !== s) {
                      recordPhase1StepDepContexts(
                        graph.get(ds)!,
                        s,
                        compositeDepsCtx,
                        relativeCond,
                        forcedDropped,
                      );
                      collectPhase1Sub(
                        depSubs,
                        item,
                        ds,
                        relativeCond,
                        compositeDepsCtx,
                      );
                    }
                  }
                }
              }
            }
            for (const { step: ds, relativeCond } of depSteps) {
              if (relativeCond == null) continue;
              const subs = depSubs
                .get(item)
                ?.get(ds)
                ?.get(toCondition(relativeCond).toExpression());
              recordPhase1AggregateSplit(
                graph.get(ds)!,
                compositeDepsCtx,
                relativeCond,
                subs,
                forcedDropped,
              );
            }
            for (
              const { owner, dep: target, aggCtx, relativeCond }
                of depDeferredAggs!
            ) {
              const subs = depSubs
                .get(owner)
                ?.get(target)
                ?.get(toCondition(relativeCond).toExpression());
              recordPhase1AggregateSplit(
                graph.get(target)!,
                aggCtx,
                relativeCond,
                subs,
                forcedDropped,
              );
            }
          }
        }
      }
      for (const { step: s } of contributed) {
        for (const dep of item.afterDependencies) {
          deferredAfterDeps.push({ step: s, target: dep });
        }
      }
      return contributed;
    }

    // StepRef wrapping leaf step
    const effectiveCtx = forcedDropped?.has(step)
      ? conditions.isFalse()
      : newContext;
    if (isDeadCondition(effectiveCtx) || isDeadCondition(step.config.if)) {
      droppedSteps.add(step);
      for (const dep of item.dependencies) {
        flattenStepLike(
          dep,
          graph,
          false,
          [],
          deferredAfterDeps,
          membership,
          droppedSteps,
          conditions.isFalse(),
          undefined,
          forcedDropped,
        );
      }
      return [];
    }
    const entry = ensureEntry(graph, step);
    if (isLeaf) leafSteps.push(step);
    if (parallelGroup) recordMember(membership, parallelGroup, step);
    if (!hooks?.shouldSkipWiden?.(step, depAncestors)) {
      const leafRoots = isLeaf ? (rootSteps ?? new Set([step])) : rootSteps;
      applyContextCondition(entry, effectiveCtx, isLeaf);
      if (isLeaf) {
        const directCtx = isUnconditionalCond(effectiveCtx)
          ? (entry.hasUnconditionalContext ? undefined : conditions.isTrue())
          : effectiveCtx;
        applyDirectContext(entry, directCtx, leafRoots!, false, true);
      }
      hooks?.onLeafContext?.(step, effectiveCtx);
      // include step's config.if in the dep context. both the context and the
      // config.if are filtered so output-referencing conditions don't propagate
      // to dependencies (which would create a circular condition dependency).
      const depContext = combineAndConditions(
        propagatableCondition(effectiveCtx),
        propagatableConfigIf(step),
      );
      let childAncestors: Set<Step<string>> | undefined;
      if (hooks?.shouldSkipWiden || hooks?.onDepDelivery) {
        childAncestors = new Set(depAncestors);
        childAncestors.add(step);
      }
      for (const dep of item.dependencies) {
        flattenDep(
          dep,
          step,
          entry,
          graph,
          deferredAfterDeps,
          membership,
          droppedSteps,
          depContext,
          forcedDropped,
          hooks,
          childAncestors,
          leafRoots,
          item,
          deferredPhase1Aggs,
        );
      }
    }
    for (const dep of item.afterDependencies) {
      deferredAfterDeps.push({ step, target: dep });
    }
    return [{ step, relativeCond: newRelative }];
  }

  // Step (leaf or composite)
  if (item.children.length > 0) {
    // composite step: recurse into children with same context.
    // a parallel composite makes its children concurrent members.
    if (parallelGroup != null) throwInvalidParallelMember(item);
    const childGroup = item.kind === "parallel" ? item : parallelGroup;
    const contributed: FlattenedContribution[] = [];
    for (const child of item.children) {
      contributed.push(
        ...flattenStepLike(
          child,
          graph,
          isLeaf,
          leafSteps,
          deferredAfterDeps,
          membership,
          droppedSteps,
          contextCondition,
          childGroup,
          forcedDropped,
          relativeCondition,
          hooks,
          depAncestors,
          rootSteps,
          deferredPhase1Aggs,
        ),
      );
    }
    return contributed;
  }

  // leaf step
  const effectiveCtx = forcedDropped?.has(item)
    ? conditions.isFalse()
    : contextCondition;
  if (isDeadCondition(effectiveCtx) || isDeadCondition(item.config.if)) {
    droppedSteps.add(item);
    return [];
  }
  const entry = ensureEntry(graph, item);
  if (isLeaf) leafSteps.push(item);
  if (parallelGroup) recordMember(membership, parallelGroup, item);
  if (!hooks?.shouldSkipWiden?.(item, depAncestors)) {
    applyContextCondition(entry, effectiveCtx, isLeaf);
    if (isLeaf) {
      const directCtx = isUnconditionalCond(effectiveCtx)
        ? (entry.hasUnconditionalContext ? undefined : conditions.isTrue())
        : effectiveCtx;
      applyDirectContext(
        entry,
        directCtx,
        rootSteps ?? new Set([item]),
        false,
        true,
      );
    }
    hooks?.onLeafContext?.(item, effectiveCtx);
  }
  return [{ step: item, relativeCond: relativeCondition }];
}

/** Flattens a dependency target into the graph and records its dep edge(s). */
function flattenDep(
  dep: StepLike,
  ownerStep: Step<string>,
  ownerEntry: GraphEntry,
  graph: Map<Step<string>, GraphEntry>,
  deferredAfterDeps: DeferredAfterDep[],
  membership: Membership,
  droppedSteps: Set<Step<string>>,
  contextCondition?: ConditionLike,
  forcedDropped?: ReadonlySet<Step<string>>,
  hooks?: FlattenHooks,
  depAncestors?: ReadonlySet<Step<string>>,
  rootSteps?: ReadonlySet<Step<string>>,
  ownerRef?: StepRef<string>,
  deferredPhase1Aggs?: DeferredPhase1Aggregate[],
): void {
  const contributions = flattenStepLike(
    dep,
    graph,
    false,
    [],
    deferredAfterDeps,
    membership,
    droppedSteps,
    contextCondition,
    undefined,
    forcedDropped,
    undefined,
    hooks,
    depAncestors,
    rootSteps,
    deferredPhase1Aggs,
  );
  for (const { step, relativeCond } of contributions) {
    recordDepEdge(ownerEntry, step, relativeCond);
    recordDepEdgeEntry(ownerEntry, step, relativeCond, rootSteps);
    const deliveryCtx = combineAndConditions(contextCondition, relativeCond);
    recordInitialDepDelivery(
      ownerEntry,
      step,
      deliveryCtx,
      rootSteps,
      hooks?.rootAmbiguous,
      hooks?.widensDep,
    );
    hooks?.onDepDelivery?.(ownerStep, step, deliveryCtx, depAncestors);
    if (step !== ownerStep) {
      if (rootSteps != null && rootSteps.size === 0) {
        if (deferredPhase1Aggs && ownerRef && relativeCond != null) {
          deferredPhase1Aggs.push({
            owner: ownerRef,
            dep: step,
            aggCtx: contextCondition,
            relativeCond,
          });
        }
      } else {
        recordPhase1StepDepContexts(
          graph.get(step)!,
          ownerStep,
          contextCondition,
          relativeCond,
          forcedDropped,
        );
      }
    }
    hooks?.onDepEdge?.(ownerStep, step);
  }
}

/**
 * Walks a dependency subtree under `ctx` without mutating `contexts` or `deps`,
 * recording `depEdgeEntries` and `initialDepDeliveries` (and Phase-1
 * `phase1StepDepContexts` when `phase1SubCollector` is provided) under `roots`
 * for every live nested edge already present in `graph`. When `onlyIfMissing`
 * is true, records only on edges that currently have no `depEdgeEntries`.
 */
function recordDepTreeRootEntries(
  rawItem: StepLike,
  ctx: ConditionLike | undefined,
  relCond: ConditionLike | undefined,
  roots: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  forcedDropped?: ReadonlySet<Step<string>>,
  onlyIfMissing = false,
  phase1SubCollector?: Phase1SubCollector,
  ambiguous = false,
  onDelivery?: (
    owner: Step<string>,
    dep: Step<string>,
    ctx: ConditionLike | undefined,
    ancestorsProcessed: boolean,
  ) => void,
  ancestorsProcessed = true,
  isProcessed?: (step: Step<string>) => boolean,
  widensDep = false,
): FlattenedContribution[] {
  const isSkipped = onlyIfMissing ? isDeadCondition : isContradictoryCondition;
  const recordIfLive = (
    ownerRef: StepRef<string>,
    ownerStep: Step<string>,
    ownerEntry: GraphEntry,
    dep: Step<string>,
    relativeCond: ConditionLike | undefined,
    ownerCtx: ConditionLike | undefined,
    ownerAncestorsProcessed: boolean,
  ) => {
    if (
      ownerEntry.deps.has(dep) &&
      (!onlyIfMissing || !(ownerEntry.depEdgeEntries?.get(dep)?.length))
    ) {
      recordDepEdgeEntry(ownerEntry, dep, relativeCond, roots);
      const deliveryCtx = combineAndConditions(ownerCtx, relativeCond);
      recordInitialDepDelivery(
        ownerEntry,
        dep,
        deliveryCtx,
        roots,
        ambiguous,
        widensDep,
      );
      onDelivery?.(ownerStep, dep, deliveryCtx, ownerAncestorsProcessed);
      if (phase1SubCollector && dep !== ownerStep) {
        recordPhase1StepDepContexts(
          graph.get(dep)!,
          ownerStep,
          ownerCtx,
          relativeCond,
          forcedDropped,
        );
        collectPhase1Sub(
          phase1SubCollector,
          ownerRef,
          dep,
          relativeCond,
          ownerCtx,
        );
      }
    }
  };
  const item = normalizeStepLike(rawItem);
  if (item instanceof StepRef) {
    const nextCtx = combineAndConditions(ctx, item.condition);
    const nextRel = combineAndConditions(relCond, item.condition);
    if (item.step.children.length > 0) {
      const contributed: FlattenedContribution[] = [];
      for (const child of item.step.children) {
        contributed.push(
          ...recordDepTreeRootEntries(
            child,
            nextCtx,
            nextRel,
            roots,
            graph,
            forcedDropped,
            onlyIfMissing,
            phase1SubCollector,
            ambiguous,
            onDelivery,
            ancestorsProcessed,
            isProcessed,
            widensDep,
          ),
        );
      }
      if (contributed.length > 0 && item.dependencies.length > 0) {
        const depBaseCtx = propagatableCondition(nextCtx);
        const compCtx = propagatableRunCondition(
          item.step,
          forcedDropped,
          depBaseCtx,
        );
        if (!isSkipped(compCtx)) {
          const siblingDeps = contributed.map(
            ({ step: s, relativeCond: sRelCond }) => {
              const sBaseCtx = combineAndConditions(
                propagatableCondition(ctx),
                propagatableCondition(sRelCond),
              );
              const sDepCtx = combineAndConditions(
                sBaseCtx != null
                  ? deduplicateAndTerms(toCondition(sBaseCtx))
                  : undefined,
                propagatableConfigIf(s),
              );
              return { step: s, sDepCtx };
            },
          );
          const hasNonContradictorySibling = siblingDeps.some(
            ({ sDepCtx }) => !isContradictoryCondition(sDepCtx),
          );
          const nonContradictoryEdgeFor = (
            relativeCond: ConditionLike | undefined,
          ): boolean =>
            siblingDeps.some(({ sDepCtx }) =>
              !isContradictoryCondition(sDepCtx) &&
              !isContradictoryCondition(
                combineAndConditions(sDepCtx, relativeCond),
              )
            );
          const allSiblingsProcessed = ancestorsProcessed &&
            siblingDeps.every(({ step: s }) => isProcessed?.(s) ?? false);
          for (const dep of item.dependencies) {
            const depContribs = recordDepTreeRootEntries(
              dep,
              compCtx,
              undefined,
              roots,
              graph,
              forcedDropped,
              onlyIfMissing,
              phase1SubCollector,
              ambiguous,
              onDelivery,
              allSiblingsProcessed,
              isProcessed,
              widensDep,
            );
            for (const { step: s, sDepCtx } of siblingDeps) {
              const sEntry = graph.get(s);
              if (!sEntry) continue;
              const skipS = hasNonContradictorySibling
                ? isContradictoryCondition(sDepCtx)
                : isDeadCondition(sDepCtx);
              for (const { step: ds, relativeCond } of depContribs) {
                if (
                  sEntry.deps.has(ds) &&
                  (!onlyIfMissing || !(sEntry.depEdgeEntries?.get(ds)?.length))
                ) {
                  recordDepEdgeEntry(sEntry, ds, relativeCond, roots);
                  const edgeCtx = combineAndConditions(sDepCtx, relativeCond);
                  const skipEdge = skipS || (
                    nonContradictoryEdgeFor(relativeCond)
                      ? isContradictoryCondition(edgeCtx)
                      : isDeadCondition(edgeCtx)
                  );
                  if (!skipEdge) {
                    recordInitialDepDelivery(
                      sEntry,
                      ds,
                      edgeCtx,
                      roots,
                      ambiguous,
                      widensDep,
                    );
                    onDelivery?.(s, ds, edgeCtx, ancestorsProcessed);
                    if (phase1SubCollector && ds !== s) {
                      recordPhase1StepDepContexts(
                        graph.get(ds)!,
                        s,
                        sDepCtx,
                        relativeCond,
                        forcedDropped,
                      );
                      collectPhase1Sub(
                        phase1SubCollector,
                        item,
                        ds,
                        relativeCond,
                        sDepCtx,
                      );
                    }
                  }
                }
              }
            }
          }
        }
      }
      return contributed;
    }
    const effCtx = forcedDropped?.has(item.step)
      ? conditions.isFalse()
      : nextCtx;
    if (
      isSkipped(effCtx) ||
      isSkipped(item.step.config.if) ||
      isSkipped(
        combineAndConditions(effCtx, item.step.config.if),
      )
    ) {
      return [];
    }
    const targetEntry = graph.get(item.step);
    if (targetEntry && item.dependencies.length > 0) {
      const depCtx = combineAndConditions(
        propagatableCondition(effCtx),
        propagatableConfigIf(item.step),
      );
      if (!isSkipped(depCtx)) {
        const nextAncestorsProcessed = ancestorsProcessed &&
          (isProcessed?.(item.step) ?? false);
        for (const dep of item.dependencies) {
          const depContribs = recordDepTreeRootEntries(
            dep,
            depCtx,
            undefined,
            roots,
            graph,
            forcedDropped,
            onlyIfMissing,
            phase1SubCollector,
            ambiguous,
            onDelivery,
            nextAncestorsProcessed,
            isProcessed,
            widensDep,
          );
          for (const { step: ds, relativeCond } of depContribs) {
            recordIfLive(
              item,
              item.step,
              targetEntry,
              ds,
              relativeCond,
              depCtx,
              ancestorsProcessed,
            );
          }
        }
      }
    }
    return [{ step: item.step, relativeCond: nextRel }];
  }
  if (item.children.length > 0) {
    const contributed: FlattenedContribution[] = [];
    for (const child of item.children) {
      contributed.push(
        ...recordDepTreeRootEntries(
          child,
          ctx,
          relCond,
          roots,
          graph,
          forcedDropped,
          onlyIfMissing,
          phase1SubCollector,
          ambiguous,
          onDelivery,
          ancestorsProcessed,
          isProcessed,
          widensDep,
        ),
      );
    }
    return contributed;
  }
  const effCtx = forcedDropped?.has(item) ? conditions.isFalse() : ctx;
  if (
    isSkipped(effCtx) ||
    isSkipped(item.config.if) ||
    isSkipped(combineAndConditions(effCtx, item.config.if))
  ) {
    return [];
  }
  return [{ step: item, relativeCond: relCond }];
}

interface StepEdge {
  from: Step<string>;
  to: Step<string>;
}

interface ActivatedRefDepCause {
  from: Step<string>;
  ref: StepRef<string>;
}

/**
 * Adds condition-source steps as deps in the graph and propagates each
 * consumer's propagatable condition (including status checks) to those source
 * steps and their transitive dependencies.
 *
 * Processes steps in reverse topological order (consumers before dependencies)
 * so each step receives its complete widened context before deciding which
 * condition sources remain live and what condition to propagate downward.
 * Inactive candidate edges inside source SCCs are dropped to break false
 * cycles; if widening later resurrects dropped edges into already-processed
 * targets, the pass replays from the base graph with pinned edges (branching
 * across mutually-conflicting candidate edges in the same SCC when needed).
 * Any genuine cycle has its live condition-source edges registered directly so
 * the topological sort reports it deterministically.
 */
function addConditionSourceDeps(
  graph: Map<Step<string>, GraphEntry>,
  deferredAfterDeps: DeferredAfterDep[],
  membership: Membership,
  droppedSteps: Set<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
): void {
  const baseSnapshot = cloneGraph(graph);
  const baseDeferredAfterDeps = [...deferredAfterDeps];
  const baseMembership = cloneMembership(membership);
  const baseDroppedSteps = new Set<Step<string>>(droppedSteps);
  const initialDepsMap = new Map<Step<string>, ReadonlySet<Step<string>>>();
  for (const [step, entry] of baseSnapshot) {
    initialDepsMap.set(step, entry.deps);
  }
  const stepIds = new Map<Step<string>, number>();
  const getStepId = (step: Step<string>): number => {
    let id = stepIds.get(step);
    if (id === undefined) {
      id = stepIds.size;
      stepIds.set(step, id);
    }
    return id;
  };
  const pinStateKey = (
    pins: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  ): string => {
    const pairs: string[] = [];
    for (const [from, tos] of pins) {
      const fromId = getStepId(from);
      for (const to of tos) {
        pairs.push(`${fromId}:${getStepId(to)}`);
      }
    }
    pairs.sort();
    return pairs.join(",");
  };

  const stack: Map<Step<string>, Set<Step<string>>>[] = [new Map()];
  const seenPinStates = new Set<string>([""]);
  const pushPinState = (
    pins: Map<Step<string>, Set<Step<string>>>,
  ): boolean => {
    const key = pinStateKey(pins);
    if (seenPinStates.has(key)) return false;
    seenPinStates.add(key);
    stack.push(pins);
    return true;
  };

  const commitPassArtifacts = (
    passDeferred: DeferredAfterDep[],
    passMembership: Membership,
    passDropped: Set<Step<string>>,
  ) => {
    deferredAfterDeps.length = 0;
    deferredAfterDeps.push(...passDeferred);
    commitMembership(membership, passMembership);
    droppedSteps.clear();
    for (const s of passDropped) droppedSteps.add(s);
  };

  const maxPasses = Math.max(64, baseSnapshot.size * 16);
  let passes = 0;
  let fallbackState:
    | {
      graph: Map<Step<string>, GraphEntry>;
      deferredAfterDeps: DeferredAfterDep[];
      membership: Membership;
      droppedSteps: Set<Step<string>>;
    }
    | undefined;

  while (stack.length > 0 && passes < maxPasses) {
    const currentPins = stack.pop()!;
    if (passes > 0) {
      restoreGraph(graph, baseSnapshot);
    }
    passes++;

    const passDeferredAfterDeps = [...baseDeferredAfterDeps];
    const passMembership = cloneMembership(baseMembership);
    const passDroppedSteps = new Set<Step<string>>(baseDroppedSteps);

    const {
      resurrected,
      unpinned,
      stalledSteps,
      droppedEdges,
      droppedRefDeps,
      taintedSteps,
      activatedRefDepCauses,
      baseCandidateAdj,
    } = runConditionSourceDeps(
      graph,
      initialDepsMap,
      currentPins,
      passDeferredAfterDeps,
      passMembership,
      passDroppedSteps,
      forcedDropped,
    );

    const stillLive = resurrected.filter(({ from, to }) => {
      const entry = graph.get(from);
      return (entry != null &&
        liveCondSources(from, entry, forcedDropped).has(to)) ||
        hasLiveActivatedRefDep(
          from,
          to,
          graph,
          activatedRefDepCauses,
          forcedDropped,
        );
    });
    if (stillLive.length === 0 && stalledSteps.length === 0) {
      commitPassArtifacts(
        passDeferredAfterDeps,
        passMembership,
        passDroppedSteps,
      );
      return;
    }

    const saveFallback = () => {
      fallbackState ??= {
        graph: cloneGraph(graph),
        deferredAfterDeps: [...passDeferredAfterDeps],
        membership: cloneMembership(passMembership),
        droppedSteps: new Set(passDroppedSteps),
      };
    };

    if (stillLive.length === 0) {
      saveFallback();
      continue;
    }

    const excludedForHardCheck = clonePinMap(droppedEdges);
    const excludedRefDepsForHardCheck = clonePinMap(droppedRefDeps);
    for (const edge of stillLive) {
      addPin(excludedForHardCheck, edge);
      addPin(excludedRefDepsForHardCheck, edge);
    }

    const nonCycleResurrected: StepEdge[] = [];
    const droppedCycleResurrected: StepEdge[] = [];
    const hardCycleResurrected: StepEdge[] = [];
    for (const edge of stillLive) {
      if (
        !canReachViaLiveDeps(
          edge.to,
          edge.from,
          graph,
          initialDepsMap,
          activatedRefDepCauses,
          undefined,
          undefined,
          forcedDropped,
        )
      ) {
        nonCycleResurrected.push(edge);
      } else if (
        !canReachViaLiveDeps(
          edge.to,
          edge.from,
          graph,
          initialDepsMap,
          activatedRefDepCauses,
          excludedForHardCheck,
          excludedRefDepsForHardCheck,
          forcedDropped,
        )
      ) {
        droppedCycleResurrected.push(edge);
      } else {
        hardCycleResurrected.push(edge);
      }
    }

    const hasActionable = nonCycleResurrected.length > 0 ||
      droppedCycleResurrected.length > 0;
    if (!hasActionable) {
      flushLiveCondSourceDeps(graph, forcedDropped, passDroppedSteps);
      saveFallback();
      continue;
    }

    if (hardCycleResurrected.length > 0 || stalledSteps.length > 0) {
      const seeds: Step<string>[] = [
        ...nonCycleResurrected.map((e) => e.to),
        ...droppedCycleResurrected.map((e) => e.to),
      ];
      for (const e of unpinned) {
        seeds.push(e.from, e.to);
      }
      const reachableFromActionable = reachableFromMany(
        seeds,
        baseCandidateAdj,
      );
      const hasUnreachableBlocker = hardCycleResurrected.some((h) =>
        !reachableFromActionable.has(h.from)
      ) ||
        stalledSteps.some((s) =>
          !reachableFromActionable.has(s)
        );
      if (hasUnreachableBlocker) {
        flushLiveCondSourceDeps(graph, forcedDropped, passDroppedSteps);
        saveFallback();
        continue;
      }
    }

    // drop stale pins discovered in this pass before pinning newly resurrected
    // upstream-most edges (leaving downstream tentative edges for later passes
    // once upstream widening has settled)
    const baseNextPins = clonePinMap(currentPins);
    for (const edge of unpinned) {
      removePin(baseNextPins, edge);
    }

    const nextStates: Map<Step<string>, Set<Step<string>>>[] = [];
    if (nonCycleResurrected.length > 0) {
      const untainted = nonCycleResurrected.filter((e) =>
        !taintedSteps.has(e.from)
      );
      const pool = untainted.length > 0 ? untainted : nonCycleResurrected;
      const upstream = pool.filter((edge, i) =>
        !pool.some((other, j) =>
          i !== j &&
          canReachViaLiveDeps(
            other.to,
            edge.from,
            graph,
            initialDepsMap,
            activatedRefDepCauses,
            undefined,
            undefined,
            forcedDropped,
          ) &&
          !canReachInAdj(edge.to, other.from, baseCandidateAdj)
        )
      );
      const chosen = upstream.length > 0 ? upstream : pool;
      const groups = groupEdgesByCandidateScc(chosen, baseCandidateAdj);
      const multiGroups = groups.filter((g) => g.length > 1);

      if (multiGroups.length === 0) {
        const primary = clonePinMap(baseNextPins);
        for (const edge of chosen) addPin(primary, edge);
        nextStates.push(primary);
        if (chosen.length > 1) {
          for (const edge of chosen) {
            const single = clonePinMap(baseNextPins);
            addPin(single, edge);
            nextStates.push(single);
          }
        }
      } else {
        const upstreamGroup = pickUpstreamSccGroup(groups, baseCandidateAdj);
        for (const edge of upstreamGroup) {
          const branch = clonePinMap(baseNextPins);
          addPin(branch, edge);
          nextStates.push(branch);
        }
        // if upstreamGroup was a singleton, also include the upstream-most
        // conflicting SCC group as fallback branches in case that singleton is
        // phantom
        if (upstreamGroup.length === 1) {
          const conflictGroup = pickUpstreamSccGroup(
            multiGroups,
            baseCandidateAdj,
          );
          for (const edge of conflictGroup) {
            const branch = clonePinMap(baseNextPins);
            addPin(branch, edge);
            nextStates.push(branch);
          }
        }
      }

      if (
        untainted.length > 0 && untainted.length < nonCycleResurrected.length
      ) {
        for (const edge of nonCycleResurrected) {
          if (!taintedSteps.has(edge.from)) continue;
          const fallback = clonePinMap(baseNextPins);
          addPin(fallback, edge);
          nextStates.push(fallback);
        }
      }
    }

    if (droppedCycleResurrected.length > 0) {
      const groups = groupEdgesByCandidateScc(
        droppedCycleResurrected,
        baseCandidateAdj,
      );
      const targetGroup = pickUpstreamSccGroup(groups, baseCandidateAdj);
      const ordered = [
        ...targetGroup.filter((e) => !taintedSteps.has(e.from)),
        ...targetGroup.filter((e) => taintedSteps.has(e.from)),
      ];
      for (const edge of ordered) {
        const branch = clonePinMap(baseNextPins);
        addPin(branch, edge);
        nextStates.push(branch);
      }
    }

    let pushedAny = false;
    for (let i = nextStates.length - 1; i >= 0; i--) {
      if (pushPinState(nextStates[i])) pushedAny = true;
    }
    if (!pushedAny) {
      if (
        droppedCycleResurrected.length > 0 ||
        hardCycleResurrected.length > 0 ||
        stalledSteps.length > 0
      ) {
        flushLiveCondSourceDeps(graph, forcedDropped, passDroppedSteps);
        saveFallback();
      }
    }
  }

  if (fallbackState) {
    restoreGraph(graph, fallbackState.graph);
    commitPassArtifacts(
      fallbackState.deferredAfterDeps,
      fallbackState.membership,
      fallbackState.droppedSteps,
    );
  } else {
    throw new Error(
      "Cycle detected in step ordering: condition dependencies failed to converge.",
    );
  }
}

function runConditionSourceDeps(
  graph: Map<Step<string>, GraphEntry>,
  initialDepsMap: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  pinnedEdges: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  deferredAfterDeps: DeferredAfterDep[],
  membership: Membership,
  droppedSteps: Set<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
): {
  resurrected: StepEdge[];
  unpinned: StepEdge[];
  stalledSteps: Step<string>[];
  droppedEdges: Map<Step<string>, Set<Step<string>>>;
  droppedRefDeps: Map<Step<string>, Set<Step<string>>>;
  taintedSteps: Set<Step<string>>;
  activatedRefDepCauses: Map<
    Step<string>,
    Map<Step<string>, ActivatedRefDepCause[]>
  >;
  baseCandidateAdj: Map<Step<string>, Set<Step<string>>>;
} {
  const activePins = clonePinMap(pinnedEdges);
  const unpinned: StepEdge[] = [];
  const droppedEdges = new Map<Step<string>, Set<Step<string>>>();
  const droppedRefDeps = new Map<Step<string>, Set<Step<string>>>();
  const candidateSteps = new Set<Step<string>>(graph.keys());
  const discoverQueue = [...graph.keys()];
  const candCondTargets = new Map<Step<string>, Set<Step<string>>>();
  const candRefDepTargets = new Map<Step<string>, Set<Step<string>>>();
  const upstreamCount = new Map<Step<string>, number>();
  const activeUpstreams = new Map<Step<string>, Set<Step<string>>>();
  const resurrected: StepEdge[] = [];
  const resurrectedSet = new Map<Step<string>, Set<Step<string>>>();
  const recordResurrected = (from: Step<string>, to: Step<string>) => {
    let set = resurrectedSet.get(from);
    if (!set) {
      set = new Set<Step<string>>();
      resurrectedSet.set(from, set);
    }
    if (set.has(to)) return;
    set.add(to);
    resurrected.push({ from, to });
  };
  const firedCondEdges: StepEdge[] = [];
  const widenedAdj = new Map<Step<string>, Set<Step<string>>>();
  const activatedRefDepCauses = new Map<
    Step<string>,
    Map<Step<string>, ActivatedRefDepCause[]>
  >();
  const processedAdj = new Map<Step<string>, Set<Step<string>>>();
  for (const [step, deps] of initialDepsMap) {
    if (deps.size > 0) processedAdj.set(step, new Set(deps));
  }

  const recordWidened = (from: Step<string>, to: Step<string>) => {
    let targets = widenedAdj.get(from);
    if (!targets) {
      targets = new Set<Step<string>>();
      widenedAdj.set(from, targets);
    }
    targets.add(to);
  };

  const addCandCondTarget = (from: Step<string>, to: Step<string>) => {
    let set = candCondTargets.get(from);
    if (!set) {
      set = new Set<Step<string>>();
      candCondTargets.set(from, set);
    }
    set.add(to);
  };

  const addCandRefDepTarget = (from: Step<string>, to: Step<string>) => {
    let set = candRefDepTargets.get(from);
    if (!set) {
      set = new Set<Step<string>>();
      candRefDepTargets.set(from, set);
    }
    set.add(to);
  };

  const ensureCandidate = (s: Step<string>) => {
    if (!candidateSteps.has(s)) {
      candidateSteps.add(s);
      discoverQueue.push(s);
    }
  };

  // collect Step/StepRef sources from incoming depEdgeConditions so candidate
  // discovery finds any source that was absorbed during flattening (e.g. dep
  // target `step.if(x || check.ok)(a)` under `x`) but can become live later
  const incomingEdgeSources = new Map<Step<string>, Set<StepSource>>();
  const collectIncomingEdgeCond = (
    dep: Step<string>,
    edgeCond: ConditionLike | null,
  ) => {
    if (edgeCond == null) return;
    const cond = toCondition(edgeCond);
    if (isAlwaysFalse(cond) || isAlwaysTrue(cond)) return;
    for (const s of cond.sources) {
      if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
      let set = incomingEdgeSources.get(dep);
      if (!set) {
        set = new Set<StepSource>();
        incomingEdgeSources.set(dep, set);
      }
      set.add(s);
    }
  };
  for (const entry of graph.values()) {
    for (const [dep, depEdge] of entry.depEdgeConditions) {
      if (depEdge.live != null) {
        for (const edgeCond of depEdge.live) {
          collectIncomingEdgeCond(dep, edgeCond);
        }
      }
      if (depEdge.shadowed) {
        for (const edgeCond of depEdge.shadowed.values()) {
          collectIncomingEdgeCond(dep, edgeCond);
        }
      }
    }
  }

  const expandedStepRefs = new Set<StepRef<string>>();
  const recordCondSourcesFromCond = (
    owner: Step<string>,
    condLike: ConditionLike | undefined,
  ) => {
    if (condLike == null) return;
    const cond = toCondition(condLike);
    if (isAlwaysFalse(cond) || isAlwaysTrue(cond)) return;
    for (const s of cond.sources) {
      if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
      const target = stepOfSource(s);
      addCandCondTarget(owner, target);
      ensureCandidate(target);
      if (s instanceof StepRef) expandStepRef(s);
    }
  };

  const collectDepTreeCandidates = (
    rawItem: StepLike,
    owner: Step<string>,
  ): Step<string>[] => {
    const item = normalizeStepLike(rawItem);
    if (item instanceof StepRef) {
      if (item.step.children.length > 0) {
        if (isDeadCondition(item.condition)) return [];
        const contributed: Step<string>[] = [];
        for (const child of item.step.children) {
          contributed.push(...collectDepTreeCandidates(child, owner));
        }
        for (const s of contributed) {
          recordCondSourcesFromCond(s, item.condition);
        }
        for (const dep of item.dependencies) {
          for (const s of contributed) {
            collectDepTreeCandidates(dep, s);
          }
        }
        return contributed;
      }
      if (isDeadStepRef(item, forcedDropped)) return [];
      const target = item.step;
      addCandRefDepTarget(owner, target);
      ensureCandidate(target);
      recordCondSourcesFromCond(target, item.condition);
      for (const dep of item.dependencies) {
        collectDepTreeCandidates(dep, target);
      }
      return [target];
    }
    if (item.children.length > 0) {
      const contributed: Step<string>[] = [];
      for (const child of item.children) {
        contributed.push(...collectDepTreeCandidates(child, owner));
      }
      return contributed;
    }
    if (forcedDropped?.has(item) || isDeadCondition(item.config.if)) return [];
    addCandRefDepTarget(owner, item);
    ensureCandidate(item);
    return [item];
  };

  const expandStepRef = (ref: StepRef<string>) => {
    if (expandedStepRefs.has(ref) || isDeadStepRef(ref, forcedDropped)) return;
    expandedStepRefs.add(ref);
    ensureCandidate(ref.step);
    recordCondSourcesFromCond(ref.step, ref.condition);
    for (const dep of ref.dependencies) {
      collectDepTreeCandidates(dep, ref.step);
    }
  };

  for (let i = 0; i < discoverQueue.length; i++) {
    const step = discoverQueue[i];
    const entry = graph.get(step);
    const condSources = potentialCondStepSources(
      step,
      entry,
      incomingEdgeSources.get(step),
      forcedDropped,
    );
    for (const src of condSources) {
      const target = stepOfSource(src);
      addCandCondTarget(step, target);
      ensureCandidate(target);
      if (src instanceof StepRef) expandStepRef(src);
    }
    if (entry) {
      for (const dep of entry.deps) ensureCandidate(dep);
    }
  }

  for (const s of candidateSteps) {
    upstreamCount.set(s, 0);
  }
  const baseCandidateAdj = new Map<Step<string>, Set<Step<string>>>();
  for (const step of candidateSteps) {
    const entry = graph.get(step);
    const allTargets = new Set<Step<string>>();
    const condTargets = candCondTargets.get(step);
    if (condTargets) {
      for (const dep of condTargets) allTargets.add(dep);
    }
    const refDepTargets = candRefDepTargets.get(step);
    if (refDepTargets) {
      for (const dep of refDepTargets) allTargets.add(dep);
    }
    if (entry) {
      for (const dep of entry.deps) allTargets.add(dep);
    }
    if (allTargets.size > 0) {
      baseCandidateAdj.set(step, new Set(allTargets));
      activeUpstreams.set(step, allTargets);
      for (const target of allTargets) {
        upstreamCount.set(target, upstreamCount.get(target)! + 1);
      }
    }
  }

  const ready: Step<string>[] = [];
  for (const s of candidateSteps) {
    if (upstreamCount.get(s) === 0) ready.push(s);
  }

  const processed = new Set<Step<string>>();
  const propagatedToNode = new Map<Step<string>, Condition[]>();

  const recordPropagatedDirect = (
    target: Step<string>,
    context: ConditionLike | undefined,
    roots: ReadonlySet<Step<string>>,
    unwidened = false,
    ambiguous = false,
  ) => {
    if (roots.size === 0) return;
    const targetEntry = graph.get(target);
    if (!targetEntry) return;
    targetEntry.propagatedDirect ??= [];
    const isUncond = Boolean(
      targetEntry.hasUnconditionalContext || targetEntry.hasUnconditionalLeaf,
    );
    const nonStatusSubsumed = !isUncond &&
      entryHasUnconditionalNonStatus(targetEntry) &&
      (context == null || !containsStatusCheck(toCondition(context)));
    pushDirectContextForEntry(
      targetEntry.propagatedDirect,
      context,
      roots,
      isUncond,
      unwidened || isUncond || nonStatusSubsumed,
      ambiguous,
    );
  };

  // propagate direct/propagatedDirect only across a processed -> unprocessed
  // frontier (where every ancestor on the path is already processed), so
  // excluding an unprocessed owner in `directSeed` still blocks its
  // `initialDepDeliveries` subtree
  const recordFrontierDelivery = (
    owner: Step<string>,
    dep: Step<string>,
    ctx: ConditionLike | undefined,
    roots: ReadonlySet<Step<string>>,
    ambiguous: boolean,
    ancestorsProcessed: boolean,
  ) => {
    if (!ancestorsProcessed || !processed.has(owner) || processed.has(dep)) {
      return;
    }
    const depEntry = graph.get(dep);
    if (!depEntry) return;
    if (ctx == null) {
      applyDirectContext(depEntry, undefined, roots, ambiguous);
      recordPropagatedDirect(dep, undefined, roots, false, ambiguous);
      return;
    }
    const c = toCondition(ctx);
    if (isDeadCondition(c)) return;
    recordUncondTriggerRoot(depEntry, c, roots, ambiguous);
    for (const branch of splitPropagatedOrBranches(c)) {
      applyDirectContext(depEntry, branch, roots, ambiguous);
      recordPropagatedDirect(dep, branch, roots, false, ambiguous);
    }
  };

  const decrementUpstream = (target: Step<string>) => {
    const next = upstreamCount.get(target)! - 1;
    upstreamCount.set(target, next);
    if (next === 0 && !processed.has(target)) {
      ready.push(target);
    }
  };

  const releaseUpstreamEdge = (from: Step<string>, to: Step<string>) => {
    const set = activeUpstreams.get(from);
    if (!set || !set.delete(to)) return;
    decrementUpstream(to);
  };

  const recordPropagated = (target: Step<string>, cond: Condition) => {
    if (isDeadCondition(cond)) return;
    const targetEntry = graph.get(target);
    if (
      !targetEntry ||
      targetEntry.hasUnconditionalContext ||
      targetEntry.hasUnconditionalLeaf ||
      (entryHasUnconditionalNonStatus(targetEntry) &&
        !containsStatusCheck(cond))
    ) {
      return;
    }
    let extra = propagatedToNode.get(target);
    if (!extra) {
      extra = [];
      propagatedToNode.set(target, extra);
    }
    for (const branch of splitPropagatedOrBranches(cond)) {
      extra.push(branch);
    }
  };

  const stepDirectRootGroups = (
    step: Step<string>,
    entry: GraphEntry,
  ): {
    allRoots: Set<Step<string>>;
    allAmbiguous: boolean;
    singles: {
      entry: GraphEntry;
      roots: ReadonlySet<Step<string>>;
      ambiguous: boolean;
    }[];
  } => {
    const allRoots = new Set<Step<string>>();
    let allAmbiguous = false;
    const dcs = entry.directContexts;
    if (dcs) {
      for (const dc of dcs) {
        if (dc.ambiguous) allAmbiguous = true;
        for (const r of dc.roots) allRoots.add(r);
      }
    }
    if (allRoots.size === 0) allRoots.add(step);
    const singles: {
      entry: GraphEntry;
      roots: ReadonlySet<Step<string>>;
      ambiguous: boolean;
    }[] = [];
    if (dcs && allRoots.size > 1) {
      const seenGroups: ReadonlySet<Step<string>>[] = [];
      const addGroup = (roots: ReadonlySet<Step<string>>) => {
        if (roots.size === 0 || roots.size >= allRoots.size) return;
        if (seenGroups.some((g) => sameStepSet(g, roots))) return;
        const subDcs = dcs.filter((other) =>
          isStepSetSubset(other.roots, roots)
        );
        if (subDcs.length === 0) return;
        seenGroups.push(roots);
        const subEntry: GraphEntry = {
          deps: entry.deps,
          depEdgeConditions: entry.depEdgeConditions,
          afterDeps: entry.afterDeps,
          contexts: [],
        };
        for (const other of subDcs) {
          if (other.fromLeaf) {
            applyContextCondition(subEntry, other.cond, true);
          } else if (other.cond == null) {
            subEntry.hasUnconditionalContext = true;
            subEntry.contexts = [];
          } else {
            applyContextCondition(subEntry, other.cond, false);
          }
        }
        singles.push({
          entry: subEntry,
          roots: new Set(roots),
          ambiguous: subDcs.some((other) => other.ambiguous),
        });
      };
      for (const dc of dcs) {
        addGroup(dc.roots);
      }
      if (allRoots.size > 2) {
        for (const omit of allRoots) {
          const without = new Set(allRoots);
          without.delete(omit);
          addGroup(without);
        }
      }
    }
    return { allRoots, allAmbiguous, singles };
  };

  const applyToTarget = (
    target: Step<string>,
    cond: Condition,
    roots: ReadonlySet<Step<string>>,
    skipDirect = false,
    ambiguous = false,
  ) => {
    if (isDeadCondition(cond)) return;
    const targetEntry = ensureEntry(graph, target);
    const branches = splitPropagatedOrBranches(cond);
    if (!skipDirect) {
      for (const branch of branches) {
        applyDirectContext(targetEntry, branch, roots, ambiguous);
        recordPropagatedDirect(target, branch, roots, false, ambiguous);
      }
    }
    if (
      targetEntry.hasUnconditionalContext || targetEntry.hasUnconditionalLeaf
    ) {
      return;
    }
    const hasUncondNonStatus = entryHasUnconditionalNonStatus(targetEntry);
    const wideningBranches = hasUncondNonStatus
      ? branches.filter(containsStatusCheck)
      : branches;
    if (wideningBranches.length === 0) return;

    let extra = propagatedToNode.get(target);
    if (!extra) {
      extra = [];
      propagatedToNode.set(target, extra);
    }
    for (const branch of wideningBranches) {
      applyContextCondition(targetEntry, branch);
      extra.push(branch);
    }
  };

  const recordActivatedRefDep = (
    owner: Step<string>,
    dep: Step<string>,
    cause: ActivatedRefDepCause,
  ) => {
    let byDep = activatedRefDepCauses.get(owner);
    if (!byDep) {
      byDep = new Map();
      activatedRefDepCauses.set(owner, byDep);
    }
    let causes = byDep.get(dep);
    if (!causes) {
      causes = [];
      byDep.set(dep, causes);
    }
    if (!causes.some((c) => c.from === cause.from && c.ref === cause.ref)) {
      causes.push(cause);
    }
  };

  const flattenHooks: FlattenHooks = {
    onLeafContext: (leaf, ctx) => {
      if (ctx != null) recordPropagated(leaf, toCondition(ctx));
    },
    onDepEdge: (owner, dep) => {
      recordWidened(owner, dep);
      if (!processed.has(dep)) {
        let adj = processedAdj.get(owner);
        if (!adj) {
          adj = new Set<Step<string>>();
          processedAdj.set(owner, adj);
        }
        adj.add(dep);
      }
    },
  };

  const drainReady = () => {
    let head = 0;
    while (head < ready.length) {
      const step = ready[head++];
      if (processed.has(step)) continue;
      processed.add(step);

      const entry = graph.get(step);
      const initialDeps = entry ? [...entry.deps] : [];
      const unguardedLiveSrcSet = new Set<Step<string>>();

      if (entry) {
        const { allRoots, allAmbiguous, singles } = stepDirectRootGroups(
          step,
          entry,
        );
        const effective = effectiveConditionOf(step, entry);
        if (
          effective != null &&
          !isAlwaysFalse(effective) &&
          !isAlwaysTrue(effective)
        ) {
          const liveSources: StepSource[] = [];
          for (const source of effective.sources) {
            if (!isStepSource(source)) continue;
            if (isDeadStepSource(source, forcedDropped)) {
              markStepLikeDropped(source, droppedSteps);
              continue;
            }
            liveSources.push(source);
          }
          if (liveSources.length > 0) {
            const depContext = toCondition(propagatableCondition(effective)!);
            let adj = processedAdj.get(step);
            if (!adj) {
              adj = new Set<Step<string>>();
              processedAdj.set(step, adj);
            }
            const truncatedSources = new Set<StepSource>();
            if (entry.directContexts && allRoots.size > 2) {
              // budgeted hitting-set enumeration of minimal conjunctive root
              // subsets per live source; marks `allRoots` ambiguous if the cap
              // is hit before all minimal subsets are enumerated
              const dcs = entry.directContexts;
              const entryForRoots = (
                roots: ReadonlySet<Step<string>>,
              ): GraphEntry | undefined => {
                const subDcs = dcs.filter((other) =>
                  isStepSetSubset(other.roots, roots)
                );
                if (subDcs.length === 0) return undefined;
                const subEntry: GraphEntry = {
                  deps: entry.deps,
                  depEdgeConditions: entry.depEdgeConditions,
                  afterDeps: entry.afterDeps,
                  contexts: [],
                };
                for (const other of subDcs) {
                  if (other.fromLeaf) {
                    applyContextCondition(subEntry, other.cond, true);
                  } else if (other.cond == null) {
                    subEntry.hasUnconditionalContext = true;
                    subEntry.contexts = [];
                  } else {
                    applyContextCondition(subEntry, other.cond, false);
                  }
                }
                return subEntry;
              };
              const MAX_MIN_SUBSETS = 32;
              const MAX_BRANCHES = 256;
              for (const source of liveSources) {
                const hasLive = (roots: ReadonlySet<Step<string>>): boolean => {
                  const subEntry = entryForRoots(roots);
                  if (!subEntry) return false;
                  const subEff = effectiveConditionOf(step, subEntry);
                  return Boolean(
                    subEff &&
                      !isAlwaysFalse(subEff) &&
                      !isAlwaysTrue(subEff) &&
                      subEff.sources.has(source),
                  );
                };
                const findMinimal = (
                  allowed: ReadonlySet<Step<string>>,
                ): Set<Step<string>> | undefined => {
                  const candidate = new Set<Step<string>>(allowed);
                  if (!hasLive(candidate)) {
                    // strip roots supplying an unabsorbed non-source status
                    // check so removing their absorber does not hide a live
                    // strict subset inside `allowed`
                    for (let pass = 0; pass < allowed.size; pass++) {
                      const subEntry = entryForRoots(candidate);
                      if (!subEntry || subEntry.hasUnconditionalContext) {
                        return undefined;
                      }
                      const rawCandidateConds = stepConfigHasStatus(step)
                        ? subEntry.contexts.map(toCondition)
                        : materializeImplicitSuccess(
                          subEntry.contexts.map(toCondition),
                        );
                      const subBranches = simplifyUnfactoredBranches(
                        rawCandidateConds,
                      );
                      if (
                        subBranches.length === 0 ||
                        subBranches.every(isDeadCondition) ||
                        subBranches.some(isAlwaysTrue)
                      ) {
                        return undefined;
                      }
                      const statusBranchKeys = new Set<string>();
                      for (const b of subBranches) {
                        if (containsStatusCheck(b) && !b.sources.has(source)) {
                          statusBranchKeys.add(canonicalAndKey(b));
                        }
                      }
                      if (statusBranchKeys.size === 0) return undefined;
                      const sourceDcs: DirectContext[] = [];
                      const sourceRoots = new Set<Step<string>>();
                      const suppressorRoots = new Set<Step<string>>();
                      const fallbackStatusDcs: {
                        roots: ReadonlySet<Step<string>>;
                        cond: Condition;
                      }[] = [];
                      for (const dc of dcs) {
                        if (
                          dc.cond == null ||
                          !isStepSetSubset(dc.roots, candidate)
                        ) {
                          continue;
                        }
                        const cond = toCondition(dc.cond);
                        if (cond.sources.has(source)) {
                          sourceDcs.push(dc);
                          for (const r of dc.roots) sourceRoots.add(r);
                        }
                        if (!containsStatusCheck(cond)) continue;
                        const nonSourceStatus = splitDistributedStatusBranches(
                          cond,
                        ).filter(
                          (b) =>
                            containsStatusCheck(b) && !b.sources.has(source),
                        );
                        if (nonSourceStatus.length === 0) continue;
                        if (
                          nonSourceStatus.some((b) =>
                            statusBranchKeys.has(canonicalAndKey(b))
                          )
                        ) {
                          for (const r of dc.roots) suppressorRoots.add(r);
                        } else {
                          fallbackStatusDcs.push({ roots: dc.roots, cond });
                        }
                      }
                      const dropSuppressorRoots = (
                        rootsToDrop: ReadonlySet<Step<string>>,
                      ): boolean => {
                        let dropped = false;
                        for (const r of rootsToDrop) {
                          if (!sourceRoots.has(r) && candidate.delete(r)) {
                            dropped = true;
                          }
                        }
                        if (dropped) return true;
                        for (const r of rootsToDrop) {
                          if (
                            candidate.has(r) &&
                            sourceDcs.some(
                              (sdc) =>
                                !sdc.roots.has(r) &&
                                isStepSetSubset(sdc.roots, candidate),
                            )
                          ) {
                            candidate.delete(r);
                            dropped = true;
                          }
                        }
                        return dropped;
                      };
                      let droppedAny = dropSuppressorRoots(suppressorRoots);
                      if (!droppedAny && fallbackStatusDcs.length > 0) {
                        // fallback for merged or over-cap suppressors (e.g.
                        // `x && z && b && failure()` + `x && z && !b && failure()`
                        // merging to `x && z && failure()`): drop roots
                        // contributing a non-source status branch not subsumed
                        // under Phase A/B/C absorption by `subBranches` and raw
                        // `candidate` contexts
                        const extraNonStatus = collectAbsorptionNonStatus([
                          ...subBranches,
                          ...rawCandidateConds,
                        ]);
                        const fallbackRoots = new Set<Step<string>>();
                        for (const { roots, cond } of fallbackStatusDcs) {
                          const condFlat = splitPropagatedOrBranches(cond).map(
                            deduplicateAndTerms,
                          );
                          const { statusKept } = filterUnsubsumedStatusBranches(
                            condFlat,
                            condFlat,
                            extraNonStatus,
                          );
                          if (statusKept.some((b) => !b.sources.has(source))) {
                            for (const r of roots) fallbackRoots.add(r);
                          }
                        }
                        droppedAny = dropSuppressorRoots(fallbackRoots);
                      }
                      if (!droppedAny) return undefined;
                      if (hasLive(candidate)) break;
                    }
                    if (!hasLive(candidate)) return undefined;
                  }
                  let shrunk = true;
                  while (shrunk) {
                    shrunk = false;
                    for (const r of [...candidate]) {
                      if (candidate.size <= 1) break;
                      candidate.delete(r);
                      if (hasLive(candidate)) {
                        shrunk = true;
                      } else {
                        candidate.add(r);
                      }
                    }
                  }
                  return candidate;
                };
                const found: Set<Step<string>>[] = [];
                const seenForb: Set<Step<string>>[] = [new Set()];
                const deadForb: Set<Step<string>>[] = [];
                const queue: Set<Step<string>>[] = [seenForb[0]];
                let truncated = false;
                for (let qi = 0; qi < queue.length; qi++) {
                  const forb = queue[qi];
                  const allowed = new Set<Step<string>>();
                  for (const r of allRoots) {
                    if (!forb.has(r)) allowed.add(r);
                  }
                  const minSet = findMinimal(allowed);
                  if (!minSet) {
                    const hasNonSourceStatus = dcs.some(
                      (dc) =>
                        dc.cond != null &&
                        isStepSetSubset(dc.roots, allowed) &&
                        !toCondition(dc.cond).sources.has(source) &&
                        containsStatusCheck(toCondition(dc.cond)),
                    );
                    if (!hasNonSourceStatus) deadForb.push(forb);
                    continue;
                  }
                  if (!found.some((f) => sameStepSet(f, minSet))) {
                    if (found.length >= MAX_MIN_SUBSETS) {
                      truncated = true;
                      break;
                    }
                    found.push(minSet);
                  }
                  for (const r of minSet) {
                    const nextForb = new Set<Step<string>>(forb);
                    nextForb.add(r);
                    if (
                      seenForb.some((sf) => sameStepSet(sf, nextForb)) ||
                      deadForb.some((df) => isStepSetSubset(df, nextForb))
                    ) {
                      continue;
                    }
                    if (seenForb.length >= MAX_BRANCHES) {
                      truncated = true;
                      break;
                    }
                    seenForb.push(nextForb);
                    queue.push(nextForb);
                  }
                  if (truncated) break;
                }
                if (truncated) truncatedSources.add(source);
                for (const minSet of found) {
                  if (
                    minSet.size > 0 &&
                    minSet.size < allRoots.size &&
                    !singles.some((s) => sameStepSet(s.roots, minSet))
                  ) {
                    const minEntry = entryForRoots(minSet);
                    if (minEntry) {
                      const minAmbiguous = dcs.some(
                        (other) =>
                          other.ambiguous &&
                          isStepSetSubset(other.roots, minSet),
                      );
                      singles.push({
                        entry: minEntry,
                        roots: minSet,
                        ambiguous: minAmbiguous,
                      });
                    }
                  }
                }
              }
            }
            const handledStep = new Set<Step<string>>();
            const skippedStep = new Set<Step<string>>();
            for (const source of liveSources) {
              const srcStep = stepOfSource(source);
              ensureEntry(graph, srcStep);
              entry.deps.add(srcStep);
              const isProcessed = processed.has(srcStep);
              if (!handledStep.has(srcStep)) {
                handledStep.add(srcStep);
                if (isProcessed) {
                  recordResurrected(step, srcStep);
                }
                // skip widening an already-processed step that can already
                // reach this step via causal widening edges so cycle
                // self-widening cannot erase the return edge
                if (
                  isProcessed &&
                  reachableInAdjacency(srcStep, processedAdj).has(step)
                ) {
                  skippedStep.add(srcStep);
                } else if (!isProcessed) {
                  // only unprocessed targets can propagate widening onward
                  adj.add(srcStep);
                  if (!initialDepsMap.get(step)?.has(srcStep)) {
                    firedCondEdges.push({ from: step, to: srcStep });
                  }
                  recordWidened(step, srcStep);
                }
              }
              if (skippedStep.has(srcStep)) continue;

              const targetCtx = source instanceof StepRef &&
                  source.condition != null
                ? toCondition(
                  combineAndConditions(depContext, source.condition)!,
                )
                : depContext;
              if (!(source instanceof StepRef) || source.condition == null) {
                unguardedLiveSrcSet.add(srcStep);
              }
              const isAmbiguous = allAmbiguous || truncatedSources.has(source);
              applyToTarget(srcStep, targetCtx, allRoots, false, isAmbiguous);

              if (source instanceof StepRef) {
                const srcEntry = graph.get(srcStep)!;
                if (source.dependencies.length > 0) {
                  recordUncondTriggerRoot(
                    srcEntry,
                    targetCtx,
                    allRoots,
                    isAmbiguous,
                  );
                }
                const refDepCtx = combineAndConditions(
                  propagatableCondition(targetCtx),
                  propagatableConfigIf(srcStep),
                );
                const cause: ActivatedRefDepCause = {
                  from: step,
                  ref: source,
                };
                const stepFlattenHooks: FlattenHooks = {
                  ...flattenHooks,
                  rootAmbiguous: isAmbiguous,
                  widensDep: true,
                  onLeafContext: (leaf, ctx) => {
                    flattenHooks.onLeafContext?.(leaf, ctx);
                    if (!processed.has(leaf)) {
                      adj.add(leaf);
                      recordWidened(step, leaf);
                    }
                  },
                  onDepDelivery: (owner, dep, ctx, ancestors) => {
                    let ancestorsProcessed = true;
                    if (ancestors) {
                      for (const anc of ancestors) {
                        if (!processed.has(anc)) {
                          ancestorsProcessed = false;
                          break;
                        }
                      }
                    }
                    recordFrontierDelivery(
                      owner,
                      dep,
                      ctx,
                      allRoots,
                      isAmbiguous,
                      ancestorsProcessed,
                    );
                  },
                  onDepEdge: (owner, dep) => {
                    recordActivatedRefDep(owner, dep, cause);
                    if (processed.has(dep)) {
                      recordResurrected(owner, dep);
                    }
                    flattenHooks.onDepEdge?.(owner, dep);
                  },
                  shouldSkipWiden: (target, ancestors) => {
                    if (!processed.has(target) || !ancestors) return false;
                    const reachable = reachableInAdjacency(
                      target,
                      processedAdj,
                    );
                    for (const anc of ancestors) {
                      if (reachable.has(anc)) return true;
                    }
                    return false;
                  },
                };
                const baseAncestors = new Set<Step<string>>([step, srcStep]);
                for (const dep of source.dependencies) {
                  flattenDep(
                    dep,
                    srcStep,
                    srcEntry,
                    graph,
                    deferredAfterDeps,
                    membership,
                    droppedSteps,
                    refDepCtx,
                    forcedDropped,
                    stepFlattenHooks,
                    baseAncestors,
                    allRoots,
                  );
                }
                for (const dep of source.afterDependencies) {
                  deferredAfterDeps.push({ step: srcStep, target: dep });
                }
              }
            }
            for (const sub of singles) {
              const subEff = effectiveConditionOf(step, sub.entry);
              if (
                subEff == null ||
                isAlwaysFalse(subEff) ||
                isAlwaysTrue(subEff)
              ) {
                continue;
              }
              const subDepCtx = toCondition(propagatableCondition(subEff)!);
              for (const source of subEff.sources) {
                if (
                  !isStepSource(source) ||
                  isDeadStepSource(source, forcedDropped)
                ) {
                  continue;
                }
                const srcStep = stepOfSource(source);
                if (skippedStep.has(srcStep)) continue;
                const srcEntry = graph.get(srcStep);
                if (!srcEntry) continue;
                const subTargetCtx = source instanceof StepRef &&
                    source.condition != null
                  ? toCondition(
                    combineAndConditions(subDepCtx, source.condition)!,
                  )
                  : subDepCtx;
                if (isDeadCondition(subTargetCtx)) continue;
                for (const branch of splitPropagatedOrBranches(subTargetCtx)) {
                  applyDirectContext(
                    srcEntry,
                    branch,
                    sub.roots,
                    sub.ambiguous,
                  );
                  recordPropagatedDirect(
                    srcStep,
                    branch,
                    sub.roots,
                    false,
                    sub.ambiguous,
                  );
                }
                if (
                  source instanceof StepRef && source.dependencies.length > 0
                ) {
                  recordUncondTriggerRoot(
                    srcEntry,
                    subTargetCtx,
                    sub.roots,
                    sub.ambiguous,
                  );
                  const subRefDepCtx = combineAndConditions(
                    propagatableCondition(subTargetCtx),
                    propagatableConfigIf(srcStep),
                  );
                  if (!isContradictoryCondition(subRefDepCtx)) {
                    const isStepProcessed = (s: Step<string>) =>
                      processed.has(s);
                    const onSubDelivery = (
                      owner: Step<string>,
                      dep: Step<string>,
                      ctx: ConditionLike | undefined,
                      ancestorsProcessed: boolean,
                    ) => {
                      recordFrontierDelivery(
                        owner,
                        dep,
                        ctx,
                        sub.roots,
                        sub.ambiguous,
                        ancestorsProcessed,
                      );
                    };
                    const srcProcessed = processed.has(srcStep);
                    for (const dep of source.dependencies) {
                      const depContribs = recordDepTreeRootEntries(
                        dep,
                        subRefDepCtx,
                        undefined,
                        sub.roots,
                        graph,
                        forcedDropped,
                        false,
                        undefined,
                        sub.ambiguous,
                        onSubDelivery,
                        srcProcessed,
                        isStepProcessed,
                        true,
                      );
                      for (const { step: ds, relativeCond } of depContribs) {
                        if (srcEntry.deps.has(ds)) {
                          recordDepEdgeEntry(
                            srcEntry,
                            ds,
                            relativeCond,
                            sub.roots,
                          );
                          const deliveryCtx = combineAndConditions(
                            subRefDepCtx,
                            relativeCond,
                          );
                          recordInitialDepDelivery(
                            srcEntry,
                            ds,
                            deliveryCtx,
                            sub.roots,
                            sub.ambiguous,
                            true,
                          );
                          onSubDelivery(srcStep, ds, deliveryCtx, srcProcessed);
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }

        // forward newly propagated contexts down existing dependsOn deps,
        // preserving any relative StepRef conditions attached to each target
        const extra = propagatedToNode.get(step);
        if (extra && extra.length > 0 && !isDeadCondition(step.config.if)) {
          const branches = simplifyForwardedBranches(
            extra,
            stepConfigHasStatus(step),
          );
          const cfgIf = propagatableConfigIf(step);
          for (const dep of initialDeps) {
            const depProcessed = processed.has(dep);
            if (
              depProcessed &&
              reachableInAdjacency(dep, processedAdj).has(step)
            ) {
              recordResurrected(step, dep);
              continue;
            }
            const edgeConds = entry.depEdgeConditions.get(dep)?.live;
            if (unguardedLiveSrcSet.has(dep) && edgeConds == null) continue;
            let forwardedAny = false;
            const forwardCtx = (ctx: ConditionLike | undefined) => {
              if (ctx != null) {
                const cond = toCondition(ctx);
                if (!isDeadCondition(cond)) {
                  applyToTarget(dep, cond, allRoots, true);
                  recordWidened(step, dep);
                  forwardedAny = true;
                }
              }
            };
            for (const branch of branches) {
              const baseCtx = combineAndConditions(
                propagatableCondition(branch),
                cfgIf,
              );
              if (edgeConds == null) {
                forwardCtx(baseCtx);
              } else {
                for (const edgeCond of edgeConds) {
                  if (edgeCond == null) {
                    if (!unguardedLiveSrcSet.has(dep)) forwardCtx(baseCtx);
                  } else {
                    forwardCtx(combineAndConditions(baseCtx, edgeCond));
                  }
                }
              }
            }
            if (depProcessed && forwardedAny) {
              recordResurrected(step, dep);
            }
          }
        }

        // step is processed (outside any future SCC), so contexts it delivered
        // down initial dependsOn edges are external for those deps: replay exact
        // per-encounter flattening deliveries first, then forward any Phase-2
        // widened contexts received via propagatedDirect
        if (initialDeps.length > 0 && !isDeadCondition(step.config.if)) {
          if (entry.initialDepDeliveries) {
            for (const dep of initialDeps) {
              if (processed.has(dep)) continue;
              const depEntry = graph.get(dep);
              if (!depEntry) continue;
              const deliveries = entry.initialDepDeliveries.get(dep);
              if (!deliveries) continue;
              for (const dc of deliveries) {
                const dcAmbiguous = Boolean(dc.ambiguous);
                applyDirectContext(
                  depEntry,
                  dc.cond,
                  dc.roots,
                  dcAmbiguous,
                );
                if (dc.widensDep) {
                  recordUncondTriggerRoot(
                    depEntry,
                    dc.cond,
                    dc.roots,
                    dcAmbiguous,
                  );
                  if (dc.cond == null) {
                    recordPropagatedDirect(
                      dep,
                      undefined,
                      dc.roots,
                      false,
                      dcAmbiguous,
                    );
                  } else {
                    const c = toCondition(dc.cond);
                    if (!isDeadCondition(c)) {
                      for (const branch of splitPropagatedOrBranches(c)) {
                        recordPropagatedDirect(
                          dep,
                          branch,
                          dc.roots,
                          false,
                          dcAmbiguous,
                        );
                      }
                    }
                  }
                }
              }
            }
          }
          const propDcs = entry.propagatedDirect;
          if (propDcs && propDcs.length > 0) {
            const cfgIf = propagatableConfigIf(step);
            const isUncondOwner = Boolean(
              entry.hasUnconditionalContext || entry.hasUnconditionalLeaf,
            );
            // keep entries blocked from widening `contexts` by an unconditional
            // upstream separate so they never inject phantom `directContexts`
            // onto downstream deps and stay tagged `unwidened` across hops
            const forwardPropGroup = (
              group: readonly DirectContext[],
              unwidenedOnly: boolean,
            ) => {
              if (group.length === 0) return;
              const forwardProp = (
                srcCond: ConditionLike | undefined,
                srcRoots: ReadonlySet<Step<string>>,
                srcAmbiguous = false,
              ) => {
                const baseCtx = srcCond == null
                  ? cfgIf
                  : combineAndConditions(propagatableCondition(srcCond), cfgIf);
                if (isDeadCondition(baseCtx)) return;
                const applyWithConds = (
                  dep: Step<string>,
                  depEntry: GraphEntry,
                  conds: DepEdgeCondList | undefined,
                  roots: ReadonlySet<Step<string>>,
                ) => {
                  const deliver = (ctx: ConditionLike | undefined) => {
                    if (!unwidenedOnly) {
                      applyDirectContext(
                        depEntry,
                        ctx,
                        roots,
                        srcAmbiguous,
                      );
                    }
                    recordPropagatedDirect(
                      dep,
                      ctx,
                      roots,
                      unwidenedOnly,
                      srcAmbiguous,
                    );
                  };
                  if (
                    conds == null ||
                    (baseCtx == null && conds.includes(null))
                  ) {
                    deliver(baseCtx);
                  } else {
                    for (const ec of conds) {
                      if (ec == null) {
                        deliver(baseCtx);
                      } else {
                        const childCtx = combineAndConditions(baseCtx, ec);
                        if (!isDeadCondition(childCtx)) {
                          deliver(childCtx);
                        }
                      }
                    }
                  }
                };
                for (const dep of initialDeps) {
                  if (processed.has(dep)) continue;
                  const depEntry = graph.get(dep);
                  if (!depEntry) continue;
                  const rootEntries = entry.depEdgeEntries?.get(dep);
                  if (rootEntries && rootEntries.length > 0) {
                    const allowedEntries: DepEdgeRootEntry[] = [];
                    for (const re of rootEntries) {
                      if (unwidenedOnly) {
                        if (re.roots.size === 0) continue;
                        let allInSrc = true;
                        for (const r of re.roots) {
                          if (!srcRoots.has(r)) {
                            allInSrc = false;
                            break;
                          }
                        }
                        if (!allInSrc) continue;
                      }
                      allowedEntries.push(re);
                      const combinedRoots = new Set<Step<string>>(srcRoots);
                      for (const r of re.roots) combinedRoots.add(r);
                      applyWithConds(
                        dep,
                        depEntry,
                        re.conds.live,
                        combinedRoots,
                      );
                    }
                    if (allowedEntries.length > 1 && baseCtx != null) {
                      for (let i = 0; i < allowedEntries.length; i++) {
                        const re = allowedEntries[i];
                        if (!re.conds.shadowed) continue;
                        for (const [expr, shadowCond] of re.conds.shadowed) {
                          for (let j = 0; j < allowedEntries.length; j++) {
                            if (j === i) continue;
                            const re2 = allowedEntries[j];
                            let c2: Condition | undefined;
                            let fromShadowed = false;
                            if (re2.conds.live != null) {
                              const hit = re2.conds.live.find(
                                (c) =>
                                  c != null &&
                                  toCondition(c).toExpression() === expr,
                              );
                              if (hit != null) c2 = toCondition(hit);
                            }
                            if (c2 == null && j > i) {
                              c2 = re2.conds.shadowed?.get(expr);
                              if (c2 != null) fromShadowed = true;
                            }
                            if (c2 == null) continue;
                            const merged = mergeDuplicateSources(
                              c2,
                              shadowCond,
                            );
                            if (
                              (fromShadowed || merged !== c2) &&
                              survivesUnguardedDepEdge(merged)
                            ) {
                              const combinedRoots = new Set<Step<string>>(
                                srcRoots,
                              );
                              for (const r of re.roots) combinedRoots.add(r);
                              for (const r of re2.roots) combinedRoots.add(r);
                              applyWithConds(
                                dep,
                                depEntry,
                                [merged],
                                combinedRoots,
                              );
                            }
                          }
                        }
                      }
                    }
                  } else if (!unwidenedOnly) {
                    const combinedRoots = new Set<Step<string>>(srcRoots);
                    for (const r of allRoots) combinedRoots.add(r);
                    applyWithConds(
                      dep,
                      depEntry,
                      entry.depEdgeConditions.get(dep)?.live,
                      combinedRoots,
                    );
                  }
                }
              };
              const mergedPropConds: Condition[] = [];
              const singleDcBranchKeys = new Set<string>();
              let hasUncondProp = false;
              for (const dc of group) {
                if (dc.cond == null) {
                  hasUncondProp = true;
                } else {
                  const cond = toCondition(dc.cond);
                  mergedPropConds.push(cond);
                  for (const b of splitDistributedStatusBranches(cond)) {
                    singleDcBranchKeys.add(canonicalAndKey(b));
                  }
                }
              }
              const forwardMergedBranch = (b: Condition, bKey: string) => {
                const condDcs = group.filter((d) => d.cond != null);
                const condItems = condDcs.map((d) => toCondition(d.cond!));
                const ownerCfgHasStatus = stepConfigHasStatus(step);
                const hasBranch = (indices: readonly number[]): boolean => {
                  if (indices.length === 0) return false;
                  return simplifyForwardedUnfactored(
                    indices.map((i) => condItems[i]),
                    ownerCfgHasStatus,
                  ).some((sub) => canonicalAndKey(sub) === bKey);
                };
                const findMinimalIdx = (
                  allowed: readonly number[],
                ): number[] | undefined => {
                  const kept = [...allowed];
                  if (!hasBranch(kept)) {
                    if (!containsStatusCheck(b)) return undefined;
                    for (let pass = 0; pass < allowed.length; pass++) {
                      if (kept.length === 0) return undefined;
                      const keptConds = kept.map((i) => condItems[i]);
                      const mBranches = simplifyForwardedUnfactored(
                        keptConds,
                        ownerCfgHasStatus,
                      );
                      if (mBranches.length === 0) return undefined;
                      const statusKeys = new Set<string>();
                      for (const sub of mBranches) {
                        const subKey = canonicalAndKey(sub);
                        if (containsStatusCheck(sub) && subKey !== bKey) {
                          statusKeys.add(subKey);
                        }
                      }
                      if (statusKeys.size === 0) return undefined;
                      let droppedAny = false;
                      const fallbackIndices: number[] = [];
                      for (let i = kept.length - 1; i >= 0; i--) {
                        const c = condItems[kept[i]];
                        if (!containsStatusCheck(c)) continue;
                        const statusSubs = splitDistributedStatusBranches(c)
                          .filter(
                            (sub) =>
                              containsStatusCheck(sub) &&
                              canonicalAndKey(sub) !== bKey,
                          );
                        if (statusSubs.length === 0) continue;
                        if (
                          statusSubs.some((sub) =>
                            statusKeys.has(canonicalAndKey(sub))
                          )
                        ) {
                          kept.splice(i, 1);
                          droppedAny = true;
                        } else {
                          fallbackIndices.push(i);
                        }
                      }
                      if (!droppedAny && fallbackIndices.length > 0) {
                        const extraNonStatus = collectAbsorptionNonStatus([
                          ...mBranches,
                          ...keptConds,
                        ]);
                        if (extraNonStatus.length > 0) {
                          for (const i of fallbackIndices) {
                            const c = condItems[kept[i]];
                            const condFlat = splitPropagatedOrBranches(c).map(
                              deduplicateAndTerms,
                            );
                            const { statusKept } =
                              filterUnsubsumedStatusBranches(
                                condFlat,
                                condFlat,
                                extraNonStatus,
                              );
                            if (
                              statusKept.some(
                                (sub) => canonicalAndKey(sub) !== bKey,
                              )
                            ) {
                              kept.splice(i, 1);
                              droppedAny = true;
                            }
                          }
                        }
                      }
                      if (!droppedAny) return undefined;
                      if (hasBranch(kept)) break;
                    }
                    if (!hasBranch(kept)) return undefined;
                  }
                  let shrunk = true;
                  while (shrunk) {
                    shrunk = false;
                    for (let i = kept.length - 1; i >= 0; i--) {
                      if (kept.length <= 1) break;
                      const removed = kept[i];
                      kept.splice(i, 1);
                      if (hasBranch(kept)) {
                        shrunk = true;
                      } else {
                        kept.splice(i, 0, removed);
                      }
                    }
                  }
                  return kept;
                };
                const sameNumSet = (
                  a: readonly number[],
                  bSet: readonly number[],
                ) =>
                  a.length === bSet.length &&
                  a.every((v, idx) => v === bSet[idx]);
                const isNumSub = (
                  sub: readonly number[],
                  sup: readonly number[],
                ) =>
                  sub.length <= sup.length &&
                  sub.every((v) => sup.includes(v));
                const MAX_MIN = 32;
                const MAX_BR = 256;
                const found: number[][] = [];
                const seenForb: number[][] = [[]];
                const deadForb: number[][] = [];
                const queue: number[][] = [seenForb[0]];
                let truncated = false;
                for (let qi = 0; qi < queue.length; qi++) {
                  const forb = queue[qi];
                  const allowed: number[] = [];
                  for (let i = 0; i < condDcs.length; i++) {
                    if (!forb.includes(i)) allowed.push(i);
                  }
                  const minIdx = findMinimalIdx(allowed);
                  if (!minIdx) {
                    if (
                      !allowed.some((i) => containsStatusCheck(condItems[i]))
                    ) {
                      deadForb.push(forb);
                    }
                    continue;
                  }
                  if (!found.some((f) => sameNumSet(f, minIdx))) {
                    if (found.length >= MAX_MIN) {
                      truncated = true;
                      break;
                    }
                    found.push(minIdx);
                  }
                  for (const idx of minIdx) {
                    const nextForb = [...forb, idx].sort((a, c) => a - c);
                    if (
                      seenForb.some((sf) => sameNumSet(sf, nextForb)) ||
                      deadForb.some((df) => isNumSub(df, nextForb))
                    ) {
                      continue;
                    }
                    if (seenForb.length >= MAX_BR) {
                      truncated = true;
                      break;
                    }
                    seenForb.push(nextForb);
                    queue.push(nextForb);
                  }
                  if (truncated) break;
                }
                for (const minIdx of found) {
                  const roots = new Set<Step<string>>();
                  let amb = false;
                  for (const idx of minIdx) {
                    const d = condDcs[idx];
                    if (d.ambiguous) amb = true;
                    for (const r of d.roots) roots.add(r);
                  }
                  forwardProp(b, roots, amb);
                }
                if (truncated) {
                  const allCondRoots = new Set<Step<string>>();
                  for (const d of condDcs) {
                    for (const r of d.roots) allCondRoots.add(r);
                  }
                  forwardProp(b, allCondRoots, true);
                }
              };
              if (!hasUncondProp && mergedPropConds.length > 0) {
                const seenMergedKeys = new Set<string>();
                for (
                  const b of simplifyForwardedUnfactored(
                    mergedPropConds,
                    stepConfigHasStatus(step),
                  )
                ) {
                  const bKey = canonicalAndKey(b);
                  if (
                    !singleDcBranchKeys.has(bKey) &&
                    !seenMergedKeys.has(bKey)
                  ) {
                    seenMergedKeys.add(bKey);
                    forwardMergedBranch(b, bKey);
                  }
                }
              }
              for (const dc of group) {
                forwardProp(dc.cond, dc.roots, Boolean(dc.ambiguous));
              }
            };
            if (isUncondOwner) {
              forwardPropGroup(propDcs, true);
            } else {
              const widened: DirectContext[] = [];
              const unwidened: DirectContext[] = [];
              for (const dc of propDcs) {
                if (dc.unwidened) unwidened.push(dc);
                else widened.push(dc);
              }
              forwardPropGroup(widened, false);
              forwardPropGroup(unwidened, true);
            }
          }
        }
      }

      const remaining = activeUpstreams.get(step);
      if (remaining) {
        for (const target of [...remaining]) {
          releaseUpstreamEdge(step, target);
        }
      }
    }
    ready.length = 0;
  };

  // if unprocessed steps remain, first prune any unreachable dead candidate
  // cycles (not in graph and unreachable from any unprocessed graph step), then
  // drop inactive candidate edges only from source SCCs of the unprocessed
  // subgraph so upstream cycles finish widening downstream steps first
  const stalledSourceSccs: {
    rev: Set<Step<string>>;
    sim: SimulatedSccContexts;
  }[] = [];
  while (true) {
    drainReady();

    const liveUnprocessed = collectReachableUnprocessed(
      candidateSteps,
      graph,
      candCondTargets,
      candRefDepTargets,
      processed,
    );
    let prunedDead = false;
    for (const step of candidateSteps) {
      if (processed.has(step) || liveUnprocessed.has(step)) continue;
      processed.add(step);
      const remaining = activeUpstreams.get(step);
      if (remaining) {
        for (const dep of [...remaining]) {
          releaseUpstreamEdge(step, dep);
        }
      }
      prunedDead = true;
    }
    if (prunedDead) continue;

    if (liveUnprocessed.size === 0) break;

    const { forwardAdj, reverseAdj } = buildUnprocessedAdjacency(
      liveUnprocessed,
      graph,
      candCondTargets,
      candRefDepTargets,
    );
    const sccInfoByNode = new Map<
      Step<string>,
      {
        isSourceScc: boolean;
        rev: Set<Step<string>>;
        sim?: SimulatedSccContexts;
      }
    >();
    let droppedAny = false;
    for (const step of liveUnprocessed) {
      const prevCondTargets = candCondTargets.get(step);
      const prevRefDeps = candRefDepTargets.get(step);
      const hasCondTargets = prevCondTargets != null &&
        prevCondTargets.size > 0;
      const hasRefDeps = prevRefDeps != null && prevRefDeps.size > 0;
      if (!hasCondTargets && !hasRefDeps) continue;

      let info = sccInfoByNode.get(step);
      if (!info) {
        const fwd = reachableInAdjacency(step, forwardAdj);
        const rev = reachableInAdjacency(step, reverseAdj);
        let isSourceScc = true;
        for (const u of rev) {
          if (!fwd.has(u)) {
            isSourceScc = false;
            break;
          }
        }
        info = { isSourceScc, rev };
        if (isSourceScc) {
          // every node in a source SCC shares the exact same `rev` set
          for (const u of rev) sccInfoByNode.set(u, info);
        } else {
          sccInfoByNode.set(step, info);
        }
      }
      if (!info.isSourceScc) continue;

      const entry = graph.get(step);
      if (!info.sim) {
        let hasUnactivatedRefDep = false;
        for (const u of info.rev) {
          const uRefDeps = candRefDepTargets.get(u);
          if (!uRefDeps) continue;
          const uEntry = graph.get(u);
          for (const d of uRefDeps) {
            if (info.rev.has(d) && !uEntry?.deps.has(d)) {
              hasUnactivatedRefDep = true;
              break;
            }
          }
          if (hasUnactivatedRefDep) break;
        }
        info.sim = simulateSccContexts(
          info.rev,
          graph,
          propagatedToNode,
          candCondTargets,
          hasUnactivatedRefDep,
          forcedDropped,
        );
      }

      if (hasCondTargets) {
        const phase1Live = entry
          ? liveCondSources(
            step,
            info.sim.dependsOnEntries.get(step) ?? entry,
            forcedDropped,
          )
          : undefined;
        const phase2Live = info.sim.phase2LiveSources.get(step);
        if (phase1Live || phase2Live) {
          const pinned = activePins.get(step);
          for (const dep of [...prevCondTargets]) {
            const phase1Absorbed = info.sim.isPreservedExcluded?.(step, dep) ??
              false;
            const isLive = ((phase1Live?.has(dep) ?? false) &&
              !phase1Absorbed) ||
              (phase2Live?.has(dep) ?? false);
            if (!isLive && info.rev.has(dep) && !pinned?.has(dep)) {
              prevCondTargets.delete(dep);
              addPin(droppedEdges, { from: step, to: dep });
              if (!entry?.deps.has(dep) && !prevRefDeps?.has(dep)) {
                releaseUpstreamEdge(step, dep);
              }
              droppedAny = true;
            }
          }
        }
      }

      if (hasRefDeps) {
        const simActive = info.sim.activatedRefDeps.get(step);
        const pinned = activePins.get(step);
        for (const dep of [...prevRefDeps]) {
          if (!info.rev.has(dep) || pinned?.has(dep)) continue;
          if (entry?.deps.has(dep)) continue;
          if (simActive?.has(dep)) continue;
          prevRefDeps.delete(dep);
          addPin(droppedRefDeps, { from: step, to: dep });
          if (!prevCondTargets?.has(dep)) {
            releaseUpstreamEdge(step, dep);
          }
          droppedAny = true;
        }
      }
    }

    // if source SCCs stalled because of a pinned edge that is dead even under
    // full simulation over liveUnprocessed (without allowing `step` to
    // self-widen itself), unpin and drop it so drainReady can proceed
    if (!droppedAny && activePins.size > 0) {
      for (const step of liveUnprocessed) {
        const pinned = activePins.get(step);
        if (!pinned || pinned.size === 0) continue;
        const prevCondTargets = candCondTargets.get(step);
        const prevRefDeps = candRefDepTargets.get(step);
        const hasCondTargets = prevCondTargets != null &&
          prevCondTargets.size > 0;
        const hasRefDeps = prevRefDeps != null && prevRefDeps.size > 0;
        if (!hasCondTargets && !hasRefDeps) continue;
        const info = sccInfoByNode.get(step);
        if (!info?.isSourceScc) continue;

        const entry = graph.get(step);
        const live = entry
          ? liveCondSources(
            step,
            info.sim?.dependsOnEntries.get(step) ?? entry,
            forcedDropped,
          )
          : undefined;

        let stepAbsorbed: Map<Step<string>, Set<Step<string>>> | undefined;
        if (info.sim?.isPreservedExcluded) {
          for (const dep of pinned) {
            if (info.rev.has(dep) && info.sim.isPreservedExcluded(step, dep)) {
              stepAbsorbed ??= new Map();
              addPin(stepAbsorbed, { from: step, to: dep });
            }
          }
        }

        const fullSim = simulateFullScc(
          liveUnprocessed,
          graph,
          propagatedToNode,
          step,
          forcedDropped,
          stepAbsorbed,
        );
        const fullLive = fullSim.liveSources.get(step);
        const fullLiveRefDeps = fullSim.liveRefDeps.get(step);

        for (const dep of [...pinned]) {
          if (!info.rev.has(dep)) continue;
          const inCond = prevCondTargets?.has(dep) ?? false;
          const inRefDep = (prevRefDeps?.has(dep) ?? false) &&
            !entry?.deps.has(dep);
          if (!inCond && !inRefDep) continue;

          const phase1Absorbed = info.sim?.isPreservedExcluded?.(step, dep) ??
            false;
          const condAlive = inCond &&
            (((live?.has(dep) ?? false) && !phase1Absorbed) ||
              (fullLive?.has(dep) ?? false));
          const refDepAlive = inRefDep &&
            (fullLiveRefDeps?.has(dep) ?? false);
          if (condAlive || refDepAlive) continue;

          pinned.delete(dep);
          if (pinned.size === 0) activePins.delete(step);
          unpinned.push({ from: step, to: dep });
          if (inCond) {
            prevCondTargets!.delete(dep);
            addPin(droppedEdges, { from: step, to: dep });
          }
          if (inRefDep) {
            prevRefDeps!.delete(dep);
            addPin(droppedRefDeps, { from: step, to: dep });
          }
          if (!entry?.deps.has(dep)) {
            releaseUpstreamEdge(step, dep);
          }
          droppedAny = true;
        }
      }
    }
    if (!droppedAny) {
      const seenInfos = new Set<object>();
      for (const info of sccInfoByNode.values()) {
        if (info.isSourceScc && info.sim && !seenInfos.has(info)) {
          seenInfos.add(info);
          stalledSourceSccs.push({ rev: info.rev, sim: info.sim });
        }
      }
      break;
    }
  }

  // remaining unprocessed steps belong to (or sit downstream of) a real cycle;
  // add their live condition-source edges directly via a worklist without
  // widening cycle members so topoSort reports the cycle deterministically
  const cycleQueue: Step<string>[] = [];
  const cycleQueued = new Set<Step<string>>();
  for (const step of candidateSteps) {
    if (!processed.has(step) && graph.has(step)) {
      cycleQueue.push(step);
      cycleQueued.add(step);
    }
  }
  const stalledSteps = [...cycleQueue];
  const cycleForwarded = cycleQueue.length > 0
    ? forwardPendingDependsOn(cycleQueued, graph, propagatedToNode)
    : undefined;
  const enqueueCycleStep = (s: Step<string>) => {
    if (!processed.has(s) && !cycleQueued.has(s)) {
      cycleQueued.add(s);
      cycleQueue.push(s);
    }
  };
  // flush Phase-2-activated edges that kept stalled source SCCs alive
  for (const { rev, sim } of stalledSourceSccs) {
    for (const [owner, deps] of sim.activatedRefDeps) {
      if (!rev.has(owner)) continue;
      const candRefs = candRefDepTargets.get(owner);
      if (!candRefs) continue;
      for (const dep of deps) {
        if (!rev.has(dep) || !candRefs.has(dep)) continue;
        ensureEntry(graph, owner);
        ensureEntry(graph, dep);
        graph.get(owner)!.deps.add(dep);
        enqueueCycleStep(owner);
        enqueueCycleStep(dep);
      }
    }
    for (const [owner, simEntry] of sim.phase2Entries) {
      if (!rev.has(owner)) continue;
      liveCondStepSources(owner, simEntry, forcedDropped, droppedSteps);
    }
    for (const [owner, liveDeps] of sim.phase2LiveSources) {
      if (!rev.has(owner)) continue;
      const candConds = candCondTargets.get(owner);
      if (!candConds) continue;
      for (const dep of liveDeps) {
        if (!rev.has(dep) || !candConds.has(dep)) continue;
        ensureEntry(graph, owner);
        ensureEntry(graph, dep);
        graph.get(owner)!.deps.add(dep);
        enqueueCycleStep(owner);
        enqueueCycleStep(dep);
      }
    }
  }
  const visitedCycleRefs = new Map<StepRef<string>, Set<string>>();
  for (let i = 0; i < cycleQueue.length; i++) {
    const step = cycleQueue[i];
    const entry = graph.get(step)!;
    const evalEntry = cycleForwarded?.get(step) ?? entry;
    const effective = effectiveConditionOf(step, evalEntry);
    const liveSources = liveCondStepSources(
      step,
      evalEntry,
      forcedDropped,
      droppedSteps,
    );
    const depContext = liveSources.length > 0 && effective != null
      ? toCondition(propagatableCondition(effective)!)
      : undefined;
    for (const src of liveSources) {
      flushStepSourceForCycle(
        step,
        src,
        depContext,
        graph,
        visitedCycleRefs,
        forcedDropped,
        enqueueCycleStep,
        droppedSteps,
      );
    }
    const pinned = activePins.get(step);
    if (pinned) {
      for (const dep of pinned) {
        ensureEntry(graph, dep);
        entry.deps.add(dep);
        enqueueCycleStep(dep);
      }
    }
  }

  // steps widened along a condition-source edge that later became dead in this
  // pass carry stale widening, so any resurrection from them may be phantom
  const taintedSteps = new Set<Step<string>>();
  const taintQueue: Step<string>[] = [];
  for (const { from, to } of firedCondEdges) {
    const entry = graph.get(from);
    if (!entry || !liveCondSources(from, entry, forcedDropped).has(to)) {
      if (!taintedSteps.has(to)) {
        taintedSteps.add(to);
        taintQueue.push(to);
      }
    }
  }
  for (let i = 0; i < taintQueue.length; i++) {
    const nexts = widenedAdj.get(taintQueue[i]);
    if (!nexts) continue;
    for (const next of nexts) {
      if (!taintedSteps.has(next)) {
        taintedSteps.add(next);
        taintQueue.push(next);
      }
    }
  }

  return {
    resurrected,
    unpinned,
    stalledSteps,
    droppedEdges,
    droppedRefDeps,
    taintedSteps,
    activatedRefDepCauses,
    baseCandidateAdj,
  };
}

function potentialCondStepSources(
  step: Step<string>,
  entry?: GraphEntry,
  incomingEdgeSources?: ReadonlySet<StepSource>,
  forcedDropped?: ReadonlySet<Step<string>>,
): Set<StepSource> {
  const result = new Set<StepSource>();
  const addSource = (s: ExpressionSource) => {
    if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) return;
    result.add(s);
  };
  if (entry && !entry.hasUnconditionalContext) {
    // scan raw contexts rather than combineContexts(entry) because later OR
    // widening can resurrect a Step source that was initially absorbed
    for (const rawCtx of entry.contexts) {
      const ctx = toCondition(rawCtx);
      if (isAlwaysFalse(ctx) || isAlwaysTrue(ctx)) continue;
      for (const s of ctx.sources) addSource(s);
    }
    if (incomingEdgeSources && !entry.hasUnconditionalLeaf) {
      for (const s of incomingEdgeSources) addSource(s);
    }
  }
  if (step.config.if != null) {
    const cfg = toCondition(step.config.if);
    if (!isAlwaysFalse(cfg) && !isAlwaysTrue(cfg)) {
      for (const s of cfg.sources) addSource(s);
    }
  }
  return result;
}

function liveCondStepSources(
  step: Step<string>,
  entry: GraphEntry,
  forcedDropped?: ReadonlySet<Step<string>>,
  droppedSteps?: Set<Step<string>>,
): StepSource[] {
  const result: StepSource[] = [];
  const effective = effectiveConditionOf(step, entry);
  if (
    effective == null || isAlwaysFalse(effective) || isAlwaysTrue(effective)
  ) {
    return result;
  }
  for (const s of effective.sources) {
    if (!isStepSource(s)) continue;
    if (isDeadStepSource(s, forcedDropped)) {
      if (droppedSteps) markStepLikeDropped(s, droppedSteps);
      continue;
    }
    result.push(s);
  }
  return result;
}

function liveCondSources(
  step: Step<string>,
  entry: GraphEntry,
  forcedDropped?: ReadonlySet<Step<string>>,
): Set<Step<string>> {
  const result = new Set<Step<string>>();
  for (const s of liveCondStepSources(step, entry, forcedDropped)) {
    result.add(stepOfSource(s));
  }
  return result;
}

function markStepLikeDropped(
  raw: StepLike,
  droppedSteps: Set<Step<string>>,
): void {
  const queue: StepLike[] = [raw];
  for (let i = 0; i < queue.length; i++) {
    const item = normalizeStepLike(queue[i]);
    if (item instanceof StepRef) {
      if (item.step.children.length > 0) {
        for (const child of item.step.children) queue.push(child);
      } else {
        droppedSteps.add(item.step);
      }
      for (const dep of item.dependencies) queue.push(dep);
    } else if (item.children.length > 0) {
      for (const child of item.children) queue.push(child);
    } else {
      droppedSteps.add(item);
    }
  }
}

function flushStepSourceForCycle(
  owner: Step<string>,
  src: StepSource,
  ownerDepContext: ConditionLike | undefined,
  graph: Map<Step<string>, GraphEntry>,
  visitedRefs: Map<StepRef<string>, Set<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
  onStep?: (step: Step<string>) => void,
  droppedSteps?: Set<Step<string>>,
): void {
  const activeRefs = new Set<StepRef<string>>();
  const markVisited = (
    ref: StepRef<string>,
    ctx: ConditionLike | undefined,
  ): boolean => {
    if (activeRefs.has(ref)) return false;
    const key = ctx != null ? toCondition(ctx).toExpression() : "";
    let seen = visitedRefs.get(ref);
    if (!seen) {
      seen = new Set<string>();
      visitedRefs.set(ref, seen);
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };

  const flushCondSources = (
    step: Step<string>,
    addedCtx: ConditionLike | undefined,
  ) => {
    const existing = graph.get(step);
    const evalEntry: GraphEntry = existing
      ? {
        deps: existing.deps,
        depEdgeConditions: existing.depEdgeConditions,
        afterDeps: existing.afterDeps,
        contexts: addedCtx != null &&
            !existing.hasUnconditionalContext &&
            !existing.hasUnconditionalLeaf
          ? [...existing.contexts, addedCtx]
          : existing.contexts,
        leafContexts: existing.leafContexts,
        hasUnconditionalLeaf: existing.hasUnconditionalLeaf,
        hasUnconditionalContext: existing.hasUnconditionalContext,
      }
      : {
        deps: new Set(),
        depEdgeConditions: new Map(),
        afterDeps: new Set(),
        contexts: addedCtx != null ? [addedCtx] : [],
      };
    const effective = effectiveConditionOf(step, evalEntry);
    if (
      effective == null || isAlwaysFalse(effective) || isAlwaysTrue(effective)
    ) {
      return;
    }
    let childDepCtx: Condition | undefined;
    for (const condSrc of effective.sources) {
      if (!isStepSource(condSrc)) continue;
      if (isDeadStepSource(condSrc, forcedDropped)) {
        if (droppedSteps) markStepLikeDropped(condSrc, droppedSteps);
        continue;
      }
      childDepCtx ??= toCondition(propagatableCondition(effective)!);
      flushSource(step, condSrc, childDepCtx);
    }
  };

  const walkDep = (
    rawItem: StepLike,
    parent: Step<string>,
    relCtx?: ConditionLike,
  ): Step<string>[] => {
    const item = normalizeStepLike(rawItem);
    if (item instanceof StepRef) {
      const nextCtx = combineAndConditions(relCtx, item.condition);
      if (isDeadCondition(nextCtx)) {
        if (droppedSteps) markStepLikeDropped(item, droppedSteps);
        return [];
      }
      if (item.step.children.length > 0) {
        const contributed: Step<string>[] = [];
        for (const child of item.step.children) {
          contributed.push(...walkDep(child, parent, nextCtx));
        }
        const subCtx = propagatableRunCondition(
          item.step,
          forcedDropped,
          propagatableCondition(nextCtx),
        );
        for (const dep of item.dependencies) {
          for (const s of contributed) walkDep(dep, s, subCtx);
        }
        return contributed;
      }
      if (isDeadStepRef(item, forcedDropped)) {
        if (droppedSteps) markStepLikeDropped(item, droppedSteps);
        return [];
      }
      const target = item.step;
      ensureEntry(graph, target);
      graph.get(parent)!.deps.add(target);
      onStep?.(target);
      if (markVisited(item, nextCtx)) {
        activeRefs.add(item);
        try {
          flushCondSources(target, nextCtx);
          const subCtx = combineAndConditions(
            propagatableCondition(nextCtx),
            propagatableConfigIf(target),
          );
          for (const dep of item.dependencies) walkDep(dep, target, subCtx);
        } finally {
          activeRefs.delete(item);
        }
      }
      return [target];
    }
    if (item.children.length > 0) {
      const contributed: Step<string>[] = [];
      for (const child of item.children) {
        contributed.push(...walkDep(child, parent, relCtx));
      }
      return contributed;
    }
    if (forcedDropped?.has(item) || isDeadCondition(item.config.if)) {
      if (droppedSteps) markStepLikeDropped(item, droppedSteps);
      return [];
    }
    ensureEntry(graph, item);
    graph.get(parent)!.deps.add(item);
    onStep?.(item);
    if (relCtx != null) flushCondSources(item, relCtx);
    return [item];
  };

  const flushSource = (
    curOwner: Step<string>,
    curSrc: StepSource,
    curDepContext: ConditionLike | undefined,
  ): void => {
    const srcStep = stepOfSource(curSrc);
    ensureEntry(graph, srcStep);
    graph.get(curOwner)!.deps.add(srcStep);
    onStep?.(srcStep);
    if (curSrc instanceof StepRef) {
      const refCtx = combineAndConditions(curDepContext, curSrc.condition);
      if (isDeadCondition(refCtx)) {
        if (droppedSteps) markStepLikeDropped(curSrc, droppedSteps);
      } else if (markVisited(curSrc, refCtx)) {
        activeRefs.add(curSrc);
        try {
          flushCondSources(srcStep, refCtx);
          const refDepCtx = combineAndConditions(
            propagatableCondition(refCtx),
            propagatableConfigIf(srcStep),
          );
          for (const dep of curSrc.dependencies) {
            walkDep(dep, srcStep, refDepCtx);
          }
        } finally {
          activeRefs.delete(curSrc);
        }
      }
    }
  };

  flushSource(owner, src, ownerDepContext);
}

function splitPropagatedOrBranches(cond: Condition): Condition[] {
  const branches = cond[internal.flattenOr]();
  if (
    branches.length > 1 &&
    !hasWrapperOnlySources(cond, "||") &&
    (!branches.some(containsStatusCheck) || branches.every(containsStatusCheck))
  ) {
    return branches;
  }
  return [cond];
}

function canonicalAndKey(cond: Condition): string {
  const terms = [...new Set(cond[internal.getAndTerms]())];
  terms.sort();
  return terms.join("\0");
}

/**
 * Splits a condition into disjunctive branches while distributing outer
 * AND-factors across status-bearing disjuncts and keeping wrapper-only sources
 * and non-status conjunctions intact.
 */
function splitDistributedStatusBranches(cond: Condition): Condition[] {
  const result: Condition[] = [];
  for (const branch of splitPropagatedOrBranches(cond)) {
    for (const dist of distributeStatusDisjuncts(branch, 256, true)) {
      const d = deduplicateAndTerms(dist);
      if (!isAlwaysFalse(d)) result.push(d);
    }
  }
  return result;
}

/**
 * Extracts non-status disjunctive branches for a globally unconditional step,
 * preserving non-status slices inside factored conjunctions such as
 * `x && (a || (b && failure()))` while dropping all status-check disjuncts.
 */
function stripUncondStatusBranches(cond: Condition): Condition[] {
  const result: Condition[] = [];
  for (const branch of splitPropagatedOrBranches(cond)) {
    const stripped = extractNonStatusFromBranch(branch);
    if (stripped != null && !isAlwaysFalse(stripped)) {
      result.push(stripped);
    }
  }
  return result.length > 1 ? deduplicateConditions(result) : result;
}

function extractNonStatusFromBranch(cond: Condition): Condition | undefined {
  if (isAlwaysFalse(cond) || isContradictoryCondition(cond)) return undefined;
  if (!containsStatusCheck(cond)) return cond;
  if (!hasWrapperOnlySources(cond, "||")) {
    const orTerms = cond[internal.flattenOr]();
    if (orTerms.length > 1) {
      const kept: Condition[] = [];
      for (const t of orTerms) {
        const sub = extractNonStatusFromBranch(t);
        if (sub != null && !isAlwaysFalse(sub)) kept.push(sub);
      }
      if (kept.length === 0) return undefined;
      return orConditions(deduplicateConditions(kept));
    }
  }
  if (!hasWrapperOnlySources(cond, "&&")) {
    const andTerms = cond[internal.flattenAnd]();
    if (andTerms.length > 1) {
      const kept: Condition[] = [];
      for (const t of andTerms) {
        const sub = extractNonStatusFromBranch(t);
        if (sub == null || isAlwaysFalse(sub)) return undefined;
        kept.push(sub);
      }
      let result = kept[0];
      for (let i = 1; i < kept.length; i++) {
        result = result.and(kept[i]);
      }
      result = deduplicateAndTerms(result);
      if (isAlwaysFalse(result) || isContradictoryCondition(result)) {
        return undefined;
      }
      return result;
    }
  }
  return undefined;
}

/**
 * Reports whether `cond` contains at least one live (non-dead,
 * non-contradictory, non-skipped) status-bearing disjunct without
 * exponentially distributing factored conjunctions.
 */
function hasLiveStatusBranch(
  cond: Condition,
  isSkipped: (b: Condition) => boolean,
): boolean {
  const pruned = pruneSkippedBranches(cond, isSkipped, [], { remaining: 64 });
  return pruned != null && containsStatusCheck(pruned);
}

function pruneSkippedBranches(
  cond: Condition,
  isSkipped: (b: Condition) => boolean,
  ambient: readonly Condition[],
  crossOrBudget: { remaining: number },
): Condition | undefined {
  if (isDeadCondition(cond) || isContradictoryCondition(cond)) {
    return undefined;
  }
  if (!hasWrapperOnlySources(cond, "||")) {
    const orTerms = cond[internal.flattenOr]();
    if (orTerms.length > 1) {
      const kept: Condition[] = [];
      for (const t of orTerms) {
        const sub = pruneSkippedBranches(t, isSkipped, ambient, crossOrBudget);
        if (sub != null && !isDeadCondition(sub)) kept.push(sub);
      }
      if (kept.length === 0) return undefined;
      return orConditions(deduplicateConditions(kept));
    }
  }
  if (!hasWrapperOnlySources(cond, "&&")) {
    const andTerms = cond[internal.flattenAnd]();
    if (andTerms.length > 1) {
      const isCompositeOr = (c: Condition): boolean =>
        !hasWrapperOnlySources(c, "||") && c[internal.flattenOr]().length > 1;
      const keptSimple: Condition[] = [];
      const pendingOr: Condition[] = [];
      const nextAmbient: Condition[] = [...ambient];
      const pushAmbient = (c: Condition) => {
        for (const ch of c[internal.flattenAnd]()) nextAmbient.push(ch);
      };
      // flatten collapsed OR-to-AND results so newly exposed inner composite
      // ORs re-enter the OR worklist instead of hiding inside `keptSimple`
      const partitionCollapsed = (
        sub: Condition,
        targetOr: Condition[],
      ): void => {
        if (!hasWrapperOnlySources(sub, "&&")) {
          const flat = sub[internal.flattenAnd]();
          if (flat.length > 1) {
            for (const ch of flat) {
              if (isCompositeOr(ch)) {
                targetOr.push(ch);
              } else {
                keptSimple.push(ch);
                pushAmbient(ch);
              }
            }
            return;
          }
        }
        keptSimple.push(sub);
        pushAmbient(sub);
      };

      for (const t of andTerms) {
        if (isCompositeOr(t)) {
          pendingOr.push(t);
        } else {
          const sub = pruneSkippedBranches(
            t,
            isSkipped,
            nextAmbient,
            crossOrBudget,
          );
          if (sub == null || isDeadCondition(sub)) return undefined;
          partitionCollapsed(sub, pendingOr);
        }
      }
      if (
        nextAmbient.length > 1 &&
        hasContradictoryAndTerms(nextAmbient, { steps: 32 })
      ) {
        return undefined;
      }

      let activeOr = pendingOr;
      while (activeOr.length > 0) {
        const nextOr: Condition[] = [];
        let collapsedAny = false;
        for (const t of activeOr) {
          const sub = pruneSkippedBranches(
            t,
            isSkipped,
            nextAmbient,
            crossOrBudget,
          );
          if (sub == null || isDeadCondition(sub)) return undefined;
          if (!isCompositeOr(sub)) {
            partitionCollapsed(sub, nextOr);
            collapsedAny = true;
          } else {
            nextOr.push(sub);
          }
        }
        if (
          collapsedAny &&
          nextAmbient.length > 1 &&
          hasContradictoryAndTerms(nextAmbient, { steps: 32 })
        ) {
          return undefined;
        }
        activeOr = nextOr;
        if (!collapsedAny) break;
      }

      if (activeOr.length > 1 && crossOrBudget.remaining > 0) {
        // prune disjuncts that contradict sibling OR-factors (e.g. `(a || b)`
        // ruling out `(!a && !b && failure())` inside a sibling disjunction)
        let changed = true;
        let ambientGrew = false;
        while (changed && activeOr.length > 0) {
          if (activeOr.length === 1 && !ambientGrew) break;
          if (activeOr.length > 1 && crossOrBudget.remaining <= 0) break;
          changed = false;
          ambientGrew = false;
          const prevAmbientLen = nextAmbient.length;
          const nextOr: Condition[] = [];
          for (let i = 0; i < activeOr.length; i++) {
            const hasSiblings = nextOr.length > 0 || i + 1 < activeOr.length;
            if (hasSiblings && crossOrBudget.remaining <= 0) {
              nextOr.push(...activeOr.slice(i));
              break;
            }
            if (hasSiblings) crossOrBudget.remaining--;
            const crossAmbient = hasSiblings
              ? [...nextAmbient, ...nextOr, ...activeOr.slice(i + 1)]
              : nextAmbient;
            const sub = pruneSkippedBranches(
              activeOr[i],
              isSkipped,
              crossAmbient,
              crossOrBudget,
            );
            if (sub == null || isDeadCondition(sub)) return undefined;
            if (!isCompositeOr(sub)) {
              partitionCollapsed(sub, nextOr);
              changed = true;
            } else {
              if (sub.toExpression() !== activeOr[i].toExpression()) {
                changed = true;
              }
              nextOr.push(sub);
            }
          }
          ambientGrew = nextAmbient.length > prevAmbientLen;
          if (
            ambientGrew &&
            nextAmbient.length > 1 &&
            hasContradictoryAndTerms(nextAmbient, { steps: 32 })
          ) {
            return undefined;
          }
          activeOr = nextOr;
        }
      }

      const allKept = [...keptSimple, ...activeOr];
      if (allKept.length === 0) return undefined;
      let result = allKept[0];
      for (let i = 1; i < allKept.length; i++) {
        result = result.and(allKept[i]);
      }
      result = deduplicateAndTerms(result);
      if (isDeadCondition(result) || isContradictoryCondition(result)) {
        return undefined;
      }
      if (
        ambient.length > 0 &&
        hasContradictoryAndTerms(
          [...ambient, ...result[internal.flattenAnd]()],
          { steps: 32 },
        )
      ) {
        return undefined;
      }
      return result;
    }
  }
  if (isSkipped(cond)) return undefined;
  if (
    ambient.length > 0 &&
    hasContradictoryAndTerms(
      [...ambient, ...cond[internal.flattenAnd]()],
      { steps: 32 },
    )
  ) {
    return undefined;
  }
  return cond;
}

/**
 * Simplifies disjunctive conditions without wrapping non-reducing common
 * AND-factors, running `extractCommonFactors` only when factoring reduces the
 * remainders, and distributing status-bearing disjuncts for per-branch
 * matching.
 */
function simplifyUnfactoredBranches(
  input: readonly Condition[],
): Condition[] {
  const budget = { remaining: 32 };
  const terms = simplifyOrBranches(input, undefined, budget);
  if (terms.length === 0) return [];
  const reduced = terms.length > 1
    ? extractCommonFactors(terms, budget, true)
    : undefined;
  const raw = reduced != null ? [reduced] : terms;
  const result: Condition[] = [];
  for (const c of raw) {
    for (const b of splitDistributedStatusBranches(c)) {
      result.push(b);
    }
  }
  return result;
}

function collectReachableUnprocessed(
  candidateSteps: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  candCondTargets: Map<Step<string>, Set<Step<string>>>,
  candRefDepTargets: Map<Step<string>, Set<Step<string>>>,
  processed: ReadonlySet<Step<string>>,
): Set<Step<string>> {
  const reachable = new Set<Step<string>>();
  const queue: Step<string>[] = [];
  for (const step of candidateSteps) {
    if (!processed.has(step) && graph.has(step)) {
      reachable.add(step);
      queue.push(step);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    const entry = graph.get(cur);
    if (entry) {
      for (const dep of entry.deps) {
        if (!processed.has(dep) && !reachable.has(dep)) {
          reachable.add(dep);
          queue.push(dep);
        }
      }
    }
    const condTargets = candCondTargets.get(cur);
    if (condTargets) {
      for (const dep of condTargets) {
        if (!processed.has(dep) && !reachable.has(dep)) {
          reachable.add(dep);
          queue.push(dep);
        }
      }
    }
    const refDepTargets = candRefDepTargets.get(cur);
    if (refDepTargets) {
      for (const dep of refDepTargets) {
        if (!processed.has(dep) && !reachable.has(dep)) {
          reachable.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  return reachable;
}

function buildUnprocessedAdjacency(
  nodes: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  candCondTargets: Map<Step<string>, Set<Step<string>>>,
  candRefDepTargets: Map<Step<string>, Set<Step<string>>>,
): {
  forwardAdj: Map<Step<string>, Set<Step<string>>>;
  reverseAdj: Map<Step<string>, Set<Step<string>>>;
} {
  const forwardAdj = new Map<Step<string>, Set<Step<string>>>();
  const reverseAdj = new Map<Step<string>, Set<Step<string>>>();
  for (const node of nodes) {
    forwardAdj.set(node, new Set());
    reverseAdj.set(node, new Set());
  }
  const addEdge = (from: Step<string>, to: Step<string>) => {
    if (!nodes.has(to)) return;
    forwardAdj.get(from)!.add(to);
    reverseAdj.get(to)!.add(from);
  };
  for (const node of nodes) {
    const entry = graph.get(node);
    if (entry) {
      for (const dep of entry.deps) addEdge(node, dep);
    }
    const condTargets = candCondTargets.get(node);
    if (condTargets) {
      for (const dep of condTargets) addEdge(node, dep);
    }
    const refDepTargets = candRefDepTargets.get(node);
    if (refDepTargets) {
      for (const dep of refDepTargets) addEdge(node, dep);
    }
  }
  return { forwardAdj, reverseAdj };
}

function reachableInAdjacency(
  start: Step<string>,
  adj: Map<Step<string>, Set<Step<string>>>,
): Set<Step<string>> {
  const visited = new Set<Step<string>>([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const neighbors = adj.get(queue[i]);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

interface SimulatedSccContexts {
  /**
   * Cloned in-graph SCC entries after forwarding only external pending
   * `propagatedToNode` contexts down in-SCC `dependsOn` edges (never widening
   * in-graph members via in-SCC condition-source edges).
   */
  dependsOnEntries: Map<Step<string>, GraphEntry>;
  /**
   * Simulated entries for all SCC members (in-graph and un-entered) after
   * Phase 2 context propagation.
   */
  phase2Entries: Map<Step<string>, GraphEntry>;
  /**
   * Live condition-source steps for SCC members simulated in Phase 2,
   * preserving `StepRef.if` step-output contexts against in-cycle Phase 2
   * OR-absorption.
   */
  phase2LiveSources: Map<Step<string>, Set<Step<string>>>;
  /**
   * `dependsOn` edges activated from live `StepRef` condition sources during
   * Phase 2 simulation.
   */
  activatedRefDeps: Map<Step<string>, Set<Step<string>>>;
  /**
   * Reports whether a preserved condition-source edge (from a Phase-1
   * conditional `dependsOn` edge or Phase-2 `StepRef.if` guard) was proven
   * acyclically absorbed during Phase 2 refinement.
   */
  isPreservedExcluded?: (step: Step<string>, target: Step<string>) => boolean;
}

/**
 * Simulates context propagation across a source SCC without mutating `graph`.
 *
 * Phase 1 forwards only external pending `propagatedToNode` contexts
 * transitively down in-SCC `dependsOn` edges (`dependsOnEntries`), allowing
 * in-graph SCC members to detect back-edges absorbed by an already-processed
 * upstream consumer without self-widening in-graph condition-source cycles.
 *
 * Phase 2 (when un-entered steps, unactivated `StepRef` dependencies, or
 * Phase-1-inactive in-SCC candidate condition edges exist) propagates live
 * condition-source edges and resulting `dependsOn` forwarding across all SCC
 * members with stale-free dead-edge refinement to compute `phase2Entries`,
 * `phase2LiveSources`, and `activatedRefDeps`.
 */
function simulateSccContexts(
  scc: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  candCondTargets: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  hasUnactivatedRefDep = false,
  forcedDropped?: ReadonlySet<Step<string>>,
): SimulatedSccContexts {
  const hasInactiveInSccCond = (
    entries: ReadonlyMap<Step<string>, GraphEntry>,
  ): boolean => {
    for (const step of scc) {
      const entry = entries.get(step);
      if (!entry) continue;
      const targets = candCondTargets.get(step);
      if (!targets || targets.size === 0) continue;
      const live = liveCondSources(step, entry, forcedDropped);
      for (const dep of targets) {
        if (scc.has(dep) && !live.has(dep)) return true;
      }
    }
    return false;
  };

  const hasPhase1StepDepEdge = (
    entries: ReadonlyMap<Step<string>, GraphEntry>,
  ): boolean => {
    const hasInSccSource = (cond: Condition): boolean => {
      for (const s of cond.sources) {
        if (
          isStepSource(s) &&
          !isDeadStepSource(s, forcedDropped) &&
          scc.has(stepOfSource(s))
        ) {
          return true;
        }
      }
      return false;
    };
    for (const step of scc) {
      const entry = entries.get(step);
      if (!entry) continue;
      if (!entry.hasUnconditionalContext && !entry.hasUnconditionalLeaf) {
        const p1Deps = graph.get(step)?.phase1StepDepContexts;
        if (p1Deps) {
          for (const p of p1Deps) {
            if (hasInSccSource(p.cond)) return true;
          }
        }
      }
      for (const dep of entry.deps) {
        if (!scc.has(dep) || dep === step) continue;
        const depEntry = entries.get(dep);
        if (
          !depEntry ||
          depEntry.hasUnconditionalContext ||
          depEntry.hasUnconditionalLeaf
        ) {
          continue;
        }
        const depEdge = entry.depEdgeConditions.get(dep);
        if (!depEdge) continue;
        if (depEdge.live != null) {
          for (const ec of depEdge.live) {
            if (ec != null && hasInSccSource(toCondition(ec))) return true;
          }
        }
        if (depEdge.shadowed) {
          for (const ec of depEdge.shadowed.values()) {
            if (hasInSccSource(ec)) return true;
          }
        }
      }
    }
    return false;
  };

  let hasUnentered = false;
  let hasPendingProp = false;
  for (const step of scc) {
    if (!graph.has(step)) {
      hasUnentered = true;
    } else if ((propagatedToNode.get(step)?.length ?? 0) > 0) {
      hasPendingProp = true;
    }
  }
  if (
    !hasUnentered &&
    !hasPendingProp &&
    !hasUnactivatedRefDep &&
    !hasInactiveInSccCond(graph) &&
    !hasPhase1StepDepEdge(graph)
  ) {
    return {
      dependsOnEntries: new Map(),
      phase2Entries: new Map(),
      phase2LiveSources: new Map(),
      activatedRefDeps: new Map(),
    };
  }

  const sim = createDependsOnSim(
    scc,
    graph,
    propagatedToNode,
    undefined,
    forcedDropped,
  );
  sim.drainDependsOn();

  if (
    !hasUnentered &&
    !hasUnactivatedRefDep &&
    !hasInactiveInSccCond(sim.simEntries) &&
    !hasPhase1StepDepEdge(sim.simEntries)
  ) {
    return {
      dependsOnEntries: sim.simEntries,
      phase2Entries: new Map(),
      phase2LiveSources: new Map(),
      activatedRefDeps: new Map(),
    };
  }

  // snapshot Phase 1 entries before Phase 2 simulates in-SCC condition-source edges
  const dependsOnEntries = new Map<Step<string>, GraphEntry>();
  for (const [step, entry] of sim.simEntries) {
    dependsOnEntries.set(step, {
      deps: new Set(entry.deps),
      depEdgeConditions: cloneDepEdgeConditions(entry.depEdgeConditions),
      afterDeps: entry.afterDeps,
      contexts: [...entry.contexts],
      leafContexts: entry.leafContexts ? [...entry.leafContexts] : undefined,
      hasUnconditionalLeaf: entry.hasUnconditionalLeaf,
      hasUnconditionalContext: entry.hasUnconditionalContext,
    });
  }

  // propagate live condition-source edges (and resulting dependsOn forwarding)
  // across SCC members, excluding any edge proven acyclically dead without
  // self-widening so stale Round-0 activations do not persist
  const phase2Sim = runRefinedPhase2Sim(
    scc,
    graph,
    propagatedToNode,
    forcedDropped,
    undefined,
    sim,
  );

  const phase2LiveSources = new Map<Step<string>, Set<Step<string>>>();
  for (const step of phase2Sim.simEntries.keys()) {
    phase2LiveSources.set(step, phase2Sim.liveSourcesOf(step));
  }
  return {
    dependsOnEntries,
    phase2Entries: phase2Sim.simEntries,
    phase2LiveSources,
    activatedRefDeps: phase2Sim.activatedRefDeps,
    isPreservedExcluded: phase2Sim.isPreservedExcluded,
  };
}

/**
 * Runs full context simulation (both `dependsOn` forwarding and live
 * condition-source propagation) across `scope` without mutating `graph`.
 * When `excludedStep` is provided, outgoing propagation (both `dependsOn`
 * forwarding and condition-source edges) from `excludedStep` is suppressed so
 * it cannot self-widen itself around a cycle.
 */
function simulateFullScc(
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  excludedStep?: Step<string>,
  forcedDropped?: ReadonlySet<Step<string>>,
  initialExcludedPreserved?: ReadonlyMap<
    Step<string>,
    ReadonlySet<Step<string>>
  >,
): {
  simEntries: Map<Step<string>, GraphEntry>;
  liveSources: Map<Step<string>, Set<Step<string>>>;
  liveRefDeps: Map<Step<string>, Set<Step<string>>>;
} {
  const excludedSteps = excludedStep ? new Set([excludedStep]) : undefined;
  const sim = runRefinedPhase2Sim(
    scope,
    graph,
    propagatedToNode,
    forcedDropped,
    excludedSteps,
    undefined,
    initialExcludedPreserved,
  );
  const liveSources = new Map<Step<string>, Set<Step<string>>>();
  for (const step of sim.simEntries.keys()) {
    liveSources.set(step, sim.liveSourcesOf(step));
  }
  return {
    simEntries: sim.simEntries,
    liveSources,
    liveRefDeps: collectLiveSimRefDeps(sim, scope, forcedDropped),
  };
}

function runRefinedPhase2Sim(
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedSteps?: ReadonlySet<Step<string>>,
  initialSim?: DependsOnSim,
  initialExcludedPreserved?: ReadonlyMap<
    Step<string>,
    ReadonlySet<Step<string>>
  >,
): DependsOnSim {
  let sim = initialSim;
  const excludedCondEdges = initialExcludedPreserved
    ? clonePinMap(initialExcludedPreserved)
    : new Map<Step<string>, Set<Step<string>>>();
  const excludedPreservedEdges = initialExcludedPreserved
    ? clonePinMap(initialExcludedPreserved)
    : new Map<Step<string>, Set<Step<string>>>();
  while (true) {
    if (!sim) {
      sim = createDependsOnSim(
        scope,
        graph,
        propagatedToNode,
        excludedSteps,
        forcedDropped,
      );
      sim.drainDependsOn();
    }
    const curSim = sim;
    sim = undefined;
    const baseExcludedPreserved = excludedPreservedEdges.size > 0
      ? excludedPreservedEdges
      : undefined;
    curSim.setPreventCycleContextAbsorption(true, baseExcludedPreserved);
    const baseExcluded = excludedCondEdges.size > 0
      ? excludedCondEdges
      : undefined;
    const firedCondEdges = runFullSccRounds(
      scope,
      curSim,
      excludedSteps,
      forcedDropped,
      baseExcluded,
    );
    const newlyExcluded = findStaleDeadCondEdges(
      curSim,
      firedCondEdges,
      scope,
      graph,
      propagatedToNode,
      forcedDropped,
      excludedCondEdges,
      baseExcludedPreserved,
      excludedSteps,
    );
    if (newlyExcluded.length > 0) {
      for (const edge of newlyExcluded) addPin(excludedCondEdges, edge);
      continue;
    }

    const newlyExcludedPreserved = findAcyclicallyAbsorbedPreservedEdges(
      curSim,
      firedCondEdges,
      scope,
      graph,
      propagatedToNode,
      forcedDropped,
      baseExcluded,
      baseExcludedPreserved,
      excludedSteps,
    );
    if (newlyExcludedPreserved.length === 0) return curSim;
    for (const edge of newlyExcludedPreserved) {
      addPin(excludedPreservedEdges, edge);
      addPin(excludedCondEdges, edge);
    }
  }
}

function findStaleDeadCondEdges(
  sim: DependsOnSim,
  firedCondEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  forcedDropped: ReadonlySet<Step<string>> | undefined,
  excludedCondEdges: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  excludedPreservedEdges:
    | ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>
    | undefined,
  extraExcludedSteps?: ReadonlySet<Step<string>>,
): StepEdge[] {
  const baseExcluded = excludedCondEdges.size > 0
    ? excludedCondEdges
    : undefined;
  const newlyExcluded: StepEdge[] = [];
  for (const [from, byTo] of firedCondEdges) {
    const finalLive = sim.liveSourcesOf(from);
    for (const [to, fired] of byTo) {
      if (finalLive.has(to) || excludedCondEdges.get(from)?.has(to)) {
        continue;
      }
      const excludedFrom = new Set<Step<string>>(extraExcludedSteps);
      excludedFrom.add(from);
      const initialNoFromSim = createDependsOnSim(
        scope,
        graph,
        propagatedToNode,
        excludedFrom,
        forcedDropped,
      );
      initialNoFromSim.drainDependsOn();
      initialNoFromSim.setPreventCycleContextAbsorption(
        true,
        excludedPreservedEdges,
      );
      const initialNoFromFired = runFullSccRounds(
        scope,
        initialNoFromSim,
        excludedFrom,
        forcedDropped,
        baseExcluded,
      );
      if (
        initialNoFromSim.liveSourcesOf(from).has(to) ||
        canReachInSim(
          initialNoFromSim,
          initialNoFromFired,
          to,
          from,
          scope,
          fired,
          forcedDropped,
          extraExcludedSteps,
        )
      ) {
        continue;
      }

      // refine noFromSim locally until no fired edge inside it dies, so
      // stale Round-0 widening inside noFromSim cannot falsely prove
      // from -> to dead on paradoxical cycles
      let curSim = initialNoFromSim;
      let curFired = initialNoFromFired;
      let localExcluded: Map<Step<string>, Set<Step<string>>> | undefined;
      let provenStaleFree = false;
      while (true) {
        const deadInner: StepEdge[] = [];
        for (const [u, uByTo] of curFired) {
          const uLive = curSim.liveSourcesOf(u);
          for (const v of uByTo.keys()) {
            if (!uLive.has(v) && !localExcluded?.get(u)?.has(v)) {
              deadInner.push({ from: u, to: v });
            }
          }
        }
        if (deadInner.length === 0) {
          provenStaleFree = curSim === initialNoFromSim ||
            !canReachInSim(
              curSim,
              curFired,
              to,
              from,
              scope,
              fired,
              forcedDropped,
              extraExcludedSteps,
            );
          break;
        }
        localExcluded ??= clonePinMap(excludedCondEdges);
        for (
          const edge of filterUntaintedDeadEdges(deadInner, curSim, curFired)
        ) {
          addPin(localExcluded, edge);
        }
        curSim = createDependsOnSim(
          scope,
          graph,
          propagatedToNode,
          excludedFrom,
          forcedDropped,
        );
        curSim.drainDependsOn();
        curSim.setPreventCycleContextAbsorption(true, excludedPreservedEdges);
        curFired = runFullSccRounds(
          scope,
          curSim,
          excludedFrom,
          forcedDropped,
          localExcluded,
        );
        if (curSim.liveSourcesOf(from).has(to)) {
          break;
        }
      }
      if (provenStaleFree) {
        newlyExcluded.push({ from, to });
      }
    }
  }
  return newlyExcluded;
}

function findAcyclicallyAbsorbedPreservedEdges(
  sim: DependsOnSim,
  firedCondEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedCondEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  excludedPreservedEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  extraExcludedSteps?: ReadonlySet<Step<string>>,
): StepEdge[] {
  const result: StepEdge[] = [];
  let adj:
    | {
      fwdAdj: Map<Step<string>, Set<Step<string>>>;
      revAdj: Map<Step<string>, Set<Step<string>>>;
    }
    | undefined;
  for (const [from, entry] of sim.simEntries) {
    if (entry.hasUnconditionalContext || extraExcludedSteps?.has(from)) {
      continue;
    }
    const preserved = sim.preservedEntriesOf(from);
    if (!preserved || preserved.size === 0) continue;
    const rawLive = liveCondSources(from, entry, forcedDropped);
    const fullLive = sim.liveSourcesOf(from);
    const alreadyExcluded = excludedPreservedEdges?.get(from);
    let blockedTargets: Set<Step<string>> | undefined;
    let noFromExcluded: Set<Step<string>> | undefined;
    let noFromSim: DependsOnSim | undefined;
    let noFromRawResult:
      | {
        sim: DependsOnSim;
        firedCondEdges: Map<Step<string>, Map<Step<string>, FiredSimTarget>>;
      }
      | undefined;
    let absorbedEdgesByFrom: StepEdge[] | undefined;
    for (const to of fullLive) {
      if (rawLive.has(to) || alreadyExcluded?.has(to)) continue;
      adj ??= buildSimAdjacency(sim, firedCondEdges, scope);
      if (!blockedTargets) {
        // block from together with all of its live/fired targets and in-scope
        // dependsOn deps so simultaneous cycles sharing from (e.g. D <-> B and
        // D <-> C) cannot mutually prove each other absorbed
        blockedTargets = new Set<Step<string>>([from]);
        for (const dep of fullLive) {
          if (scope.has(dep)) blockedTargets.add(dep);
        }
        for (const dep of entry.deps) {
          if (scope.has(dep)) blockedTargets.add(dep);
        }
        const fromFired = firedCondEdges.get(from);
        if (fromFired) {
          for (const dep of fromFired.keys()) {
            if (scope.has(dep) && !excludedCondEdges?.get(from)?.has(dep)) {
              blockedTargets.add(dep);
            }
          }
        }
      }
      if (
        !noFromSim || !noFromRawResult || !noFromExcluded ||
        !absorbedEdgesByFrom
      ) {
        noFromExcluded = new Set<Step<string>>([from]);
        if (extraExcludedSteps) {
          for (const s of extraExcludedSteps) noFromExcluded.add(s);
        }
        noFromSim = runDeadEdgeCleanSim(
          scope,
          graph,
          propagatedToNode,
          noFromExcluded,
          forcedDropped,
          excludedCondEdges,
          true,
        ).sim;
        noFromRawResult = runDeadEdgeCleanSim(
          scope,
          graph,
          propagatedToNode,
          noFromExcluded,
          forcedDropped,
          excludedCondEdges,
        );
        // collect the specific condition-source edges reachable from from's
        // targets (avoiding from) that are live without from firing but
        // absorbed in sim when from fires; suppressing only these edges (rather
        // than whole nodes) preserves unabsorbed edges on the same node
        absorbedEdgesByFrom = [];
        const visitedReach = new Set<Step<string>>();
        const fromOnly = new Set<Step<string>>([from]);
        for (const target of blockedTargets) {
          if (target === from) continue;
          for (const u of reachableAvoiding(target, fromOnly, adj.fwdAdj)) {
            if (visitedReach.has(u)) continue;
            visitedReach.add(u);
            const uEntry = sim.simEntries.get(u);
            if (!uEntry) continue;
            const uRawLive = liveCondSources(u, uEntry, forcedDropped);
            const seenDeps = new Set<Step<string>>();
            const checkDep = (dep: Step<string>) => {
              if (
                !scope.has(dep) ||
                seenDeps.has(dep) ||
                uRawLive.has(dep) ||
                excludedCondEdges?.get(u)?.has(dep)
              ) {
                return;
              }
              seenDeps.add(dep);
              absorbedEdgesByFrom!.push({ from: u, to: dep });
            };
            for (const dep of noFromRawResult.sim.liveSourcesOf(u)) {
              checkDep(dep);
            }
            for (const dep of noFromSim.liveSourcesOf(u)) {
              checkDep(dep);
            }
          }
        }
      }
      // if from -> to remains live even without from firing or cycle-context
      // preservation (e.g. B -> C absorbs C -> D), it is not acyclically absorbed
      if (noFromRawResult.sim.liveSourcesOf(from).has(to)) continue;
      if (
        isPreservedEdgeAcyclicallyAbsorbed(
          from,
          to,
          noFromSim.preservedEntriesOf(from),
          blockedTargets,
          noFromExcluded,
          absorbedEdgesByFrom,
          sim,
          firedCondEdges,
          noFromSim,
          noFromRawResult,
          adj.fwdAdj,
          adj.revAdj,
          scope,
          graph,
          propagatedToNode,
          forcedDropped,
          excludedCondEdges,
          extraExcludedSteps,
        )
      ) {
        result.push({ from, to });
      }
    }
  }
  return result;
}

function isPreservedEdgeAcyclicallyAbsorbed(
  from: Step<string>,
  to: Step<string>,
  preserved: ReadonlyMap<string, PreservedContextEntry> | undefined,
  blockedTargets: ReadonlySet<Step<string>>,
  noFromExcluded: ReadonlySet<Step<string>>,
  absorbedEdgesByFrom: readonly StepEdge[],
  sim: DependsOnSim,
  simFiredCondEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
  noFromSim: DependsOnSim,
  noFromRawResult: {
    sim: DependsOnSim;
    firedCondEdges: Map<Step<string>, Map<Step<string>, FiredSimTarget>>;
  },
  fwdAdj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  revAdj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedCondEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  extraExcludedSteps?: ReadonlySet<Step<string>>,
): boolean {
  if (!preserved || preserved.size === 0) return false;
  const matching: PreservedContextEntry[] = [];
  for (const item of preserved.values()) {
    for (const s of item.cond.sources) {
      if (
        isStepSource(s) &&
        stepOfSource(s) === to &&
        !isDeadStepSource(s, forcedDropped)
      ) {
        matching.push(item);
        break;
      }
    }
  }
  if (matching.length === 0) return false;

  const senderCoversInSim = (
    testSim: DependsOnSim,
    sender: Step<string>,
    need: Condition,
  ): boolean => {
    const sEntry = testSim.simEntries.get(sender);
    if (!sEntry || isDeadCondition(sender.config.if)) return false;
    if (sEntry.hasUnconditionalContext) {
      const cfg = propagatableConfigIf(sender);
      return coversCondition(
        [cfg != null ? toCondition(cfg) : conditions.isTrue()],
        need,
        undefined,
        undefined,
        undefined,
        !stepConfigHasStatus(sender),
      );
    }
    const eff = effectiveConditionOf(sender, sEntry);
    if (eff == null || isDeadCondition(eff)) return false;
    const prop = propagatableCondition(eff);
    return prop != null && !isDeadCondition(prop) &&
      coversCondition(
        [toCondition(prop)],
        need,
        undefined,
        undefined,
        undefined,
        !stepConfigHasStatus(sender),
      );
  };

  const rootExcluded = new Set<Step<string>>(blockedTargets);
  if (extraExcludedSteps) {
    for (const s of extraExcludedSteps) rootExcluded.add(s);
  }
  const hasBlockedTargetStepSource = (ctx: ConditionLike): boolean => {
    for (const s of toCondition(ctx).sources) {
      if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
      const target = stepOfSource(s);
      if (target !== from && blockedTargets.has(target)) return true;
    }
    return false;
  };
  let noBlockedExcludedCache: Set<Step<string>> | undefined;
  const getNoBlockedExcluded = (
    sender: Step<string>,
  ): ReadonlySet<Step<string>> => {
    if (!noBlockedExcludedCache) {
      noBlockedExcludedCache = new Set<Step<string>>(rootExcluded);
      for (const s of scope) {
        if (
          s !== from &&
          s.config.if != null &&
          hasBlockedTargetStepSource(s.config.if)
        ) {
          noBlockedExcludedCache.add(s);
        }
      }
    }
    if (!noBlockedExcludedCache.has(sender) || rootExcluded.has(sender)) {
      return noBlockedExcludedCache;
    }
    const withoutSender = new Set<Step<string>>(noBlockedExcludedCache);
    withoutSender.delete(sender);
    return withoutSender;
  };
  let simLiveCache: Map<Step<string>, Set<Step<string>>> | undefined;
  let noFromRawLiveCache: Map<Step<string>, Set<Step<string>>> | undefined;
  let noFromSimLiveCache: Map<Step<string>, Set<Step<string>>> | undefined;
  const getSimLive = (s: Step<string>): Set<Step<string>> => {
    simLiveCache ??= new Map();
    let live = simLiveCache.get(s);
    if (!live) {
      live = sim.liveSourcesOf(s);
      simLiveCache.set(s, live);
    }
    return live;
  };
  const getNoFromRawLive = (s: Step<string>): Set<Step<string>> => {
    noFromRawLiveCache ??= new Map();
    let live = noFromRawLiveCache.get(s);
    if (!live) {
      live = noFromRawResult.sim.liveSourcesOf(s);
      noFromRawLiveCache.set(s, live);
    }
    return live;
  };
  const isRealEdge = (u: Step<string>, v: Step<string>): boolean => {
    if (
      simFiredCondEdges.get(u)?.has(v) ||
      noFromRawResult.firedCondEdges.get(u)?.has(v)
    ) {
      return true;
    }
    if (getSimLive(u).has(v)) return true;
    if (getNoFromRawLive(u).has(v)) return true;
    noFromSimLiveCache ??= new Map();
    let uNoFromLive = noFromSimLiveCache.get(u);
    if (!uNoFromLive) {
      uNoFromLive = noFromSim.liveSourcesOf(u);
      noFromSimLiveCache.set(u, uNoFromLive);
    }
    return uNoFromLive.has(v);
  };
  // lazy forward-reachability graph avoiding `from` combining live `fwdAdj`
  // edges for entered in-scope steps, finalized `graph.deps` for processed
  // steps outside `scope`, and structural `deps`/`config.if` edges for
  // un-entered or pruned steps so multi-hop cyclic direct/edge branches
  // (including across passes after a dead or processed step leaves `scope`)
  // cannot bypass `directSeed` filtering
  const cyclicOutEdgesCache = new Map<Step<string>, Set<Step<string>>>();
  const collectStepRefTargets = (
    rawItem: StepLike,
    out: Set<Step<string>>,
    seen: Set<StepLike>,
  ) => {
    const item = normalizeStepLike(rawItem);
    if (seen.has(item)) return;
    seen.add(item);
    if (item instanceof StepRef) {
      if (
        isDeadCondition(item.condition) ||
        (item.step.children.length === 0 &&
          (item.step === from || isDeadStepRef(item, forcedDropped)))
      ) {
        return;
      }
      if (item.condition != null) {
        for (const cs of toCondition(item.condition).sources) {
          if (!isStepSource(cs)) continue;
          addSourceOutTargets(cs, out, seen);
        }
      }
      if (item.step.children.length > 0) {
        for (const child of item.step.children) {
          collectStepRefTargets(child, out, seen);
        }
      } else {
        out.add(item.step);
      }
      for (const dep of item.dependencies) {
        collectStepRefTargets(dep, out, seen);
      }
      return;
    }
    if (item.children.length > 0) {
      for (const child of item.children) {
        collectStepRefTargets(child, out, seen);
      }
    } else if (
      item !== from &&
      !forcedDropped?.has(item) &&
      !isDeadCondition(item.config.if)
    ) {
      out.add(item);
    }
  };
  const addSourceOutTargets = (
    source: StepSource,
    out: Set<Step<string>>,
    seen: Set<StepLike> = new Set(),
  ) => {
    if (seen.has(source)) return;
    seen.add(source);
    if (isDeadStepSource(source, forcedDropped)) return;
    const target = stepOfSource(source);
    if (target === from || forcedDropped?.has(target)) return;
    out.add(target);
    if (source instanceof StepRef) {
      if (source.condition != null) {
        for (const cs of toCondition(source.condition).sources) {
          if (!isStepSource(cs)) continue;
          addSourceOutTargets(cs, out, seen);
        }
      }
      for (const dep of source.dependencies) {
        collectStepRefTargets(dep, out, seen);
      }
    }
  };
  const addConfigIfTargets = (
    u: Step<string>,
    out: Set<Step<string>>,
  ) => {
    if (u.config.if == null || isDeadCondition(u.config.if)) return;
    const cfgCond = simplifyOrConditions([toCondition(u.config.if)]);
    if (cfgCond == null || isDeadCondition(cfgCond)) return;
    for (const s of cfgCond.sources) {
      if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
      addSourceOutTargets(s, out);
    }
  };
  const getCyclicOutEdges = (u: Step<string>): ReadonlySet<Step<string>> => {
    let edges = cyclicOutEdgesCache.get(u);
    if (edges) return edges;
    edges = new Set<Step<string>>();
    if (scope.has(u)) {
      const fwd = fwdAdj.get(u);
      if (fwd) {
        for (const v of fwd) {
          if (v !== from && !forcedDropped?.has(v)) edges.add(v);
        }
      }
      const simEntry = sim.simEntries.get(u);
      const isUnentered = !simEntry ||
        (!simEntry.hasUnconditionalContext && simEntry.contexts.length === 0);
      if (isUnentered) {
        const gEntry = graph.get(u);
        if (gEntry) {
          for (const v of gEntry.deps) {
            if (v !== from && !forcedDropped?.has(v)) edges.add(v);
          }
        }
        addConfigIfTargets(u, edges);
      } else {
        for (const v of simEntry.deps) {
          if (v !== from && !scope.has(v) && !forcedDropped?.has(v)) {
            edges.add(v);
          }
        }
        for (const v of getSimLive(u)) {
          if (v !== from && !scope.has(v) && !forcedDropped?.has(v)) {
            edges.add(v);
          }
        }
      }
    } else {
      const gEntry = graph.get(u);
      if (gEntry) {
        for (const v of gEntry.deps) {
          if (v !== from && !forcedDropped?.has(v)) edges.add(v);
        }
      } else {
        addConfigIfTargets(u, edges);
      }
    }
    cyclicOutEdgesCache.set(u, edges);
    return edges;
  };
  const cyclicReachCache = new Map<Step<string>, Set<Step<string>>>();
  const getCyclicReachFrom = (
    start: Step<string>,
  ): ReadonlySet<Step<string>> => {
    let reach = cyclicReachCache.get(start);
    if (reach) return reach;
    reach = new Set<Step<string>>([start]);
    const queue: Step<string>[] = [start];
    for (let i = 0; i < queue.length; i++) {
      for (const next of getCyclicOutEdges(queue[i])) {
        if (reach.has(next)) continue;
        reach.add(next);
        queue.push(next);
      }
    }
    cyclicReachCache.set(start, reach);
    return reach;
  };
  const shouldSkipCyclicBranch = (
    step: Step<string>,
    branch: Condition,
  ): boolean => {
    for (const s of branch.sources) {
      if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
      const target = stepOfSource(s);
      if (target === from || forcedDropped?.has(target)) continue;
      if (getCyclicReachFrom(target).has(step)) return true;
      if (s instanceof StepRef) {
        const refStarts = new Set<Step<string>>();
        addSourceOutTargets(s, refStarts);
        for (const rs of refStarts) {
          if (rs !== target && getCyclicReachFrom(rs).has(step)) return true;
        }
      }
    }
    return false;
  };
  const shouldSkipCyclicOrDeadBlockedBranch = (
    step: Step<string>,
    branch: Condition,
  ): boolean => {
    if (shouldSkipCyclicBranch(step, branch)) return true;
    let stepLive: Set<Step<string>> | undefined;
    for (const s of branch.sources) {
      if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
      const target = stepOfSource(s);
      if (target !== from && blockedTargets.has(target)) {
        stepLive ??= getNoFromRawLive(step);
        if (!stepLive.has(target)) return true;
      }
    }
    return false;
  };
  const noBlockedDirectSeed: DirectSeedConfig = {
    sharedRoots: rootExcluded,
    keepFrom: from,
    skipDirectBranch: (step, branch) =>
      hasBlockedTargetStepSource(branch) ||
      shouldSkipCyclicBranch(step, branch),
  };
  const runRealEdgesCleanSim = (
    excluded: ReadonlySet<Step<string>>,
    initialPins?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
    preserveCycleContexts = false,
    directSeed?: DirectSeedConfig,
  ): {
    sim: DependsOnSim;
    firedCondEdges: Map<Step<string>, Map<Step<string>, FiredSimTarget>>;
    pinMap?: Map<Step<string>, Set<Step<string>>>;
  } => {
    let pinMap = initialPins ? clonePinMap(initialPins) : undefined;
    while (true) {
      const res = runDeadEdgeCleanSim(
        scope,
        graph,
        propagatedToNode,
        excluded,
        forcedDropped,
        pinMap,
        preserveCycleContexts,
        directSeed,
      );
      // pin condition-source edges that never fired or went live in sim,
      // noFromRawResult, or noFromSim so excluding steps or restricting roots
      // cannot un-absorb a Phase-1-dead edge into a phantom Phase-2 widener
      const phantom: StepEdge[] = [];
      for (const [u, uByTo] of res.firedCondEdges) {
        for (const v of uByTo.keys()) {
          if (!isRealEdge(u, v) && !pinMap?.get(u)?.has(v)) {
            phantom.push({ from: u, to: v });
          }
        }
      }
      if (phantom.length === 0) {
        return { ...res, pinMap };
      }
      pinMap ??= new Map();
      for (const edge of phantom) addPin(pinMap, edge);
    }
  };
  const runNoBlockedSim = (
    excluded: ReadonlySet<Step<string>>,
    initialPins?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  ) => runRealEdgesCleanSim(excluded, initialPins, false, noBlockedDirectSeed);
  let noBlockedRawCache:
    | {
      excluded: ReadonlySet<Step<string>>;
      sim: DependsOnSim;
      firedCondEdges: Map<Step<string>, Map<Step<string>, FiredSimTarget>>;
      pinMap?: Map<Step<string>, Set<Step<string>>>;
    }
    | undefined;
  const getNoBlockedRawResult = (sender: Step<string>) => {
    const excluded = getNoBlockedExcluded(sender);
    if (
      noBlockedRawCache &&
      sameStepSet(noBlockedRawCache.excluded, excluded)
    ) {
      return noBlockedRawCache;
    }
    const entry = { excluded, ...runNoBlockedSim(excluded, excludedCondEdges) };
    if (excluded === noBlockedExcludedCache) {
      noBlockedRawCache = entry;
    }
    return entry;
  };

  // suppress absorbedEdgesByFrom edges that do not starve sender of senderNeed:
  // if suppressing an edge still leaves sender covering senderNeed (e.g. via an
  // independent path P -> S or an unabsorbed edge KP -> KA on the same node),
  // that edge can be cut in an alternate cycle order; if suppressing it starves
  // sender (e.g. sole diamond edge KC -> KA), it stays active in cleanSim
  const resolveCleanFor = (
    sender: Step<string>,
    senderNeed: Condition,
  ): {
    sim: DependsOnSim;
    firedCondEdges: Map<Step<string>, Map<Step<string>, FiredSimTarget>>;
    excludesBlocked: boolean;
    excludedSteps: ReadonlySet<Step<string>>;
  } => {
    const needProp = propagatableCondition(senderNeed);
    if (needProp == null || isDeadCondition(needProp)) {
      return {
        ...noFromRawResult,
        excludesBlocked: false,
        excludedSteps: noFromExcluded,
      };
    }
    const need = toCondition(needProp);
    // prefer cleanSim with all blockedTargets excluded so blockedTargets cannot
    // widen non-blocked predecessors in Phase 2 when sender covers senderNeed
    // without them
    const noBlockedBase = getNoBlockedRawResult(sender);
    const excludesBlocked = senderCoversInSim(noBlockedBase.sim, sender, need);
    const baseResult = excludesBlocked ? noBlockedBase : noFromRawResult;
    const simExcluded = excludesBlocked
      ? noBlockedBase.excluded
      : noFromExcluded;
    const basePinMap = excludesBlocked
      ? noBlockedBase.pinMap
      : excludedCondEdges;
    const candidates = absorbedEdgesByFrom.filter(
      (e) => e.from !== sender && !simExcluded.has(e.from),
    );
    if (candidates.length === 0) {
      return { ...baseResult, excludesBlocked, excludedSteps: simExcluded };
    }
    const withEdges = (edges: readonly StepEdge[]) => {
      const pin = basePinMap ? clonePinMap(basePinMap) : new Map();
      for (const edge of edges) addPin(pin, edge);
      return pin;
    };
    const runWithPins = (edges: readonly StepEdge[]) =>
      excludesBlocked
        ? runNoBlockedSim(simExcluded, withEdges(edges))
        : runRealEdgesCleanSim(simExcluded, withEdges(edges));
    const allRan = runWithPins(candidates);
    if (senderCoversInSim(allRan.sim, sender, need)) {
      return { ...allRan, excludesBlocked, excludedSteps: simExcluded };
    }
    if (candidates.length === 1) {
      return { ...baseResult, excludesBlocked, excludedSteps: simExcluded };
    }
    const removable: StepEdge[] = [];
    for (const edge of candidates) {
      const singleRan = runWithPins([edge]);
      if (senderCoversInSim(singleRan.sim, sender, need)) {
        removable.push(edge);
      }
    }
    if (removable.length === 0 || removable.length === candidates.length) {
      return { ...baseResult, excludesBlocked, excludedSteps: simExcluded };
    }
    const partialRan = runWithPins(removable);
    return senderCoversInSim(partialRan.sim, sender, need)
      ? { ...partialRan, excludesBlocked, excludedSteps: simExcluded }
      : { ...baseResult, excludesBlocked, excludedSteps: simExcluded };
  };

  const hasLiveToSource = (cond: Condition): boolean => {
    for (const s of cond.sources) {
      if (
        isStepSource(s) &&
        stepOfSource(s) === to &&
        !isDeadStepSource(s, forcedDropped)
      ) {
        return true;
      }
    }
    return false;
  };

  const fromDcs = graph.get(from)?.directContexts;
  const keepFromExtraContexts: { cond: ConditionLike; fromLeaf?: boolean }[] =
    [];
  const fromDirectToBranches: {
    cond: Condition;
    roots: ReadonlySet<Step<string>>;
  }[] = [];
  if (fromDcs) {
    for (const dc of fromDcs) {
      if (dc.cond == null) {
        if (dc.fromLeaf) {
          keepFromExtraContexts.push({
            cond: conditions.isTrue(),
            fromLeaf: true,
          });
        }
        continue;
      }
      for (const branch of splitPropagatedOrBranches(toCondition(dc.cond))) {
        if (isDeadCondition(branch)) continue;
        if (hasLiveToSource(branch)) {
          fromDirectToBranches.push({ cond: branch, roots: dc.roots });
        } else {
          keepFromExtraContexts.push({ cond: branch, fromLeaf: dc.fromLeaf });
        }
      }
    }
  }
  const verifiedExternalToExprs = new Set<string>();
  const matchingSendersByExpr = new Map<string, ReadonlySet<Step<string>>>();
  for (const item of matching) {
    matchingSendersByExpr.set(
      item.cond.toExpression(),
      new Set(item.senders.keys()),
    );
  }

  // ignore `to`-referencing Phase-1/external branches on `from` whose origins
  // are all either verified on their own `matching` iteration (in-scope senders
  // not in `extraExcludedSteps`) or already-verified external direct deliveries
  const isOnlyFromExcludedPhase1Sender = (
    branch: Condition,
    excluded: ReadonlySet<Step<string>>,
    seenExprs?: ReadonlySet<string>,
  ): boolean => {
    if (!hasLiveToSource(branch)) return false;
    const expr = branch.toExpression();
    if (seenExprs?.has(expr)) return false;
    const matchedSenders = matchingSendersByExpr.get(expr);
    const p1Deps = graph.get(from)?.phase1StepDepContexts;
    let matchedAny = false;
    if (p1Deps) {
      for (const p of p1Deps) {
        if (p.cond.toExpression() !== expr) continue;
        if (scope.has(p.sender)) {
          if (
            extraExcludedSteps?.has(p.sender) ||
            (!excluded.has(p.sender) && !matchedSenders?.has(p.sender))
          ) {
            return false;
          }
        } else if (!verifiedExternalToExprs.has(expr)) {
          return false;
        }
        matchedAny = true;
      }
    }
    if (fromDcs) {
      for (const dc of fromDcs) {
        if (dc.cond == null) continue;
        for (const b of splitPropagatedOrBranches(toCondition(dc.cond))) {
          if (b.toExpression() !== expr) continue;
          if (!verifiedExternalToExprs.has(expr)) return false;
          matchedAny = true;
        }
      }
    }
    const aggSplits = graph.get(from)?.phase1AggregateSplits?.get(expr);
    if (aggSplits && aggSplits.length > 0) {
      const nextSeen = new Set(seenExprs);
      nextSeen.add(expr);
      let matchedSplit = false;
      for (const sub of aggSplits) {
        if (!hasLiveToSource(sub)) continue;
        if (!isOnlyFromExcludedPhase1Sender(sub, excluded, nextSeen)) {
          return false;
        }
        matchedSplit = true;
      }
      if (matchedSplit) matchedAny = true;
    }
    if (!matchedAny) return false;
    if (matchedSenders) {
      for (const s of matchedSenders) {
        if (!scope.has(s) && !verifiedExternalToExprs.has(expr)) {
          return false;
        }
      }
    }
    return true;
  };

  const keepsToLive = (
    simEntry: GraphEntry | undefined,
    extraCond: ConditionLike,
    excluded: ReadonlySet<Step<string>>,
  ): boolean => {
    if (isDeadCondition(extraCond)) return false;
    let testEntry: GraphEntry;
    if (simEntry?.hasUnconditionalContext || simEntry?.hasUnconditionalLeaf) {
      testEntry = simEntry;
    } else {
      const contexts: ConditionLike[] = [];
      for (const ctx of simEntry?.contexts ?? []) {
        for (const branch of splitPropagatedOrBranches(toCondition(ctx))) {
          if (!isOnlyFromExcludedPhase1Sender(branch, excluded)) {
            contexts.push(branch);
          }
        }
      }
      contexts.push(extraCond);
      testEntry = {
        deps: simEntry?.deps ?? new Set(),
        depEdgeConditions: simEntry?.depEdgeConditions ?? new Map(),
        afterDeps: simEntry?.afterDeps ?? new Set(),
        contexts,
      };
    }
    const testEff = effectiveConditionOf(from, testEntry);
    if (testEff == null || isAlwaysFalse(testEff) || isAlwaysTrue(testEff)) {
      return false;
    }
    for (const s of testEff.sources) {
      if (
        isStepSource(s) &&
        stepOfSource(s) === to &&
        !isDeadStepSource(s, forcedDropped)
      ) {
        return true;
      }
    }
    return false;
  };

  const computeAvoidFor = (
    stops: ReadonlySet<Step<string>>,
  ): Set<Step<string>> => {
    const avoid = new Set<Step<string>>([from]);
    if (extraExcludedSteps) {
      for (const s of extraExcludedSteps) avoid.add(s);
    }
    for (const target of blockedTargets) {
      if (target === from) continue;
      for (const u of reachableAvoiding(target, stops, fwdAdj)) {
        avoid.add(u);
      }
    }
    return avoid;
  };

  const collectRootsOf = (step: Step<string>, out: Set<Step<string>>) => {
    const entry = graph.get(step);
    if (entry?.directContexts) {
      for (const dc of entry.directContexts) {
        for (const r of dc.roots) out.add(r);
      }
    }
    if (entry?.uncondTriggerRoots) {
      for (const dc of entry.uncondTriggerRoots) {
        for (const r of dc.roots) out.add(r);
      }
    }
  };

  // collect roots of `start` and its in-stopNodes ancestors (avoiding
  // blockedTargets and sender) so a non-root boundary node inherits the root
  // of an in-scope common diamond ancestor above it
  const collectStopAncestorRoots = (
    start: Step<string>,
    stops: ReadonlySet<Step<string>>,
    senderStep: Step<string>,
    out: Set<Step<string>>,
  ) => {
    const seen = new Set<Step<string>>([start]);
    const q: Step<string>[] = [start];
    for (let i = 0; i < q.length; i++) {
      const cur = q[i];
      collectRootsOf(cur, out);
      const preds = revAdj.get(cur);
      if (!preds) continue;
      for (const pred of preds) {
        if (
          seen.has(pred) ||
          !stops.has(pred) ||
          pred === from ||
          pred === senderStep ||
          blockedTargets.has(pred)
        ) {
          continue;
        }
        seen.add(pred);
        q.push(pred);
      }
    }
  };

  const onlyRootsSimCache: {
    roots: ReadonlySet<Step<string>>;
    sim: DependsOnSim;
  }[] = [];
  const runOnlyRootsSim = (roots: ReadonlySet<Step<string>>): DependsOnSim => {
    const cached = onlyRootsSimCache.find((entry) =>
      sameStepSet(entry.roots, roots)
    );
    if (cached) return cached.sim;
    const { sim: rootSim } = runRealEdgesCleanSim(
      rootExcluded,
      excludedCondEdges,
      false,
      {
        sharedRoots: new Set(),
        keepFrom: from,
        onlyRoots: roots,
        keepFromExtraContexts,
        skipDirectBranch: shouldSkipCyclicBranch,
      },
    );
    onlyRootsSimCache.push({ roots, sim: rootSim });
    return rootSim;
  };
  const verifiedExternalRootTests: {
    expr: string;
    roots: ReadonlySet<Step<string>>;
  }[] = [];
  // verifies that a `to`-referencing branch delivered from `roots` (outside the
  // cycle) is absorbed strictly by paths attributable to `roots` plus non-`to`
  // direct contexts on `from`, without touching `blockedTargets` or unrelated
  // cycle-member listings
  const testExternalRootSet = (
    roots: ReadonlySet<Step<string>>,
    condToCheck: Condition,
  ): boolean => {
    const expr = condToCheck.toExpression();
    if (
      verifiedExternalRootTests.some(
        (t) => t.expr === expr && sameStepSet(t.roots, roots),
      )
    ) {
      return false;
    }
    const rootSim = runOnlyRootsSim(roots);
    const live = keepsToLive(
      rootSim.simEntries.get(from),
      condToCheck,
      rootExcluded,
    );
    if (!live) {
      verifiedExternalRootTests.push({ expr, roots });
    }
    return live;
  };

  for (const { cond: dcCond, roots } of fromDirectToBranches) {
    if (testExternalRootSet(roots, dcCond)) return false;
  }
  for (const { cond: dcCond } of fromDirectToBranches) {
    verifiedExternalToExprs.add(dcCond.toExpression());
  }

  for (const { cond, senders } of matching) {
    if (senders.size === 0) return false;
    for (const [sender, senderNeedsMap] of senders) {
      if (!scope.has(sender)) {
        const condExpr = cond.toExpression();
        const deliveryRoots: ReadonlySet<Step<string>>[] = [];
        const addMatchingDeliveries = (
          list: readonly DirectContext[] | undefined,
        ) => {
          if (!list) return;
          for (const dc of list) {
            if (dc.cond == null) continue;
            for (const b of splitPropagatedOrBranches(toCondition(dc.cond))) {
              if (b.toExpression() === condExpr) {
                deliveryRoots.push(dc.roots);
                break;
              }
            }
          }
        };
        addMatchingDeliveries(
          graph.get(sender)?.initialDepDeliveries?.get(from),
        );
        if (deliveryRoots.length === 0) {
          addMatchingDeliveries(fromDcs);
        }
        if (deliveryRoots.length === 0) return false;
        for (const roots of deliveryRoots) {
          if (testExternalRootSet(roots, cond)) return false;
        }
        verifiedExternalToExprs.add(condExpr);
        continue;
      }

      const allNeeds = senderNeedsMap.size > 0
        ? [...senderNeedsMap.values()]
        : [cond];
      let needsToCheck = allNeeds;
      if (allNeeds.length > 1) {
        // ignore sender needs widened solely by preserved cycle edges in
        // noFromSim when noFromRawResult already covers a narrower valid need
        const coveredByRaw = allNeeds.filter((n) => {
          const p = propagatableCondition(n);
          return p != null && !isDeadCondition(p) &&
            senderCoversInSim(noFromRawResult.sim, sender, toCondition(p));
        });
        if (coveredByRaw.length > 0) {
          needsToCheck = coveredByRaw;
        }
      }

      for (const senderNeed of needsToCheck) {
        const clean = resolveCleanFor(sender, senderNeed);
        // exclude from and every node forward-reachable from from's targets
        // without traversing sender or its causal ancestors for senderNeed;
        // this blocks cycle widening (including non-causal back-edges into
        // sender) while letting acyclic diamond/sibling paths rooted at
        // sender's causal ancestors widen
        const stopNodes = causalStopNodes(
          from,
          sender,
          senderNeed,
          blockedTargets,
          clean.excludedSteps,
          sim,
          clean.sim,
          clean.firedCondEdges,
          clean.excludesBlocked,
          fwdAdj,
          revAdj,
          graph,
          forcedDropped,
        );
        // prune any boundary stop node(s) (spared from avoidCycle) that are not
        // causally necessary for `from -> to`: if excluding them (with their
        // direct and stopNodes-ancestor roots) still leaves `from -> to` live
        // from independent direct contexts alone, they are not required
        const senderOnly = new Set<Step<string>>([sender]);
        const reachesFromAvoidingSender = reachableAvoiding(
          from,
          senderOnly,
          revAdj,
        );
        const prunedStopNodes = new Set<Step<string>>();
        const testBoundaryGroup = (
          group: readonly Step<string>[],
          curAvoid: ReadonlySet<Step<string>>,
        ): boolean => {
          const testExcluded = new Set<Step<string>>([from]);
          if (extraExcludedSteps) {
            for (const s of extraExcludedSteps) testExcluded.add(s);
          }
          const sharedRoots = new Set<Step<string>>();
          for (const u of group) {
            testExcluded.add(u);
            collectStopAncestorRoots(u, stopNodes, sender, sharedRoots);
          }
          for (const u of prunedStopNodes) {
            testExcluded.add(u);
            collectRootsOf(u, sharedRoots);
          }
          for (const w of curAvoid) {
            if (testExcluded.has(w)) continue;
            if (blockedTargets.has(w)) {
              testExcluded.add(w);
              continue;
            }
            // keep curAvoid nodes that can only reach `from` through `sender`
            // un-excluded so an independent injector above `sender` (e.g. a
            // narrow `dependsOn(sender)` wrapper hit by `blockedTargets`) still
            // fires `from -> to` in directSim
            if (reachesFromAvoidingSender.has(w)) {
              testExcluded.add(w);
              collectRootsOf(w, sharedRoots);
            }
          }
          const { sim: directSim } = runRealEdgesCleanSim(
            testExcluded,
            excludedCondEdges,
            false,
            {
              sharedRoots,
              keepFrom: from,
              skipDirectBranch: shouldSkipCyclicOrDeadBlockedBranch,
            },
          );
          return directSim.liveSourcesOf(from).has(to);
        };
        let avoidCycle = computeAvoidFor(stopNodes);
        let searchBudgetRemaining = 1024;
        const pruneGroup = (group: readonly Step<string>[]) => {
          for (const u of group) {
            stopNodes.delete(u);
            prunedStopNodes.add(u);
          }
        };
        while (true) {
          const boundary: Step<string>[] = [];
          for (const u of stopNodes) {
            if (u === from) continue;
            let isBoundary = blockedTargets.has(u);
            if (!isBoundary) {
              for (const w of avoidCycle) {
                if (w !== from && fwdAdj.get(w)?.has(u)) {
                  isBoundary = true;
                  break;
                }
              }
            }
            if (isBoundary) boundary.push(u);
          }
          if (boundary.length === 0) break;
          let removedAny = false;
          const testedKeys = new Set<string>();
          const testIndexedSubset = (indices: readonly number[]): boolean => {
            const key = indices.join(",");
            if (testedKeys.has(key)) return false;
            testedKeys.add(key);
            return testBoundaryGroup(
              indices.map((i) => boundary[i]),
              avoidCycle,
            );
          };
          if (boundary.length > 1 && testBoundaryGroup(boundary, avoidCycle)) {
            pruneGroup(boundary);
            removedAny = true;
          } else {
            const absorberIndices: number[] = [];
            if (boundary.length > 1) {
              for (let i = 0; i < boundary.length; i++) {
                if (reachesFromAvoidingSender.has(boundary[i])) {
                  absorberIndices.push(i);
                }
              }
            }
            // try pruning all boundary nodes that reach `from` avoiding
            // `sender` together so arbitrarily many symmetric diamond
            // absorbers paired with multi-root injectors resolve in one check
            if (
              absorberIndices.length > 1 &&
              absorberIndices.length < boundary.length &&
              testIndexedSubset(absorberIndices)
            ) {
              pruneGroup(absorberIndices.map((i) => boundary[i]));
              removedAny = true;
            }
            if (!removedAny) {
              for (const u of boundary) {
                if (testBoundaryGroup([u], avoidCycle)) {
                  stopNodes.delete(u);
                  prunedStopNodes.add(u);
                  removedAny = true;
                }
              }
            }
            if (
              !removedAny &&
              absorberIndices.length > 2 &&
              absorberIndices.length < boundary.length
            ) {
              for (let skip = 0; skip < absorberIndices.length; skip++) {
                const sub = absorberIndices.filter((_, idx) => idx !== skip);
                if (testIndexedSubset(sub)) {
                  pruneGroup(sub.map((i) => boundary[i]));
                  removedAny = true;
                  break;
                }
              }
            }
            if (!removedAny && boundary.length > 2) {
              for (let keeper = 0; keeper < boundary.length; keeper++) {
                const others: number[] = [];
                for (let i = 0; i < boundary.length; i++) {
                  if (i !== keeper) others.push(i);
                }
                if (testIndexedSubset(others)) {
                  pruneGroup(others.map((i) => boundary[i]));
                  removedAny = true;
                  break;
                }
              }
            }
            if (
              !removedAny &&
              boundary.length >= 4 &&
              searchBudgetRemaining > 0
            ) {
              const searchPool = (
                pool: readonly number[],
                budget: { remaining: number },
              ): number[] | undefined => {
                for (let lo = 2, hi = pool.length - 2; lo <= hi; lo++, hi--) {
                  for (const size of lo === hi ? [lo] : [lo, hi]) {
                    const match = findMatchingCombination(
                      pool,
                      size,
                      budget,
                      (combo) => {
                        const key = combo.join(",");
                        if (testedKeys.has(key)) return false;
                        testedKeys.add(key);
                        budget.remaining--;
                        return testBoundaryGroup(
                          combo.map((i) => boundary[i]),
                          avoidCycle,
                        );
                      },
                    );
                    if (match) return match;
                    if (budget.remaining <= 0) return undefined;
                  }
                }
                return undefined;
              };
              let match: number[] | undefined;
              if (
                absorberIndices.length >= 4 &&
                absorberIndices.length < boundary.length
              ) {
                const cap = Math.min(256, searchBudgetRemaining);
                const absorberBudget = { remaining: cap };
                match = searchPool(absorberIndices, absorberBudget);
                searchBudgetRemaining -= cap - absorberBudget.remaining;
              }
              if (!match && searchBudgetRemaining > 0) {
                const allIndices = boundary.map((_, i) => i);
                const allBudget = { remaining: searchBudgetRemaining };
                match = searchPool(allIndices, allBudget);
                searchBudgetRemaining = allBudget.remaining;
              }
              if (match) {
                pruneGroup(match.map((i) => boundary[i]));
                removedAny = true;
              }
            }
          }
          if (!removedAny) break;
          avoidCycle = computeAvoidFor(stopNodes);
        }

        const { sim: noCycleSim } = runRealEdgesCleanSim(
          avoidCycle,
          excludedCondEdges,
        );

        if (keepsToLive(noCycleSim.simEntries.get(from), cond, avoidCycle)) {
          // fallback for diamonds whose shared ancestor root feeds both
          // `stopNodes` and an absorbing arm inside `avoidCycle` (for example,
          // an already-processed external root outside `scope` or a shared root
          // whose sibling arm is hit directly by `blockedTargets`)
          const isAbsorbedBySharedRoots = (): boolean => {
            // `rootsKillTo` and `runOnlyRootsSim` exclude `blockedTargets`, so
            // shared-root verification is only sound when `sender` covers
            // `senderNeed` without `blockedTargets`
            if (!clean.excludesBlocked) return false;

            // keep nodes that can reach `sender` (avoiding blockedTargets and
            // `from`) un-excluded in `simKeepInjectors` and un-restricted in
            // `absorberArmSteps`, and collect candidate roots across pre-pruning
            // `stopNodes` (for all checks including `necessary`) plus any
            // remaining `reachesSender` injectors (for `cleanFull`/`cleanSplit`
            // and `unsafe` classification only, never `necessary`)
            const reachesSenderAvoid = new Set<Step<string>>(blockedTargets);
            reachesSenderAvoid.add(from);
            if (extraExcludedSteps) {
              for (const s of extraExcludedSteps) reachesSenderAvoid.add(s);
            }
            const reachesSender = reachableAvoiding(
              sender,
              reachesSenderAvoid,
              revAdj,
            );
            const causalStopNodesAll = new Set<Step<string>>(stopNodes);
            for (const u of prunedStopNodes) causalStopNodesAll.add(u);

            const candidateRootSets: ReadonlySet<Step<string>>[] = [];
            const stopRootSets: ReadonlySet<Step<string>>[] = [];
            const ambiguousRootSets: ReadonlySet<Step<string>>[] = [];
            const addCandidateRoots = (
              roots: ReadonlySet<Step<string>>,
              ambiguous: boolean,
              fromStopNodes: boolean,
            ) => {
              if (roots.size === 0) return;
              for (const r of roots) {
                if (blockedTargets.has(r) || extraExcludedSteps?.has(r)) return;
              }
              if (
                ambiguous &&
                !ambiguousRootSets.some((existing) =>
                  sameStepSet(existing, roots)
                )
              ) {
                ambiguousRootSets.push(roots);
              }
              if (
                fromStopNodes &&
                !stopRootSets.some((existing) => sameStepSet(existing, roots))
              ) {
                stopRootSets.push(roots);
              }
              if (
                candidateRootSets.some((existing) =>
                  sameStepSet(existing, roots)
                )
              ) {
                return;
              }
              candidateRootSets.push(roots);
            };
            const collectFromNodes = (
              nodes: ReadonlySet<Step<string>>,
              fromStopNodes: boolean,
            ) => {
              for (const u of nodes) {
                if (
                  u === from ||
                  blockedTargets.has(u) ||
                  extraExcludedSteps?.has(u)
                ) {
                  continue;
                }
                const uEntry = graph.get(u);
                if (!uEntry) continue;
                if (uEntry.directContexts) {
                  for (const dc of uEntry.directContexts) {
                    addCandidateRoots(
                      dc.roots,
                      Boolean(dc.ambiguous),
                      fromStopNodes,
                    );
                  }
                }
                if (uEntry.propagatedDirect) {
                  for (const dc of uEntry.propagatedDirect) {
                    addCandidateRoots(
                      dc.roots,
                      Boolean(dc.ambiguous),
                      fromStopNodes,
                    );
                  }
                }
                if (uEntry.uncondTriggerRoots) {
                  for (const dc of uEntry.uncondTriggerRoots) {
                    addCandidateRoots(
                      dc.roots,
                      Boolean(dc.ambiguous),
                      fromStopNodes,
                    );
                  }
                }
              }
            };
            collectFromNodes(causalStopNodesAll, true);
            collectFromNodes(reachesSender, false);
            if (candidateRootSets.length === 0) return false;

            const testExcluded = new Set<Step<string>>([from]);
            if (extraExcludedSteps) {
              for (const s of extraExcludedSteps) testExcluded.add(s);
            }
            for (const w of blockedTargets) testExcluded.add(w);
            for (const w of avoidCycle) {
              if (reachesFromAvoidingSender.has(w) && !reachesSender.has(w)) {
                testExcluded.add(w);
              }
            }
            // verify `sender` still delivers `cond` to `from` without
            // `blockedTargets` (or `blockedTargets`-rooted edges), so
            // `rootsKillTo` cannot vacuously succeed when `blockedTargets`
            // supplies an uncovered `sender -> from` slice
            const blockedNonFromRoots = new Set<Step<string>>();
            for (const r of blockedTargets) {
              if (r !== from) blockedNonFromRoots.add(r);
            }
            if (extraExcludedSteps) {
              for (const r of extraExcludedSteps) {
                if (r !== from) blockedNonFromRoots.add(r);
              }
            }
            const { sim: baselineSim } = runRealEdgesCleanSim(
              testExcluded,
              excludedCondEdges,
              true,
              {
                sharedRoots: blockedNonFromRoots,
                keepFrom: from,
                skipFromDirectToExprs: verifiedExternalToExprs,
                skipDirectBranch: shouldSkipCyclicBranch,
                preserveSeedStepSources: true,
                recordKeepFromStepBranches: true,
              },
            );
            const baselineSenderToBranches: Condition[] = [];
            for (
              const { cond: br, senders: brSenders } of baselineSim
                .keepFromStepBranches()
            ) {
              if (brSenders.has(sender) && hasLiveToSource(br)) {
                baselineSenderToBranches.push(br);
              }
            }
            if (
              baselineSenderToBranches.length === 0 ||
              !coversCondition(baselineSenderToBranches, cond)
            ) {
              return false;
            }
            const rootsKillTo = (
              blockedRootSets: readonly ReadonlySet<Step<string>>[],
            ): boolean => {
              // check with all of `avoidCycle` excluded so no cycle member in
              // `avoidCycle \ reachesFromAvoidingSender` can absorb a remaining
              // root's `from -> to`
              const { sim: simAllAvoid } = runRealEdgesCleanSim(
                avoidCycle,
                excludedCondEdges,
                false,
                {
                  sharedRoots: new Set(),
                  blockedRootSets,
                  keepFrom: from,
                  skipFromDirectToExprs: verifiedExternalToExprs,
                  skipDirectBranch: shouldSkipCyclicBranch,
                },
              );
              if (simAllAvoid.liveSourcesOf(from).has(to)) return false;

              // also check with `avoidCycle \ reachesFromAvoidingSender` kept
              // active and step sources preserved, so an independent injector
              // above `sender` is still detected without being absorbed by
              // cycle members
              const { sim: simKeepInjectors } = runRealEdgesCleanSim(
                testExcluded,
                excludedCondEdges,
                true,
                {
                  sharedRoots: new Set(),
                  blockedRootSets,
                  keepFrom: from,
                  skipFromDirectToExprs: verifiedExternalToExprs,
                  preserveSeedStepSources: true,
                },
              );
              return !simKeepInjectors.liveSourcesOf(from).has(to);
            };
            const rootsFireToWithoutAbsorbers = (
              roots: ReadonlySet<Step<string>>,
            ): boolean => {
              const { sim: rawRootSim } = runRealEdgesCleanSim(
                testExcluded,
                excludedCondEdges,
                false,
                {
                  sharedRoots: new Set(),
                  keepFrom: from,
                  onlyRoots: roots,
                  keepFromExtraContexts,
                  skipDirectBranch: shouldSkipCyclicBranch,
                },
              );
              return rawRootSim.liveSourcesOf(from).has(to);
            };

            const fullyAbsorbing: ReadonlySet<Step<string>>[] = [];
            const selfAbsorbingSplit: ReadonlySet<Step<string>>[] = [];
            const unsafe: ReadonlySet<Step<string>>[] = [];
            for (const roots of candidateRootSets) {
              if (ambiguousRootSets.some((a) => sameStepSet(a, roots))) {
                unsafe.push(roots);
                continue;
              }
              const rootSim = runOnlyRootsSim(roots);
              if (
                !keepsToLive(rootSim.simEntries.get(from), cond, rootExcluded)
              ) {
                fullyAbsorbing.push(roots);
              } else if (!rootSim.liveSourcesOf(from).has(to)) {
                if (rootsFireToWithoutAbsorbers(roots)) {
                  selfAbsorbingSplit.push(roots);
                }
              } else {
                unsafe.push(roots);
              }
            }

            // never allow a safe root set whose roots overlap an unsafe root
            // set to silence that unsafe root set, nor a disjunctive multi-root
            // superset containing a non-safe strict subset from `stopRootSets`
            const unsafeRoots = new Set<Step<string>>();
            for (const uRoots of unsafe) {
              for (const r of uRoots) unsafeRoots.add(r);
            }
            const hasUnsafeOverlap = (
              roots: ReadonlySet<Step<string>>,
            ): boolean => {
              for (const r of roots) {
                if (unsafeRoots.has(r)) return true;
              }
              return false;
            };
            const safeSets = [...fullyAbsorbing, ...selfAbsorbingSplit];
            const hasNonSafeStrictSubset = (
              roots: ReadonlySet<Step<string>>,
            ): boolean => {
              if (roots.size <= 1) return false;
              for (const sub of stopRootSets) {
                if (
                  sub.size < roots.size &&
                  isStepSetSubset(sub, roots) &&
                  !safeSets.some((s) => sameStepSet(s, sub))
                ) {
                  return true;
                }
              }
              return false;
            };
            const unionOf = (
              sets: readonly ReadonlySet<Step<string>>[],
            ): Set<Step<string>> => {
              const out = new Set<Step<string>>();
              for (const s of sets) {
                for (const r of s) out.add(r);
              }
              return out;
            };

            const cleanFull = fullyAbsorbing.filter(
              (r) => !hasUnsafeOverlap(r) && !hasNonSafeStrictSubset(r),
            );
            if (cleanFull.length > 0 && rootsKillTo(cleanFull)) {
              return true;
            }

            const cleanSplit = selfAbsorbingSplit.filter(
              (r) => !hasUnsafeOverlap(r) && !hasNonSafeStrictSubset(r),
            );
            if (cleanSplit.length > 0) {
              const accountedSets = [...cleanFull, ...cleanSplit];
              // restrict `avoidCycle ∩ reachesFromAvoidingSender` strictly to
              // the kept `cleanSplit` root(s) so neither unrelated external
              // absorbers nor in-scope nodes feeding an absorbing arm can hide
              // an unabsorbed injector borrowing a `cleanSplit` edge, while
              // leaving borrowing injectors on `stopNodes` un-blocked
              const absorberArmSteps = new Set<Step<string>>();
              for (const w of avoidCycle) {
                if (
                  w !== from &&
                  w !== sender &&
                  !blockedTargets.has(w) &&
                  reachesFromAvoidingSender.has(w) &&
                  !reachesSender.has(w)
                ) {
                  absorberArmSteps.add(w);
                }
              }
              const remainingSplitAbsorbs = (
                blockedSets: readonly ReadonlySet<Step<string>>[],
                keptAbsorberRoots: ReadonlySet<Step<string>>,
              ): boolean => {
                // exclude unrelated `avoidCycle` spoilers (not reached by
                // `keptAbsorberRoots`) while keeping pruned/narrower
                // `cleanSplit` nodes reached by `keptAbsorberRoots` active so
                // Phase-2 borrowers on them are not silenced; also verify every
                // `to`-bearing branch delivered to `from` is absorbed strictly
                // by `keptAbsorberRoots` plus non-`avoidCycle` paths so a
                // cycle-member spoiler touched narrowly by `keptAbsorberRoots`
                // cannot absorb an unrelated borrower
                const keptSim = runOnlyRootsSim(keptAbsorberRoots);
                const keptEntry = keptSim.simEntries.get(from);
                const remExcludedNoSpoiler = new Set<Step<string>>(
                  rootExcluded,
                );
                for (const w of avoidCycle) {
                  const wEntry = keptSim.simEntries.get(w);
                  const reachedByKept = Boolean(
                    wEntry &&
                      (wEntry.hasUnconditionalContext ||
                        wEntry.contexts.length > 0),
                  );
                  if (
                    !reachedByKept &&
                    (!reachesFromAvoidingSender.has(w) || reachesSender.has(w))
                  ) {
                    remExcludedNoSpoiler.add(w);
                  }
                }
                let allowedWithNoCycleEntry: GraphEntry | undefined;
                const getAllowedWithNoCycleEntry = (): GraphEntry => {
                  const { sim: noCycleBlockedSim } = runRealEdgesCleanSim(
                    avoidCycle,
                    excludedCondEdges,
                    false,
                    {
                      sharedRoots: new Set(),
                      blockedRootSets: blockedSets,
                      keepFrom: from,
                      skipFromDirectToExprs: verifiedExternalToExprs,
                      skipDirectBranch: shouldSkipCyclicBranch,
                    },
                  );
                  const noCycleEntry = noCycleBlockedSim.simEntries.get(from);
                  if (
                    keptEntry?.hasUnconditionalContext ||
                    noCycleEntry?.hasUnconditionalContext
                  ) {
                    return {
                      deps: keptEntry?.deps ?? noCycleEntry?.deps ?? new Set(),
                      depEdgeConditions: keptEntry?.depEdgeConditions ??
                        noCycleEntry?.depEdgeConditions ??
                        new Map(),
                      afterDeps: new Set(),
                      contexts: [],
                      hasUnconditionalContext: true,
                    };
                  }
                  const contexts: ConditionLike[] = [];
                  for (const ctx of keptEntry?.contexts ?? []) {
                    for (
                      const b of splitPropagatedOrBranches(toCondition(ctx))
                    ) {
                      if (!isOnlyFromExcludedPhase1Sender(b, rootExcluded)) {
                        contexts.push(b);
                      }
                    }
                  }
                  for (const ctx of noCycleEntry?.contexts ?? []) {
                    for (
                      const b of splitPropagatedOrBranches(toCondition(ctx))
                    ) {
                      if (!isOnlyFromExcludedPhase1Sender(b, avoidCycle)) {
                        contexts.push(b);
                      }
                    }
                  }
                  return {
                    deps: keptEntry?.deps ?? noCycleEntry?.deps ?? new Set(),
                    depEdgeConditions: keptEntry?.depEdgeConditions ??
                      noCycleEntry?.depEdgeConditions ??
                      new Map(),
                    afterDeps: new Set(),
                    contexts,
                  };
                };
                for (const excl of [rootExcluded, remExcludedNoSpoiler]) {
                  const { sim: remSim } = runRealEdgesCleanSim(
                    excl,
                    excludedCondEdges,
                    false,
                    {
                      sharedRoots: new Set(),
                      blockedRootSets: blockedSets,
                      restrictSteps: absorberArmSteps,
                      restrictStepsOnlyRoots: keptAbsorberRoots,
                      keepFrom: from,
                      skipFromDirectToExprs: verifiedExternalToExprs,
                      skipDirectBranch: shouldSkipCyclicBranch,
                      recordKeepFromStepBranches: true,
                    },
                  );
                  if (remSim.liveSourcesOf(from).has(to)) return false;
                  for (
                    const { cond: branch } of remSim.keepFromStepBranches()
                  ) {
                    if (!hasLiveToSource(branch)) continue;
                    if (!keepsToLive(keptEntry, branch, rootExcluded)) continue;
                    allowedWithNoCycleEntry ??= getAllowedWithNoCycleEntry();
                    if (
                      keepsToLive(allowedWithNoCycleEntry, branch, rootExcluded)
                    ) {
                      return false;
                    }
                  }
                }
                return true;
              };
              const otherAccountedFor = (
                keep: ReadonlySet<Step<string>>,
              ): ReadonlySet<Step<string>>[] =>
                accountedSets.filter((s) => !isStepSetSubset(s, keep));

              if (
                cleanFull.length > 0 &&
                rootsKillTo(accountedSets) &&
                !runOnlyRootsSim(unionOf(cleanSplit)).liveSourcesOf(from).has(
                  to,
                ) &&
                remainingSplitAbsorbs(cleanFull, unionOf(cleanSplit)) &&
                cleanSplit.every((s) =>
                  remainingSplitAbsorbs(otherAccountedFor(s), s)
                )
              ) {
                return true;
              }
              if (
                cleanFull.length === 0 &&
                cleanSplit.length >= 2 &&
                rootsKillTo(accountedSets) &&
                !testExternalRootSet(unionOf(cleanSplit), cond) &&
                cleanSplit.every((s) =>
                  remainingSplitAbsorbs(otherAccountedFor(s), s)
                )
              ) {
                return true;
              }
            }

            // conjunctive multi-root necessity: every root set in `necessary`
            // individually kills `from -> to` when removed, so all of them must
            // execute whenever `from -> to` fires
            const necessary = stopRootSets.filter(
              (r) =>
                !hasUnsafeOverlap(r) &&
                !hasNonSafeStrictSubset(r) &&
                rootsKillTo([r]),
            );
            if (
              necessary.length >= 2 &&
              !testExternalRootSet(unionOf(necessary), cond)
            ) {
              return true;
            }
            return false;
          };
          if (!isAbsorbedBySharedRoots()) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function findMatchingCombination(
  pool: readonly number[],
  size: number,
  budget: { remaining: number },
  onCombo: (combo: readonly number[]) => boolean,
): number[] | undefined {
  const current: number[] = [];
  const dfs = (start: number): boolean => {
    if (current.length === size) {
      if (budget.remaining <= 0) return false;
      return onCombo(current);
    }
    const need = size - current.length;
    for (let i = start; i <= pool.length - need; i++) {
      if (budget.remaining <= 0) return false;
      current.push(pool[i]);
      if (dfs(i + 1)) return true;
      current.pop();
    }
    return false;
  };
  return dfs(0) ? current : undefined;
}

interface DirectSeedConfig {
  sharedRoots: ReadonlySet<Step<string>>;
  /** Multi-root sets to block via subset match (`blocked ⊆ dc.roots`) without silencing sibling sets sharing one root. */
  blockedRootSets?: readonly ReadonlySet<Step<string>>[];
  /** Steps whose seeding, incoming edges, and Phase-2 widening are restricted to `restrictStepsOnlyRoots`. */
  restrictSteps?: ReadonlySet<Step<string>>;
  restrictStepsOnlyRoots?: ReadonlySet<Step<string>>;
  keepFrom: Step<string>;
  /** Restricts seeded direct contexts and dependsOn edges to non-empty subsets of these roots. */
  onlyRoots?: ReadonlySet<Step<string>>;
  /** Additional non-cycle direct contexts retained on `keepFrom`. */
  keepFromExtraContexts?: readonly {
    cond: ConditionLike;
    fromLeaf?: boolean;
  }[];
  /** Verified external `to`-branch expressions to omit when seeding `keepFrom`. */
  skipFromDirectToExprs?: ReadonlySet<string>;
  /** Omits specific `directContexts` / `propagatedDirect` branches on non-`keepFrom` steps (e.g. blocked-target or already-absorbed references). */
  skipDirectBranch?: (step: Step<string>, branch: Condition) => boolean;
  /** Preserves every step-source branch seeded in `directSeed` against later absorption. */
  preserveSeedStepSources?: boolean;
  /** Records step-source branches delivered to `keepFrom` without altering `liveSourcesOf`. */
  recordKeepFromStepBranches?: boolean;
}

function runDeadEdgeCleanSim(
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  excludedSteps: ReadonlySet<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedCondEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  preserveCycleContexts = false,
  directSeed?: DirectSeedConfig,
): {
  sim: DependsOnSim;
  firedCondEdges: Map<Step<string>, Map<Step<string>, FiredSimTarget>>;
} {
  let localExcluded = excludedCondEdges
    ? clonePinMap(excludedCondEdges)
    : undefined;
  while (true) {
    const sim = createDependsOnSim(
      scope,
      graph,
      propagatedToNode,
      excludedSteps,
      forcedDropped,
      directSeed,
    );
    sim.drainDependsOn();
    if (preserveCycleContexts) {
      sim.setPreventCycleContextAbsorption(true);
    }
    const firedCondEdges = runFullSccRounds(
      scope,
      sim,
      excludedSteps,
      forcedDropped,
      localExcluded,
    );
    const deadInner: StepEdge[] = [];
    for (const [u, uByTo] of firedCondEdges) {
      const uLive = sim.liveSourcesOf(u);
      for (const v of uByTo.keys()) {
        if (!uLive.has(v) && !localExcluded?.get(u)?.has(v)) {
          deadInner.push({ from: u, to: v });
        }
      }
    }
    if (deadInner.length === 0) {
      return { sim, firedCondEdges };
    }
    localExcluded ??= new Map();
    for (
      const edge of filterUntaintedDeadEdges(deadInner, sim, firedCondEdges)
    ) {
      addPin(localExcluded, edge);
    }
  }
}

function causalStopNodes(
  from: Step<string>,
  sender: Step<string>,
  senderNeed: Condition,
  blockedTargets: ReadonlySet<Step<string>>,
  excludedSteps: ReadonlySet<Step<string>>,
  sim: DependsOnSim,
  cleanSim: DependsOnSim,
  cleanFiredCondEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
  cleanExcludesBlocked: boolean,
  fwdAdj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  revAdj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  graph: Map<Step<string>, GraphEntry>,
  forcedDropped?: ReadonlySet<Step<string>>,
): Set<Step<string>> {
  const visited = new Set<Step<string>>();
  if (blockedTargets.has(sender)) return visited;
  visited.add(sender);
  const needCond = propagatableCondition(senderNeed);
  if (needCond == null || isDeadCondition(needCond)) return visited;
  const initNeed = toCondition(needCond);

  // reject contexts that reference from's cycle targets (blockedTargets \ from)
  // while permitting a true diamond ancestor to reference `from` itself
  // alongside `sender` (e.g. KC -> {KA -> KD, KD} or A.dependsOn(C) with d.d)
  const hasBlockedTargetSource = (ctx: ConditionLike): boolean => {
    const c = toCondition(ctx);
    for (const s of c.sources) {
      if (!isStepSource(s)) continue;
      const step = stepOfSource(s);
      if (
        step !== from &&
        blockedTargets.has(step) &&
        !isDeadStepSource(s, forcedDropped)
      ) {
        return true;
      }
    }
    return false;
  };

  const stripBlockedBranches = (cond: Condition): Condition | undefined => {
    if (isDeadCondition(cond) || isContradictoryCondition(cond)) {
      return undefined;
    }
    if (!hasBlockedTargetSource(cond)) return cond;
    if (!hasWrapperOnlySources(cond, "||")) {
      const orTerms = cond[internal.flattenOr]();
      if (orTerms.length > 1) {
        const kept: Condition[] = [];
        for (const t of orTerms) {
          const sub = stripBlockedBranches(t);
          if (sub != null && !isDeadCondition(sub)) kept.push(sub);
        }
        if (kept.length === 0) return undefined;
        return orConditions(deduplicateConditions(kept));
      }
    }
    if (!hasWrapperOnlySources(cond, "&&")) {
      const andTerms = cond[internal.flattenAnd]();
      if (andTerms.length > 1) {
        const kept: Condition[] = [];
        for (const t of andTerms) {
          const sub = stripBlockedBranches(t);
          if (sub == null || isDeadCondition(sub)) return undefined;
          kept.push(sub);
        }
        let conj = kept[0];
        for (let i = 1; i < kept.length; i++) {
          conj = conj.and(kept[i]);
        }
        conj = deduplicateAndTerms(conj);
        if (isDeadCondition(conj) || isContradictoryCondition(conj)) {
          return undefined;
        }
        return conj;
      }
    }
    return undefined;
  };

  const filterNonBlockedContexts = (
    contexts: readonly ConditionLike[],
  ): Condition[] => {
    const kept: Condition[] = [];
    for (const ctx of contexts) {
      const stripped = stripBlockedBranches(toCondition(ctx));
      if (stripped != null) kept.push(stripped);
    }
    return kept;
  };

  const propagatableOfContexts = (
    step: Step<string>,
    baseEntry: GraphEntry,
    contexts: readonly ConditionLike[],
    excludeBlocked: boolean,
    splitForForwarding = false,
  ): Condition[] => {
    if (isDeadCondition(step.config.if)) return [];
    if (baseEntry.hasUnconditionalContext) {
      if (excludeBlocked) {
        const eff = effectiveConditionOf(step, baseEntry);
        if (eff != null && hasBlockedTargetSource(eff)) {
          const cleanEff = stripBlockedBranches(eff);
          if (cleanEff == null) return [];
          const prop = propagatableCondition(cleanEff);
          return prop != null &&
              !isDeadCondition(prop) &&
              !isContradictoryCondition(prop)
            ? [toCondition(prop)]
            : [];
        }
        if (eff != null && isContradictoryCondition(eff)) return [];
      }
      const cfg = propagatableConfigIf(step);
      return [cfg != null ? toCondition(cfg) : conditions.isTrue()];
    }
    const kept = excludeBlocked ? filterNonBlockedContexts(contexts) : contexts;
    if (kept.length === 0) return [];
    const evalGroup = (group: readonly ConditionLike[]): Condition[] => {
      if (splitForForwarding) {
        const simplified = simplifyUnfactoredBranches(group.map(toCondition));
        const out: Condition[] = [];
        for (const branch of simplified) {
          if (isDeadCondition(branch) || isContradictoryCondition(branch)) {
            continue;
          }
          const combined = combineAndConditions(branch, step.config.if);
          if (
            combined == null ||
            isDeadCondition(combined) ||
            isContradictoryCondition(combined)
          ) {
            continue;
          }
          let eff: Condition | undefined = toCondition(combined);
          if (excludeBlocked && hasBlockedTargetSource(eff)) {
            eff = stripBlockedBranches(eff);
            if (
              eff == null ||
              isDeadCondition(eff) ||
              isContradictoryCondition(eff)
            ) {
              continue;
            }
          }
          const prop = propagatableCondition(eff);
          if (
            prop != null &&
            !isDeadCondition(prop) &&
            !isContradictoryCondition(prop)
          ) {
            out.push(toCondition(prop));
          }
        }
        return out;
      }
      let eff = effectiveConditionOf(step, {
        ...baseEntry,
        contexts: [...group],
      });
      if (
        eff == null ||
        isDeadCondition(eff) ||
        isContradictoryCondition(eff)
      ) {
        return [];
      }
      if (excludeBlocked && hasBlockedTargetSource(eff)) {
        eff = stripBlockedBranches(eff);
        if (
          eff == null ||
          isDeadCondition(eff) ||
          isContradictoryCondition(eff)
        ) {
          return [];
        }
      }
      const prop = propagatableCondition(eff);
      return prop != null &&
          !isDeadCondition(prop) &&
          !isContradictoryCondition(prop)
        ? [toCondition(prop)]
        : [];
    };
    if (splitForForwarding && !stepConfigHasStatus(step)) {
      const nonStatus: ConditionLike[] = [];
      const withStatus: ConditionLike[] = [];
      for (const c of kept) {
        if (containsStatusCheck(toCondition(c))) withStatus.push(c);
        else nonStatus.push(c);
      }
      if (nonStatus.length > 0 && withStatus.length > 0) {
        return [...evalGroup(nonStatus), ...evalGroup(withStatus)];
      }
    }
    return evalGroup(kept);
  };

  // compute `step`'s own direct/external Phase-1 contexts (excluding in-scope
  // `dependsOn` parent deliveries, `excludedSteps`, other `blockedTargets`
  // roots, and branches referencing `blockedTargets \ {from}`)
  const selfPhase1Contexts = (
    step: Step<string>,
    baseEntry: GraphEntry,
  ): Condition[] => {
    const dcs = baseEntry.directContexts;
    if (!dcs || dcs.length === 0) return [];
    let hasDirectUncond = false;
    const directConds: ConditionLike[] = [];
    for (const dc of dcs) {
      let blockedRoot = false;
      for (const r of dc.roots) {
        if (
          excludedSteps.has(r) ||
          (r !== from && r !== step && blockedTargets.has(r))
        ) {
          blockedRoot = true;
          break;
        }
      }
      if (blockedRoot) continue;
      if (dc.cond == null) {
        hasDirectUncond = true;
      } else {
        for (const branch of splitPropagatedOrBranches(toCondition(dc.cond))) {
          directConds.push(branch);
        }
      }
    }
    if (!hasDirectUncond && directConds.length === 0) return [];
    return propagatableOfContexts(
      step,
      {
        ...baseEntry,
        contexts: directConds,
        hasUnconditionalContext: hasDirectUncond,
      },
      directConds,
      true,
      true,
    );
  };

  const phase1PropCache = new Map<Step<string>, Condition[]>();
  const phase1Propagatable = (
    step: Step<string>,
    excludeBlocked: boolean,
  ): Condition[] => {
    if (!excludeBlocked) {
      const baseEntry = graph.get(step);
      if (!baseEntry) return [];
      const p1Ctxs = sim.phase1ContextsOf(step) ?? [];
      return propagatableOfContexts(step, baseEntry, p1Ctxs, false, false);
    }
    let cached = phase1PropCache.get(step);
    if (cached) return cached;
    const baseEntry = graph.get(step);
    if (!baseEntry) {
      cached = [];
    } else {
      const p1Ctxs = sim.phase1ContextsOf(step) ?? [];
      cached = propagatableOfContexts(step, baseEntry, p1Ctxs, true, true);
    }
    phase1PropCache.set(step, cached);
    return cached;
  };

  const predPropCache = new Map<Step<string>, Condition[]>();
  const predPropagatable = (step: Step<string>): Condition[] => {
    let cached = predPropCache.get(step);
    if (cached) return cached;
    const predSim = cleanSim.simEntries.get(step);
    cached = predSim
      ? propagatableOfContexts(step, predSim, predSim.contexts, true, true)
      : [];
    predPropCache.set(step, cached);
    return cached;
  };

  const cleanCondEdgeForwarded = (
    pred: Step<string>,
    cur: Step<string>,
    predSim: GraphEntry,
  ): {
    forwarded: Condition[];
    predProp?: Condition;
    edgeConds?: DepEdgeCondList;
  } => {
    if (!cleanFiredCondEdges.get(pred)?.has(cur)) return { forwarded: [] };
    if (isDeadCondition(pred.config.if)) return { forwarded: [] };
    let eff = predSim.hasUnconditionalContext
      ? effectiveConditionOf(pred, predSim)
      : (() => {
        const kept = filterNonBlockedContexts(predSim.contexts);
        return kept.length > 0
          ? effectiveConditionOf(pred, { ...predSim, contexts: kept })
          : undefined;
      })();
    if (eff != null && hasBlockedTargetSource(eff)) {
      eff = stripBlockedBranches(eff);
    }
    if (
      eff == null ||
      isAlwaysFalse(eff) ||
      isAlwaysTrue(eff) ||
      isContradictoryCondition(eff)
    ) {
      return { forwarded: [] };
    }
    const depProp = propagatableCondition(eff);
    if (
      depProp == null ||
      isDeadCondition(depProp) ||
      isContradictoryCondition(depProp)
    ) {
      return { forwarded: [] };
    }
    const depCtx = toCondition(depProp);
    const out: Condition[] = [];
    let edgeConds: DepEdgeConds | undefined;
    for (const source of eff.sources) {
      if (
        !isStepSource(source) ||
        stepOfSource(source) !== cur ||
        isDeadStepSource(source, forcedDropped)
      ) {
        continue;
      }
      let edgeCond: Condition | undefined;
      if (source instanceof StepRef && source.condition != null) {
        edgeCond = stripBlockedBranches(toCondition(source.condition));
        if (edgeCond == null) continue;
      }
      const targetCond = edgeCond != null
        ? combineAndConditions(depCtx, edgeCond)
        : depCtx;
      if (
        targetCond == null ||
        isDeadCondition(targetCond) ||
        isContradictoryCondition(targetCond)
      ) {
        continue;
      }
      const prop = propagatableCondition(targetCond);
      if (
        prop != null &&
        !isDeadCondition(prop) &&
        !isContradictoryCondition(prop)
      ) {
        out.push(toCondition(prop));
        edgeConds = mergeDepEdgeConds(edgeConds, edgeCond).next;
      }
    }
    return {
      forwarded: out,
      predProp: out.length > 0 ? depCtx : undefined,
      edgeConds: edgeConds?.live,
    };
  };

  const forwardedDownDepEdge = (
    baseProps: readonly Condition[],
    edgeConds: DepEdgeCondList | undefined,
  ): Condition[] => {
    if (baseProps.length === 0) return [];
    if (edgeConds == null) return [...baseProps];
    const out: Condition[] = [];
    for (const base of baseProps) {
      for (const ec of edgeConds) {
        if (ec == null) {
          out.push(base);
          continue;
        }
        const cleanEc = stripBlockedBranches(toCondition(ec));
        if (cleanEc == null) continue;
        const combined = combineAndConditions(base, cleanEc);
        if (
          combined == null ||
          isDeadCondition(combined) ||
          isContradictoryCondition(combined)
        ) {
          continue;
        }
        const prop = propagatableCondition(combined);
        if (
          prop != null &&
          !isDeadCondition(prop) &&
          !isContradictoryCondition(prop)
        ) {
          out.push(toCondition(prop));
        }
      }
    }
    return out;
  };

  const seenNeeds = new Map<Step<string>, Set<string>>();
  const queue: { step: Step<string>; need: Condition }[] = [];
  const enqueue = (step: Step<string>, need: Condition) => {
    if (excludedSteps.has(step)) return;
    visited.add(step);
    const expr = need.toExpression();
    let set = seenNeeds.get(step);
    if (!set) {
      set = new Set();
      seenNeeds.set(step, set);
    }
    if (!set.has(expr)) {
      set.add(expr);
      queue.push({ step, need });
    }
  };
  enqueue(sender, initNeed);

  for (let i = 0; i < queue.length; i++) {
    const { step: cur, need: curNeed } = queue[i];
    const preds = revAdj.get(cur);
    if (!preds || preds.size === 0) continue;
    const curCfgRaw = propagatableConfigIf(cur);
    const curCfg = curCfgRaw != null && !isDeadCondition(curCfgRaw)
      ? toCondition(curCfgRaw)
      : undefined;
    const curCfgHasStatus = curCfg != null && containsStatusCheck(curCfg);
    // when cleanSim keeps blockedTargets active (sender relies on a
    // blockedTarget to cover senderNeed), restrict Phase-1-covered nodes to
    // Phase-1 dependsOn edges so a blockedTarget cannot widen unrelated
    // predecessors in Phase 2
    const phase1Only = !cleanExcludesBlocked &&
      coversCondition(
        phase1Propagatable(cur, false),
        curNeed,
        undefined,
        undefined,
        undefined,
        !curCfgHasStatus,
      );
    const candidates: {
      pred: Step<string>;
      forwarded: Condition[];
      predProps: Condition[];
      forwardFromPred: (props: readonly Condition[]) => Condition[];
    }[] = [];

    for (const pred of preds) {
      if (pred === cur || excludedSteps.has(pred)) continue;
      if (
        blockedTargets.has(pred) &&
        reachableAvoiding(pred, visited, fwdAdj).has(from)
      ) {
        continue;
      }
      let forwarded: Condition[];
      let predProps: Condition[];
      let forwardFromPred: (props: readonly Condition[]) => Condition[];
      if (phase1Only) {
        const predBase = graph.get(pred);
        if (!predBase || !predBase.deps.has(cur)) continue;
        predProps = phase1Propagatable(pred, true);
        const depEdgeConds = predBase.depEdgeConditions.get(cur)?.live;
        forwardFromPred = (props) => forwardedDownDepEdge(props, depEdgeConds);
        forwarded = forwardFromPred(predProps);
      } else {
        const predSim = cleanSim.simEntries.get(pred);
        if (!predSim) continue;
        forwarded = [];
        predProps = predPropagatable(pred);
        const hasDepEdge = predSim.deps.has(cur);
        const depEdgeConds = hasDepEdge
          ? predSim.depEdgeConditions.get(cur)?.live
          : undefined;
        if (hasDepEdge) {
          forwarded.push(...forwardedDownDepEdge(predProps, depEdgeConds));
        }
        const condEdge = cleanCondEdgeForwarded(pred, cur, predSim);
        forwarded.push(...condEdge.forwarded);
        if (predProps.length === 0 && condEdge.predProp != null) {
          predProps = [condEdge.predProp];
        }
        const condEdgeConds = condEdge.edgeConds;
        forwardFromPred = (props) => {
          const out: Condition[] = [];
          if (hasDepEdge) {
            out.push(...forwardedDownDepEdge(props, depEdgeConds));
          }
          if (condEdgeConds !== undefined) {
            out.push(...forwardedDownDepEdge(props, condEdgeConds));
          }
          return out;
        };
      }
      if (forwarded.length === 0) continue;
      candidates.push({ pred, forwarded, predProps, forwardFromPred });
    }
    if (candidates.length === 0) continue;

    const curBase = graph.get(cur);
    const curSelfPhase1 = curBase ? selfPhase1Contexts(cur, curBase) : [];
    const extraAbsorptionNonStatus = containsStatusCheck(curNeed)
      ? collectAbsorptionNonStatus([
        ...curSelfPhase1,
        ...candidates.flatMap((c) => c.forwarded),
      ])
      : undefined;
    const cfgAbsorption = extraAbsorptionNonStatus && curCfgHasStatus
      ? collectAbsorptionNonStatus(
        extraAbsorptionNonStatus.flatMap((c) => {
          const comb = combineAndConditions(c, curCfg);
          return comb != null && !isDeadCondition(comb)
            ? [toCondition(comb)]
            : [];
        }),
      )
      : extraAbsorptionNonStatus;

    const covering: { pred: Step<string>; nextNeed: Condition }[] = [];
    const contributing: {
      pred: Step<string>;
      forwarded: Condition[];
      predProps: Condition[];
      forwardFromPred: (props: readonly Condition[]) => Condition[];
      key: string;
    }[] = [];
    const allForwarded: Condition[] = [];
    const groupSourceIds = new Map<ExpressionSource, number>();
    const groupUniqueCounter = { next: 0 };

    const postAbsorption = cfgAbsorption ?? extraAbsorptionNonStatus;
    let cfgStatusBranches: Condition[] | undefined;
    let cfgStatusBranchesComputed = false;
    const pushSplitDirect = (
      out: Condition[],
      cond: ConditionLike | undefined,
    ) => {
      if (cond == null || isDeadCondition(cond)) return;
      for (const b of splitDistributedStatusBranches(toCondition(cond))) {
        const d = deduplicateAndTerms(b);
        if (
          !isDeadCondition(d) &&
          !isContradictoryCondition(d) &&
          !hasNonStatusDisjunct(d)
        ) {
          out.push(d);
        }
      }
    };
    const directStatusFrom = (
      fwd: readonly Condition[],
    ): {
      fwd: readonly Condition[];
      unsubsumedDirect: Condition[];
      rawDirectStatus: Condition[];
      postNonStatus: Condition[];
      pairedPostNonStatus: Condition[];
    } | undefined => {
      if (fwd.length === 0) return undefined;
      if (!cfgStatusBranchesComputed) {
        cfgStatusBranchesComputed = true;
        cfgStatusBranches = curCfg != null && containsStatusCheck(curCfg)
          ? splitDistributedStatusBranches(curCfg)
            .map(deduplicateAndTerms)
            .filter(
              (b) =>
                !isDeadCondition(b) &&
                !isContradictoryCondition(b) &&
                !hasNonStatusDisjunct(b),
            )
          : undefined;
      }
      const preStatus: Condition[] = [];
      const preNonStatus: Condition[] = [];
      const postNonStatus: Condition[] = [];
      const pairedPostNonStatus: Condition[] = [];
      for (const f of fwd) {
        const fPreStatus: Condition[] = [];
        const fPreNonStatus: Condition[] = [];
        for (const b of splitDistributedStatusBranches(f)) {
          const d = deduplicateAndTerms(b);
          if (isDeadCondition(d) || isContradictoryCondition(d)) {
            continue;
          }
          if (!hasNonStatusDisjunct(d)) {
            preStatus.push(d);
            fPreStatus.push(d);
          } else {
            preNonStatus.push(d);
            fPreNonStatus.push(d);
          }
        }
        const fPostNonStatus: Condition[] = [];
        for (const d of fPreNonStatus) {
          const combined = curCfg != null ? combineAndConditions(d, curCfg) : d;
          if (combined == null || isDeadCondition(combined)) continue;
          const dPostNonStatus: Condition[] = [];
          for (
            const b of splitDistributedStatusBranches(toCondition(combined))
          ) {
            const dedup = deduplicateAndTerms(b);
            if (
              !isDeadCondition(dedup) &&
              !isContradictoryCondition(dedup) &&
              hasNonStatusDisjunct(dedup)
            ) {
              postNonStatus.push(dedup);
              fPostNonStatus.push(dedup);
              dPostNonStatus.push(dedup);
            }
          }
          if (
            dPostNonStatus.length > 0 &&
            cfgStatusBranches &&
            cfgStatusBranches.length > 0
          ) {
            const dCfgStatus: Condition[] = [];
            for (const cs of cfgStatusBranches) {
              pushSplitDirect(dCfgStatus, combineAndConditions(d, cs));
            }
            if (dCfgStatus.length > 0) {
              const abs = postAbsorption && postAbsorption.length > 0
                ? [...postAbsorption, ...dPostNonStatus]
                : dPostNonStatus;
              if (
                filterUnsubsumedStatusBranches(dCfgStatus, dCfgStatus, abs)
                  .statusKept.length > 0
              ) {
                pairedPostNonStatus.push(...dPostNonStatus);
              }
            }
          }
        }
        if (fPostNonStatus.length > 0 && fPreStatus.length > 0) {
          const fLivePre = extraAbsorptionNonStatus &&
              extraAbsorptionNonStatus.length > 0
            ? filterUnsubsumedStatusBranches(
              fPreStatus,
              fPreStatus,
              extraAbsorptionNonStatus,
            ).statusKept
            : fPreStatus;
          const fPostStatus: Condition[] = [];
          for (const d of fLivePre) {
            pushSplitDirect(
              fPostStatus,
              curCfg != null ? combineAndConditions(d, curCfg) : d,
            );
          }
          if (fPostStatus.length > 0) {
            const abs = postAbsorption && postAbsorption.length > 0
              ? [...postAbsorption, ...fPostNonStatus]
              : fPostNonStatus;
            if (
              filterUnsubsumedStatusBranches(fPostStatus, fPostStatus, abs)
                .statusKept.length > 0
            ) {
              pairedPostNonStatus.push(...fPostNonStatus);
            }
          }
        }
      }
      const buildDirectFrom = (
        statusInputs: readonly Condition[],
      ): Condition[] => {
        const out: Condition[] = [];
        for (const d of statusInputs) {
          pushSplitDirect(
            out,
            curCfg != null ? combineAndConditions(d, curCfg) : d,
          );
        }
        if (cfgStatusBranches && cfgStatusBranches.length > 0) {
          for (const d of preNonStatus) {
            for (const cs of cfgStatusBranches) {
              pushSplitDirect(out, combineAndConditions(d, cs));
            }
          }
        }
        return out;
      };
      // filter pre- and post-curCfg raw branches without simplifying so
      // subsumed complementary status branches cannot synthesize
      // `always()` or borrow unabsorbed status from sibling disjuncts
      const livePreStatus = preStatus.length > 0 &&
          extraAbsorptionNonStatus &&
          extraAbsorptionNonStatus.length > 0
        ? filterUnsubsumedStatusBranches(
          preStatus,
          preStatus,
          extraAbsorptionNonStatus,
        ).statusKept
        : preStatus;
      const postCandidates = buildDirectFrom(livePreStatus);
      const unsubsumedDirect = postCandidates.length > 0 &&
          postAbsorption &&
          postAbsorption.length > 0
        ? filterUnsubsumedStatusBranches(
          postCandidates,
          postCandidates,
          postAbsorption,
        ).statusKept
        : postCandidates;
      const rawDirectStatus = buildDirectFrom(preStatus);
      return {
        fwd,
        unsubsumedDirect,
        rawDirectStatus,
        postNonStatus,
        pairedPostNonStatus,
      };
    };

    const buildPredStatusInfo = (
      predProps: readonly Condition[],
      forwardFromPred: (props: readonly Condition[]) => Condition[],
    ): {
      rawDirectStatus: Condition[];
      unsplitMixedStatus: Condition[];
    } | undefined => {
      const predStatusBranches: Condition[] = [];
      for (const f of predProps) {
        if (!containsStatusCheck(f)) continue;
        for (const dist of splitDistributedStatusBranches(f)) {
          const d = deduplicateAndTerms(dist);
          if (
            !isDeadCondition(d) &&
            !isContradictoryCondition(d) &&
            containsStatusCheck(d)
          ) {
            predStatusBranches.push(d);
          }
        }
      }
      if (predStatusBranches.length === 0) return undefined;
      const predFwd = forwardFromPred(predStatusBranches);
      const predDirect = directStatusFrom(predFwd);
      const unsplitMixedStatus: Condition[] = [];
      for (const pf of predFwd) {
        const comb = curCfg != null ? combineAndConditions(pf, curCfg) : pf;
        if (comb == null || isDeadCondition(comb)) continue;
        for (const b of splitDistributedStatusBranches(toCondition(comb))) {
          const d = deduplicateAndTerms(b);
          if (
            !isDeadCondition(d) &&
            !isContradictoryCondition(d) &&
            containsStatusCheck(d) &&
            hasNonStatusDisjunct(d)
          ) {
            unsplitMixedStatus.push(d);
          }
        }
      }
      return {
        rawDirectStatus: predDirect?.rawDirectStatus ?? [],
        unsplitMixedStatus,
      };
    };
    const predStatusCoversPairedPost = (
      info: {
        rawDirectStatus: Condition[];
        unsplitMixedStatus: Condition[];
      } | undefined,
      pairedPost: readonly Condition[],
      branch: Condition,
      restrictToPns = false,
    ): boolean => {
      if (!info) return false;
      const { rawDirectStatus, unsplitMixedStatus } = info;
      if (rawDirectStatus.length === 0 && unsplitMixedStatus.length === 0) {
        return false;
      }
      // distribute status-bearing ORs in `branch` (ignoring wrappers) so
      // sibling disjuncts contradicting `pns` or requiring another status
      // check do not mask a live overlap on `pns`
      const branchDisjuncts = distributeStatusDisjuncts(branch, 256, false)
        .map(deduplicateAndTerms)
        .filter(
          (bd) =>
            !isDeadCondition(bd) &&
            !isContradictoryCondition(bd) &&
            containsStatusCheck(bd),
        );
      if (branchDisjuncts.length === 0) return false;
      for (const pns of pairedPost) {
        for (const bd of branchDisjuncts) {
          const pnsBranch = deduplicateAndTerms(bd.and(pns));
          if (
            isDeadCondition(pnsBranch) ||
            isContradictoryCondition(pnsBranch)
          ) {
            continue;
          }
          for (const u of unsplitMixedStatus) {
            const conj = deduplicateAndTerms(u.and(pnsBranch));
            if (isDeadCondition(conj) || isContradictoryCondition(conj)) {
              continue;
            }
            if (restrictToPns) {
              const uNonStatus = stripStatusForSlice(u);
              if (
                uNonStatus != null &&
                !isDeadCondition(uNonStatus) &&
                !isContradictoryCondition(uNonStatus) &&
                !coversCondition([pns], uNonStatus) &&
                !coversCondition([u], pnsBranch)
              ) {
                continue;
              }
            }
            return true;
          }
          if (
            rawDirectStatus.length > 0 &&
            coversCondition(rawDirectStatus, pnsBranch)
          ) {
            return true;
          }
          for (const s of rawDirectStatus) {
            if (restrictToPns) {
              const sNonStatus = stripStatusForSlice(s);
              if (
                sNonStatus != null &&
                !isDeadCondition(sNonStatus) &&
                !isContradictoryCondition(sNonStatus) &&
                !coversCondition([pns], sNonStatus)
              ) {
                continue;
              }
            }
            const conj = deduplicateAndTerms(s.and(pns));
            if (isDeadCondition(conj) || isContradictoryCondition(conj)) {
              continue;
            }
            const slice = stripStatusForSlice(conj);
            if (
              slice != null &&
              (isDeadCondition(slice) || isContradictoryCondition(slice))
            ) {
              continue;
            }
            const branchSlice = slice != null
              ? deduplicateAndTerms(pnsBranch.and(slice))
              : pnsBranch;
            if (
              isDeadCondition(branchSlice) ||
              isContradictoryCondition(branchSlice)
            ) {
              continue;
            }
            if (coversCondition(rawDirectStatus, branchSlice)) {
              return true;
            }
          }
        }
      }
      return false;
    };

    for (const { pred, forwarded, predProps, forwardFromPred } of candidates) {
      if (
        coversWithConfig(
          forwarded,
          curNeed,
          curCfg,
          extraAbsorptionNonStatus,
          cfgAbsorption,
        )
      ) {
        let predStatusInfo:
          | ReturnType<typeof buildPredStatusInfo>
          | undefined;
        let predStatusInfoComputed = false;
        const getPredStatusInfo = () => {
          if (!predStatusInfoComputed) {
            predStatusInfoComputed = true;
            predStatusInfo = buildPredStatusInfo(predProps, forwardFromPred);
          }
          return predStatusInfo;
        };
        const nextNeed = predProps.length > 0
          ? restrictNeedToForwarded(
            curNeed,
            predProps,
            (props, branch) => {
              const direct = directStatusFrom(forwardFromPred(props));
              if (!direct) return false;
              if (
                direct.unsubsumedDirect.length > 0 &&
                coversCondition(direct.unsubsumedDirect, branch, postAbsorption)
              ) {
                return true;
              }
              // allow a single forwarded/config mixed-status split to cover
              // `branch` via its own paired non-status + unsubsumed status
              // slices only when `pred`'s status branches do not supply status
              // on those non-status slices
              if (
                direct.unsubsumedDirect.length > 0 &&
                direct.pairedPostNonStatus.length > 0 &&
                !predStatusCoversPairedPost(
                  getPredStatusInfo(),
                  direct.pairedPostNonStatus,
                  branch,
                ) &&
                coversCondition(
                  [...direct.unsubsumedDirect, ...direct.pairedPostNonStatus],
                  branch,
                  postAbsorption,
                )
              ) {
                return true;
              }
              // allow explicit raw direct-status matches even when subsumed
              // while keeping `statusSource` empty so synthesized `always()`
              // cannot cover `branch`
              return direct.rawDirectStatus.length > 0 &&
                coversCondition(
                  direct.rawDirectStatus,
                  branch,
                  postAbsorption,
                  [],
                );
            },
            !stepConfigHasStatus(pred),
          )
          : curNeed;
        covering.push({ pred, nextNeed });
      } else {
        const merged = simplifyEncounterOr(
          [...forwarded],
          !(curCfg != null && containsStatusCheck(curCfg)),
        );
        if (merged != null && !isDeadCondition(merged)) {
          contributing.push({
            pred,
            forwarded,
            predProps,
            forwardFromPred,
            key: forwardedGroupKey(
              forwarded,
              groupSourceIds,
              groupUniqueCounter,
            ),
          });
          allForwarded.push(...forwarded);
        }
      }
    }

    if (covering.length > 0) {
      for (const { pred, nextNeed } of covering) {
        enqueue(pred, nextNeed);
      }
    }
    if (contributing.length > 0) {
      const unionForwarded = [...curSelfPhase1, ...allForwarded];
      if (
        coversWithConfig(
          unionForwarded,
          curNeed,
          curCfg,
          extraAbsorptionNonStatus,
          cfgAbsorption,
        )
      ) {
        // group contributors only when their raw `forwarded` sets match in
        // structure and sources (never by post-simplification expression, which
        // can collapse subsumed complementary branches onto explicit `always()`),
        // then include expanded `curSelfPhase1` branches as optional item-less
        // units in the hitting-set search
        const groups: {
          forwarded: Condition[];
          items: typeof contributing;
        }[] = [];
        const groupByKey = new Map<string, (typeof groups)[number]>();
        for (const item of contributing) {
          let g = groupByKey.get(item.key);
          if (!g) {
            g = { forwarded: item.forwarded, items: [] };
            groupByKey.set(item.key, g);
            groups.push(g);
          }
          g.items.push(item);
        }

        const coverUnits: Condition[][] = groups.map((g) => g.forwarded);
        const selfUnits: Condition[] = [];
        const selfIndexByExpr = new Map<string, number>();
        for (const c of curSelfPhase1) {
          const flats = hasWrapperOnlySources(c, "||")
            ? [c]
            : c[internal.flattenOr]();
          for (const flat of flats) {
            for (
              const dist of distributeStatusDisjuncts(
                deduplicateAndTerms(flat),
                256,
                true,
              )
            ) {
              for (const exp of expandOrBranches(dist, 32, true)) {
                const d = deduplicateAndTerms(exp);
                if (isDeadCondition(d)) continue;
                const expr = d.toExpression();
                const existing = selfIndexByExpr.get(expr);
                if (existing !== undefined) {
                  selfUnits[existing] = mergeDuplicateSources(
                    selfUnits[existing],
                    d,
                  );
                } else {
                  selfIndexByExpr.set(expr, selfUnits.length);
                  selfUnits.push(d);
                }
              }
            }
          }
        }
        for (const unit of selfUnits) coverUnits.push([unit]);

        const foundCovers = enumerateMinimalCovers(
          coverUnits.length,
          (indices) => {
            const fwds: Condition[] = [];
            for (const idx of indices) fwds.push(...coverUnits[idx]);
            return fwds.length > 0 &&
              coversWithConfig(
                fwds,
                curNeed,
                curCfg,
                extraAbsorptionNonStatus,
                cfgAbsorption,
              );
          },
        );

        const seenGroupOthers = new Set<string>();
        for (const minCover of foundCovers) {
          for (const gIdx of minCover) {
            if (gIdx >= groups.length) continue;
            const otherIds = minCover.filter((o) => o !== gIdx);
            const pairKey = `${gIdx}:${otherIds.join(",")}`;
            if (seenGroupOthers.has(pairKey)) continue;
            seenGroupOthers.add(pairKey);

            const others = otherIds.flatMap((o) => coverUnits[o]);
            const uncoveredBranches = expandOrBranches(curNeed)
              .map(deduplicateAndTerms)
              .filter(
                (b) =>
                  !isDeadCondition(b) &&
                  !(others.length > 0 &&
                    coversWithConfig(
                      others,
                      b,
                      curCfg,
                      extraAbsorptionNonStatus,
                      cfgAbsorption,
                    )),
              );
            const uncoveredNeed = uncoveredBranches.length > 0
              ? simplifyOrConditions(uncoveredBranches)
              : undefined;
            let splitUncovered:
              | {
                status: Condition[];
                nonStatus: Condition[];
              }
              | undefined;
            const getSplitUncovered = () => {
              if (!splitUncovered) {
                const status: Condition[] = [];
                const nonStatus: Condition[] = [];
                for (const ub of uncoveredBranches) {
                  for (const b of splitDistributedStatusBranches(ub)) {
                    const d = deduplicateAndTerms(b);
                    if (
                      isDeadCondition(d) ||
                      isContradictoryCondition(d) ||
                      (others.length > 0 &&
                        coversWithConfig(
                          others,
                          d,
                          curCfg,
                          extraAbsorptionNonStatus,
                          cfgAbsorption,
                        ))
                    ) {
                      continue;
                    }
                    if (containsStatusCheck(d)) status.push(d);
                    else nonStatus.push(d);
                  }
                }
                splitUncovered = { status, nonStatus };
              }
              return splitUncovered;
            };
            let othersDirect: ReturnType<typeof directStatusFrom> | undefined;
            let othersDirectComputed = false;
            const getOthersDirect = () => {
              if (!othersDirectComputed) {
                othersDirectComputed = true;
                othersDirect = directStatusFrom(others);
              }
              return othersDirect;
            };
            let othersPostAlways: Condition[] | undefined;
            const getOthersPostAlways = (): readonly Condition[] => {
              if (!othersPostAlways) {
                const od = getOthersDirect();
                othersPostAlways = od
                  ? od.postNonStatus.map((d) =>
                    deduplicateAndTerms(d.and(conditions.status.always()))
                  )
                  : [];
              }
              return othersPostAlways;
            };
            const buildCombinedDirect = (
              itemDirect: NonNullable<ReturnType<typeof directStatusFrom>>,
            ): { unsubsumed: Condition[]; raw: Condition[] } => {
              const od = getOthersDirect();
              const othersHasUnsubsumed = Boolean(
                od && od.unsubsumedDirect.length > 0,
              );
              const itemHasUnsubsumed = itemDirect.unsubsumedDirect.length > 0;
              // when either `others` or `item` carries unsubsumed status on
              // `cur`, `others`'s own post-`curCfg` non-status branches cover
              // status slices on `cur` without granting `always()` to `item`'s
              // own non-status branches
              const othersAlways = othersHasUnsubsumed || itemHasUnsubsumed
                ? getOthersPostAlways()
                : [];
              return {
                unsubsumed: itemHasUnsubsumed
                  ? [
                    ...(od?.unsubsumedDirect ?? []),
                    ...othersAlways,
                    ...itemDirect.unsubsumedDirect,
                  ]
                  : [],
                raw: [
                  ...(od?.rawDirectStatus ?? []),
                  ...othersAlways,
                  ...itemDirect.rawDirectStatus,
                ],
              };
            };

            for (const item of groups[gIdx].items) {
              const itemPredHasStatus = item.predProps.some(
                containsStatusCheck,
              );
              let predAbsorptionNonStatus: Condition[] | undefined;
              const getPredAbsorptionNonStatus = () => {
                if (!predAbsorptionNonStatus) {
                  predAbsorptionNonStatus = collectAbsorptionNonStatus(
                    item.predProps,
                  );
                }
                return predAbsorptionNonStatus;
              };
              // check whether `props` itself carries a status disjunct that
              // stays unsubsumed on both `pred` and `cur`, so `item` supplies
              // its own `hasUnabsorbedStatusCover` instead of borrowing from
              // `others`
              const propsHasLivePredStatus = (
                props: readonly Condition[],
                itemDirect: NonNullable<ReturnType<typeof directStatusFrom>>,
              ): boolean => {
                if (
                  itemDirect.unsubsumedDirect.length === 0 ||
                  !props.some(containsStatusCheck)
                ) {
                  return false;
                }
                const propStatusDisjuncts: Condition[] = [];
                for (const p of props) {
                  if (!containsStatusCheck(p)) continue;
                  for (const b of splitDistributedStatusBranches(p)) {
                    const d = deduplicateAndTerms(b);
                    if (
                      !isDeadCondition(d) &&
                      !isContradictoryCondition(d) &&
                      !hasNonStatusDisjunct(d)
                    ) {
                      propStatusDisjuncts.push(d);
                    }
                  }
                }
                if (propStatusDisjuncts.length === 0) return false;
                const predAbs = getPredAbsorptionNonStatus();
                const livePredStatus = predAbs.length > 0
                  ? filterUnsubsumedStatusBranches(
                    propStatusDisjuncts,
                    propStatusDisjuncts,
                    predAbs,
                  ).statusKept
                  : propStatusDisjuncts;
                if (livePredStatus.length === 0) return false;
                const statusPropDirect = directStatusFrom(
                  item.forwardFromPred(livePredStatus),
                );
                return Boolean(
                  statusPropDirect &&
                    statusPropDirect.unsubsumedDirect.length > 0,
                );
              };
              let itemPredStatusInfo:
                | ReturnType<typeof buildPredStatusInfo>
                | undefined;
              let itemPredStatusInfoComputed = false;
              const getItemPredStatusInfo = () => {
                if (!itemPredStatusInfoComputed) {
                  itemPredStatusInfoComputed = true;
                  itemPredStatusInfo = buildPredStatusInfo(
                    item.predProps,
                    item.forwardFromPred,
                  );
                }
                return itemPredStatusInfo;
              };
              const propsCoversWithDirectStatus = (
                props: readonly Condition[],
              ): boolean => {
                const itemDirect = directStatusFrom(
                  item.forwardFromPred(props),
                );
                if (!itemDirect) return false;
                if (
                  !coversWithConfig(
                    [...others, ...itemDirect.fwd],
                    curNeed,
                    curCfg,
                    extraAbsorptionNonStatus,
                    cfgAbsorption,
                  )
                ) {
                  return false;
                }
                const { status, nonStatus } = getSplitUncovered();
                for (const ub of nonStatus) {
                  if (
                    !coversWithConfig(
                      [...others, ...itemDirect.fwd],
                      ub,
                      curCfg,
                      extraAbsorptionNonStatus,
                      cfgAbsorption,
                    )
                  ) {
                    return false;
                  }
                }
                if (status.length === 0) return true;
                if (itemDirect.rawDirectStatus.length === 0) return false;
                if (propsHasLivePredStatus(props, itemDirect)) return true;
                const combined = buildCombinedDirect(itemDirect);
                for (const ub of status) {
                  if (
                    combined.unsubsumed.length > 0 &&
                    coversCondition(combined.unsubsumed, ub, postAbsorption)
                  ) {
                    continue;
                  }
                  // filter paired mixed-status non-status slices per element so
                  // unrelated sibling branches cannot contaminate `pns` or
                  // break monotonicity; allow safe paired slices alongside
                  // `combined.unsubsumed` or explicit `combined.raw`
                  const safePairedPost = combined.unsubsumed.length > 0 &&
                      itemDirect.pairedPostNonStatus.length > 0
                    ? itemDirect.pairedPostNonStatus.filter((pns) =>
                      !predStatusCoversPairedPost(
                        getItemPredStatusInfo(),
                        [pns],
                        ub,
                        true,
                      )
                    )
                    : [];
                  if (
                    safePairedPost.length > 0 &&
                    (coversCondition(
                      [...combined.unsubsumed, ...safePairedPost],
                      ub,
                      postAbsorption,
                    ) ||
                      coversCondition(
                        [
                          ...combined.raw,
                          ...safePairedPost.map((d) =>
                            deduplicateAndTerms(
                              d.and(conditions.status.always()),
                            )
                          ),
                        ],
                        ub,
                        postAbsorption,
                        [],
                      ))
                  ) {
                    continue;
                  }
                  if (!coversCondition(combined.raw, ub, postAbsorption, [])) {
                    return false;
                  }
                }
                return true;
              };

              const predHasCfgStatus = stepConfigHasStatus(item.pred);
              const mergedPred = item.predProps.length > 0
                ? simplifyEncounterOr([...item.predProps], !predHasCfgStatus)
                : undefined;
              const predBranches = item.predProps.length > 0
                ? simplifyForwardedBranches(item.predProps, predHasCfgStatus)
                  .flatMap((b) => expandOrBranches(b))
                  .map(deduplicateAndTerms)
                  .filter((b) => !isDeadCondition(b))
                : [];

              let branchPool: readonly Condition[];
              let requireDirectStatus = false;
              if (
                itemPredHasStatus &&
                predBranches.length > 0 &&
                propsCoversWithDirectStatus(predBranches)
              ) {
                branchPool = predBranches;
                requireDirectStatus = true;
              } else if (
                itemPredHasStatus &&
                item.predProps.length > 0 &&
                propsCoversWithDirectStatus(item.predProps)
              ) {
                branchPool = item.predProps;
                requireDirectStatus = true;
              } else {
                const predBranchesFwd = predBranches.length > 0
                  ? item.forwardFromPred(predBranches)
                  : [];
                branchPool = predBranchesFwd.length > 0 &&
                    coversWithConfig(
                      [...others, ...predBranchesFwd],
                      curNeed,
                      curCfg,
                      extraAbsorptionNonStatus,
                      cfgAbsorption,
                    )
                  ? predBranches
                  : item.predProps;
              }
              // track directly covered status slices of `branchPool` so subsets
              // cannot drop `item`'s own direct status on those slices (used by
              // `candidateCovers` when `!requireDirectStatus` and by Pareto
              // dominance whenever multiple minimal covers compete)
              const relevantDirectSlices: {
                needSlice: Condition;
                needSliceNonStatus: Condition | undefined;
              }[] = [];
              let predDirectHasUnsubsumed = false;
              if (itemPredHasStatus && branchPool.length > 0) {
                const { status } = getSplitUncovered();
                if (status.length > 0) {
                  const predDirect = directStatusFrom(
                    item.forwardFromPred(branchPool),
                  );
                  if (predDirect && predDirect.rawDirectStatus.length > 0) {
                    predDirectHasUnsubsumed =
                      predDirect.unsubsumedDirect.length > 0;
                    const seenSlices = new Set<string>();
                    for (const s of predDirect.rawDirectStatus) {
                      const strippedS = stripStatusConjuncts(s);
                      for (const ub of status) {
                        const needSlice = strippedS != null
                          ? deduplicateAndTerms(strippedS.and(ub))
                          : ub;
                        if (
                          isDeadCondition(needSlice) ||
                          isContradictoryCondition(needSlice) ||
                          !coversCondition([s], needSlice, postAbsorption, [])
                        ) {
                          continue;
                        }
                        if (
                          others.length > 0 &&
                          coversWithConfig(
                            others,
                            needSlice,
                            curCfg,
                            extraAbsorptionNonStatus,
                            cfgAbsorption,
                          )
                        ) {
                          continue;
                        }
                        const sliceExpr = needSlice.toExpression();
                        if (seenSlices.has(sliceExpr)) continue;
                        seenSlices.add(sliceExpr);
                        relevantDirectSlices.push({
                          needSlice,
                          needSliceNonStatus: stripStatusConjuncts(needSlice),
                        });
                      }
                    }
                  }
                }
              }
              const isDirectSliceViolated = (
                fwd: readonly Condition[],
                itemDirect: NonNullable<ReturnType<typeof directStatusFrom>>,
                combined: { unsubsumed: Condition[]; raw: Condition[] },
                slice: {
                  needSlice: Condition;
                  needSliceNonStatus: Condition | undefined;
                },
                checkPartialOverlap: boolean,
              ): boolean => {
                const { needSlice, needSliceNonStatus } = slice;
                const overlapsSlice = (cond: Condition): boolean => {
                  const overlap = deduplicateAndTerms(
                    cond.and(needSliceNonStatus!),
                  );
                  return !isDeadCondition(overlap) &&
                    !isContradictoryCondition(overlap);
                };
                if (
                  needSliceNonStatus != null &&
                  !coversWithConfig(
                    fwd,
                    needSliceNonStatus,
                    curCfg,
                    extraAbsorptionNonStatus,
                    cfgAbsorption,
                  ) &&
                  !itemDirect.postNonStatus.some((d) => {
                    if (!checkPartialOverlap) {
                      return coversCondition([needSliceNonStatus], d);
                    }
                    const ns = extractNonStatusFromBranch(d) ?? d;
                    return overlapsSlice(ns);
                  }) &&
                  (!checkPartialOverlap ||
                    !itemDirect.rawDirectStatus.some((s) => {
                      const ns = stripStatusForSlice(s);
                      if (ns == null) return true;
                      if (isDeadCondition(ns) || isContradictoryCondition(ns)) {
                        return false;
                      }
                      return overlapsSlice(ns);
                    }))
                ) {
                  return false;
                }
                if (
                  combined.unsubsumed.length > 0 &&
                  coversCondition(
                    combined.unsubsumed,
                    needSlice,
                    postAbsorption,
                  )
                ) {
                  return false;
                }
                return !coversCondition(
                  combined.raw,
                  needSlice,
                  postAbsorption,
                  [],
                );
              };
              const candidateCovers = (
                props: readonly Condition[],
              ): boolean => {
                if (requireDirectStatus) {
                  return propsCoversWithDirectStatus(props);
                }
                const fwd = item.forwardFromPred(props);
                if (
                  fwd.length === 0 ||
                  !coversWithConfig(
                    [...others, ...fwd],
                    curNeed,
                    curCfg,
                    extraAbsorptionNonStatus,
                    cfgAbsorption,
                  )
                ) {
                  return false;
                }
                if (relevantDirectSlices.length > 0) {
                  const itemDirect = directStatusFrom(fwd);
                  if (!itemDirect) return false;
                  if (propsHasLivePredStatus(props, itemDirect)) return true;
                  const combined = buildCombinedDirect(itemDirect);
                  for (const slice of relevantDirectSlices) {
                    if (
                      isDirectSliceViolated(
                        fwd,
                        itemDirect,
                        combined,
                        slice,
                        false,
                      )
                    ) {
                      return false;
                    }
                  }
                }
                return true;
              };
              const pieceHasDirectOutgoingStatus = (
                piece: Condition,
                pieceWithStatus: Condition,
              ): boolean => {
                const direct = directStatusFrom(item.forwardFromPred([piece]));
                if (!direct) return false;
                if (
                  direct.unsubsumedDirect.length > 0 &&
                  coversCondition(
                    direct.unsubsumedDirect,
                    pieceWithStatus,
                    postAbsorption,
                  )
                ) {
                  return true;
                }
                return direct.rawDirectStatus.length > 0 &&
                  coversCondition(
                    direct.rawDirectStatus,
                    pieceWithStatus,
                    postAbsorption,
                    [],
                  );
              };
              const pieceAvoidsDirectSlices = (piece: Condition): boolean => {
                if (requireDirectStatus || relevantDirectSlices.length === 0) {
                  return false;
                }
                const od = getOthersDirect();
                if (
                  (!od || od.unsubsumedDirect.length === 0) &&
                  !predDirectHasUnsubsumed
                ) {
                  return false;
                }
                return relevantDirectSlices.every(({ needSlice }) => {
                  const overlap = deduplicateAndTerms(piece.and(needSlice));
                  return isDeadCondition(overlap) ||
                    isContradictoryCondition(overlap);
                });
              };
              // intersect a covering branch of `predProps` with `uncoveredNeed`
              // (stripping status checks not present in `cand`, or stripping
              // status checks from `cand` and `uncoveredNeed` when the genuine
              // non-status slice of `cand` covers every uncovered status branch
              // via direct outgoing edge/config status without borrowing status
              // from `others`) so a wider unrelated listing on `pred` does not
              // demand unrelated contexts or edge-added status from upstream
              const narrowToUncovered = (
                cand: Condition,
                rawNonStatus?: Condition,
              ): Condition => {
                if (uncoveredNeed == null) return cand;
                if (containsStatusCheck(cand)) {
                  const nonStatusCand = rawNonStatus ??
                    extractNonStatusFromBranch(cand);
                  if (
                    nonStatusCand != null &&
                    !isDeadCondition(nonStatusCand) &&
                    !isContradictoryCondition(nonStatusCand)
                  ) {
                    const strippedTarget = containsStatusCheck(uncoveredNeed)
                      ? stripStatusConjuncts(uncoveredNeed)
                      : uncoveredNeed;
                    if (
                      strippedTarget == null ||
                      (!isDeadCondition(strippedTarget) &&
                        !isContradictoryCondition(strippedTarget))
                    ) {
                      const nonStatusNarrowed = strippedTarget != null
                        ? deduplicateAndTerms(nonStatusCand.and(strippedTarget))
                        : nonStatusCand;
                      if (
                        !isDeadCondition(nonStatusNarrowed) &&
                        !isContradictoryCondition(nonStatusNarrowed)
                      ) {
                        if (candidateCovers([nonStatusNarrowed])) {
                          return nonStatusNarrowed;
                        }
                        const {
                          status: uncoveredStatus,
                          nonStatus: uncoveredNonStatus,
                        } = getSplitUncovered();
                        if (uncoveredStatus.length > 0) {
                          let splitLits: Condition[] | undefined;
                          const getSplitLits = (): readonly Condition[] => {
                            if (!splitLits) {
                              const outgoingDirect = directStatusFrom(
                                item.forwardFromPred([nonStatusNarrowed]),
                              );
                              splitLits = collectStatusBranchLiterals([
                                cand,
                                ...(outgoingDirect?.rawDirectStatus ?? []),
                                ...(cfgStatusBranches ?? []),
                              ]);
                            }
                            return splitLits;
                          };
                          const resolvePiece = (
                            piece: Condition,
                            statusBranch: Condition,
                            depth: number,
                            budget: { remaining: number },
                            skipDirect = false,
                          ):
                            | { pieces: Condition[]; usedOutgoing: boolean }
                            | undefined => {
                            if (!skipDirect) {
                              const withStatus = deduplicateAndTerms(
                                piece.and(statusBranch),
                              );
                              if (
                                !isDeadCondition(withStatus) &&
                                !isContradictoryCondition(withStatus)
                              ) {
                                if (
                                  pieceHasDirectOutgoingStatus(
                                    piece,
                                    withStatus,
                                  ) ||
                                  pieceAvoidsDirectSlices(piece)
                                ) {
                                  return {
                                    pieces: [piece],
                                    usedOutgoing: true,
                                  };
                                }
                                if (
                                  coversCondition(
                                    [cand],
                                    withStatus,
                                    undefined,
                                    [],
                                  )
                                ) {
                                  return {
                                    pieces: [withStatus],
                                    usedOutgoing: false,
                                  };
                                }
                              }
                            }
                            if (depth <= 0 || budget.remaining <= 0) {
                              return undefined;
                            }
                            const lits = getSplitLits();
                            if (lits.length === 0) return undefined;
                            const pieceTerms = new Set(
                              piece[internal.flattenAnd]().map((t) =>
                                t.toExpression()
                              ),
                            );
                            for (const lit of lits) {
                              if (budget.remaining <= 0) break;
                              const litExpr = lit.toExpression();
                              const negLit = lit.not();
                              const negExpr = negLit.toExpression();
                              if (
                                pieceTerms.has(litExpr) ||
                                pieceTerms.has(negExpr)
                              ) {
                                continue;
                              }
                              const posPiece = deduplicateAndTerms(
                                piece.and(lit),
                              );
                              const negPiece = deduplicateAndTerms(
                                piece.and(negLit),
                              );
                              if (
                                isDeadCondition(posPiece) ||
                                isContradictoryCondition(posPiece) ||
                                isDeadCondition(negPiece) ||
                                isContradictoryCondition(negPiece)
                              ) {
                                continue;
                              }
                              budget.remaining--;
                              const posRes = resolvePiece(
                                posPiece,
                                statusBranch,
                                depth - 1,
                                budget,
                              );
                              if (!posRes) continue;
                              const negRes = resolvePiece(
                                negPiece,
                                statusBranch,
                                depth - 1,
                                budget,
                              );
                              if (!negRes) continue;
                              return {
                                pieces: [...posRes.pieces, ...negRes.pieces],
                                usedOutgoing: posRes.usedOutgoing ||
                                  negRes.usedOutgoing,
                              };
                            }
                            return undefined;
                          };
                          const resolvedPieces: Condition[] = [];
                          let allResolved = true;
                          let anyUsedOutgoing = false;
                          const budget = { remaining: 64 };
                          for (const sb of uncoveredStatus) {
                            const strippedSb = stripStatusConjuncts(sb);
                            const basePiece = strippedSb != null
                              ? deduplicateAndTerms(
                                nonStatusCand.and(strippedSb),
                              )
                              : nonStatusCand;
                            let sbRes:
                              | { pieces: Condition[]; usedOutgoing: boolean }
                              | undefined;
                            if (
                              !isDeadCondition(basePiece) &&
                              !isContradictoryCondition(basePiece)
                            ) {
                              const baseWithStatus = deduplicateAndTerms(
                                basePiece.and(sb),
                              );
                              if (
                                !isDeadCondition(baseWithStatus) &&
                                !isContradictoryCondition(baseWithStatus)
                              ) {
                                if (
                                  pieceHasDirectOutgoingStatus(
                                    basePiece,
                                    baseWithStatus,
                                  ) ||
                                  pieceAvoidsDirectSlices(basePiece)
                                ) {
                                  sbRes = {
                                    pieces: [basePiece],
                                    usedOutgoing: true,
                                  };
                                } else if (
                                  coversCondition(
                                    [cand],
                                    baseWithStatus,
                                    undefined,
                                    [],
                                  )
                                ) {
                                  sbRes = {
                                    pieces: [baseWithStatus],
                                    usedOutgoing: false,
                                  };
                                }
                              }
                              for (
                                let maxDepth = 1;
                                maxDepth <= 2 && !sbRes;
                                maxDepth++
                              ) {
                                sbRes = resolvePiece(
                                  basePiece,
                                  sb,
                                  maxDepth,
                                  budget,
                                  true,
                                );
                              }
                            } else {
                              const directSb = deduplicateAndTerms(
                                cand.and(sb),
                              );
                              if (
                                !isDeadCondition(directSb) &&
                                !isContradictoryCondition(directSb) &&
                                coversCondition([cand], directSb, undefined, [])
                              ) {
                                sbRes = {
                                  pieces: [directSb],
                                  usedOutgoing: false,
                                };
                              }
                            }
                            if (!sbRes) {
                              allResolved = false;
                              break;
                            }
                            resolvedPieces.push(...sbRes.pieces);
                            if (sbRes.usedOutgoing) anyUsedOutgoing = true;
                          }
                          if (allResolved && anyUsedOutgoing) {
                            for (const nb of uncoveredNonStatus) {
                              const nbNarrowed = deduplicateAndTerms(
                                nonStatusCand.and(nb),
                              );
                              if (
                                !isDeadCondition(nbNarrowed) &&
                                !isContradictoryCondition(nbNarrowed)
                              ) {
                                resolvedPieces.push(nbNarrowed);
                              }
                            }
                            if (
                              resolvedPieces.length > 0 &&
                              candidateCovers(resolvedPieces)
                            ) {
                              const combined = simplifyEncounterOr(
                                resolvedPieces,
                                !predHasCfgStatus,
                              );
                              if (
                                combined != null && !isDeadCondition(combined)
                              ) {
                                return combined;
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
                const tryNarrow = (
                  target: Condition | undefined,
                ): Condition | undefined => {
                  if (target == null || isDeadCondition(target)) {
                    return undefined;
                  }
                  const intersected = deduplicateAndTerms(cand.and(target));
                  if (
                    isDeadCondition(intersected) ||
                    isContradictoryCondition(intersected)
                  ) {
                    return undefined;
                  }
                  return coversCondition([cand], intersected, undefined, []) &&
                      candidateCovers([intersected])
                    ? intersected
                    : undefined;
                };
                if (
                  containsStatusCheck(cand) &&
                  containsStatusCheck(uncoveredNeed)
                ) {
                  return tryNarrow(uncoveredNeed) ??
                    tryNarrow(stripStatusConjuncts(uncoveredNeed)) ??
                    cand;
                }
                const target = containsStatusCheck(uncoveredNeed)
                  ? stripStatusConjuncts(uncoveredNeed)
                  : uncoveredNeed;
                return tryNarrow(target) ?? cand;
              };

              // prune `predProps` directly through `forwardFromPred` so
              // edge-added status checks never leak into `pred`'s need, and
              // enumerate all minimal branch covers independently of order
              if (branchPool.length > 0 && candidateCovers(branchPool)) {
                let minBranchCovers = branchPool.length === 1
                  ? [[0]]
                  : enumerateMinimalCovers(
                    branchPool.length,
                    (idxs) => candidateCovers(idxs.map((j) => branchPool[j])),
                  );
                // `candidateCovers` can be non-monotonic when an excluded
                // status branch's slice is hit by an unrelated non-status
                // branch in `allowed`; supplement with monotonic
                // `coversWithConfig` minimal covers that satisfy
                // `candidateCovers` so valid covers are not hidden
                if (
                  !requireDirectStatus &&
                  relevantDirectSlices.length > 0 &&
                  branchPool.length > 1
                ) {
                  const baseCovers = enumerateMinimalCovers(
                    branchPool.length,
                    (idxs) => {
                      const fwd = item.forwardFromPred(
                        idxs.map((j) => branchPool[j]),
                      );
                      return fwd.length > 0 &&
                        coversWithConfig(
                          [...others, ...fwd],
                          curNeed,
                          curCfg,
                          extraAbsorptionNonStatus,
                          cfgAbsorption,
                        );
                    },
                  );
                  for (const bc of baseCovers) {
                    if (
                      !minBranchCovers.some((c) => sameNumberArray(c, bc)) &&
                      candidateCovers(bc.map((j) => branchPool[j]))
                    ) {
                      minBranchCovers.push(bc);
                    }
                  }
                  if (minBranchCovers.length > 1) {
                    minBranchCovers = minBranchCovers.filter((c, ci) =>
                      !minBranchCovers.some((other, oi) =>
                        oi !== ci &&
                        other.length < c.length &&
                        other.every((idx) => c.includes(idx))
                      )
                    );
                  }
                }
                // drop covers that omit a partially overlapping direct-status
                // slice when another minimal cover strictly dominates them
                // (violates a strict subset of partially overlapping slices)
                if (
                  relevantDirectSlices.length > 0 &&
                  minBranchCovers.length > 1
                ) {
                  const violatedByCover = minBranchCovers.map((idxs) => {
                    const violated = new Set<number>();
                    const props = idxs.map((j) => branchPool[j]);
                    const fwd = item.forwardFromPred(props);
                    const itemDirect = directStatusFrom(fwd);
                    if (
                      !itemDirect || propsHasLivePredStatus(props, itemDirect)
                    ) {
                      return violated;
                    }
                    const combined = buildCombinedDirect(itemDirect);
                    for (let si = 0; si < relevantDirectSlices.length; si++) {
                      if (
                        isDirectSliceViolated(
                          fwd,
                          itemDirect,
                          combined,
                          relevantDirectSlices[si],
                          true,
                        )
                      ) {
                        violated.add(si);
                      }
                    }
                    return violated;
                  });
                  minBranchCovers = minBranchCovers.filter((_, ci) => {
                    const curViolated = violatedByCover[ci];
                    if (curViolated.size === 0) return true;
                    return !violatedByCover.some((otherViolated, oi) =>
                      oi !== ci &&
                      otherViolated.size < curViolated.size &&
                      [...otherViolated].every((si) => curViolated.has(si))
                    );
                  });
                }
                for (const idxs of minBranchCovers) {
                  const chosen = idxs.map((j) => branchPool[j]);
                  const essential = chosen.length === 1
                    ? chosen[0]
                    : simplifyEncounterOr(chosen, !predHasCfgStatus);
                  const rawNonStatus = !predHasCfgStatus &&
                      chosen.length > 1 &&
                      chosen.some((c) => !containsStatusCheck(c)) &&
                      chosen.some(containsStatusCheck)
                    ? simplifyOrConditions(
                      chosen.filter((c) => !containsStatusCheck(c)),
                    )
                    : undefined;
                  const nextNeed =
                    essential != null && !isDeadCondition(essential)
                      ? narrowToUncovered(essential, rawNonStatus)
                      : curNeed;
                  enqueue(item.pred, nextNeed);
                }
              } else if (
                coversWithConfig(
                  [...others, ...item.forwarded],
                  curNeed,
                  curCfg,
                  extraAbsorptionNonStatus,
                  cfgAbsorption,
                )
              ) {
                const nextNeed =
                  mergedPred != null && !isDeadCondition(mergedPred)
                    ? mergedPred
                    : curNeed;
                enqueue(item.pred, nextNeed);
              }
            }
          }
        }
      }
    }
  }
  return visited;
}

/**
 * Strips status-check conjuncts recursively (treating them as unconstrained)
 * so factored expressions such as `x && (a || (b && failure()))` reduce to
 * `x && (a || b)` while pure-status or unconstrained disjunctions return
 * `undefined`.
 */
function stripStatusConjuncts(cond: Condition): Condition | undefined {
  if (isAlwaysFalse(cond) || isContradictoryCondition(cond)) {
    return conditions.isFalse();
  }
  if (!containsStatusCheck(cond)) return cond;
  if (!hasWrapperOnlySources(cond, "||")) {
    const orTerms = cond[internal.flattenOr]();
    if (orTerms.length > 1) {
      const kept: Condition[] = [];
      let sawFalse = false;
      for (const t of orTerms) {
        const sub = stripStatusConjuncts(t);
        if (sub == null || isAlwaysTrue(sub)) return undefined;
        if (isAlwaysFalse(sub) || isContradictoryCondition(sub)) {
          sawFalse = true;
          continue;
        }
        kept.push(sub);
      }
      if (kept.length === 0) {
        return sawFalse ? conditions.isFalse() : undefined;
      }
      const simplified = simplifyOrConditions(kept);
      if (simplified == null || isAlwaysTrue(simplified)) return undefined;
      return simplified;
    }
  }
  if (!hasWrapperOnlySources(cond, "&&")) {
    const andTerms = cond[internal.flattenAnd]();
    if (andTerms.length > 1) {
      const kept: Condition[] = [];
      for (const t of andTerms) {
        const sub = stripStatusConjuncts(t);
        if (sub == null || isAlwaysTrue(sub)) continue;
        if (isAlwaysFalse(sub) || isContradictoryCondition(sub)) {
          return conditions.isFalse();
        }
        kept.push(sub);
      }
      if (kept.length === 0) return undefined;
      let conj = kept[0];
      for (let i = 1; i < kept.length; i++) {
        conj = conj.and(kept[i]);
      }
      conj = deduplicateAndTerms(conj);
      if (isAlwaysFalse(conj) || isContradictoryCondition(conj)) {
        return conditions.isFalse();
      }
      return conj;
    }
  }
  return undefined;
}

function enumerateMinimalCovers(
  count: number,
  subsetCovers: (indices: readonly number[]) => boolean,
  maxCovers = 32,
  maxBranches = 256,
): number[][] {
  const findMinimal = (
    allowed: readonly number[],
  ): number[] | undefined => {
    if (!subsetCovers(allowed)) return undefined;
    const kept = [...allowed];
    let shrunk = true;
    while (shrunk) {
      shrunk = false;
      for (let idx = kept.length - 1; idx >= 0 && kept.length > 1; idx--) {
        const removed = kept[idx];
        kept.splice(idx, 1);
        if (subsetCovers(kept)) {
          shrunk = true;
        } else {
          kept.splice(idx, 0, removed);
        }
      }
    }
    return kept;
  };
  const found: number[][] = [];
  const seenForb: number[][] = [[]];
  const deadForb: number[][] = [];
  const bfsQueue: number[][] = [seenForb[0]];
  let truncated = false;
  for (let qi = 0; qi < bfsQueue.length; qi++) {
    const forb = bfsQueue[qi];
    const allowed: number[] = [];
    for (let i = 0; i < count; i++) {
      if (!forb.includes(i)) allowed.push(i);
    }
    const minCover = findMinimal(allowed);
    if (!minCover) {
      deadForb.push(forb);
      continue;
    }
    if (!found.some((f) => sameNumberArray(f, minCover))) {
      if (found.length >= maxCovers) {
        truncated = true;
        break;
      }
      found.push(minCover);
    }
    for (const i of minCover) {
      const nextForb = [...forb, i].sort((a, b) => a - b);
      if (
        seenForb.some((sf) => sameNumberArray(sf, nextForb)) ||
        deadForb.some((df) => isNumberArraySubset(df, nextForb))
      ) {
        continue;
      }
      if (seenForb.length >= maxBranches) {
        truncated = true;
        break;
      }
      seenForb.push(nextForb);
      bfsQueue.push(nextForb);
    }
    if (truncated) break;
  }
  return found;
}

function collectAbsorptionNonStatus(
  conds: readonly Condition[],
): Condition[] {
  const result: Condition[] = [];
  const indexByExpr = new Map<string, number>();
  const add = (c: Condition) => {
    const d = deduplicateAndTerms(c);
    if (isDeadCondition(d) || isAlwaysTrue(d) || containsStatusCheck(d)) {
      return;
    }
    const expr = d.toExpression();
    const existing = indexByExpr.get(expr);
    if (existing !== undefined) {
      result[existing] = mergeDuplicateSources(result[existing], d);
      return;
    }
    indexByExpr.set(expr, result.length);
    result.push(d);
  };
  for (const raw of conds) {
    const flats = hasWrapperOnlySources(raw, "||")
      ? [raw]
      : raw[internal.flattenOr]();
    for (const flat of flats) {
      for (
        const dist of distributeStatusDisjuncts(
          deduplicateAndTerms(flat),
          256,
          true,
        )
      ) {
        add(dist);
        for (const exp of expandOrBranches(dist, 32, true)) {
          add(exp);
        }
      }
    }
  }
  // close under non-destructive, non-tautology subsumed-complement resolution
  // (`(A && L) || (rest && !L)` with `A ⊆ rest` implies `rest`), so greedy
  // merge order, prior `selfPhase1Contexts` simplification, or early tautology
  // exits never omit a non-status resolvent
  const MAX_CLOSED = 128;
  const buildTermMap = (c: Condition): Map<string, Condition> | undefined => {
    if (hasWrapperOnlySources(c, "&&")) return undefined;
    const m = new Map<string, Condition>();
    for (const child of c[internal.flattenAnd]()) {
      m.set(child.toExpression(), child);
    }
    return m;
  };
  const termMaps: (Map<string, Condition> | undefined)[] = result.map(
    buildTermMap,
  );
  const addWithTerms = (c: Condition) => {
    const d = deduplicateAndTerms(c);
    if (isDeadCondition(d) || isAlwaysTrue(d) || containsStatusCheck(d)) {
      return;
    }
    const expr = d.toExpression();
    const existing = indexByExpr.get(expr);
    if (existing !== undefined) {
      const merged = mergeDuplicateSources(result[existing], d);
      if (merged !== result[existing]) {
        result[existing] = merged;
        termMaps[existing] = buildTermMap(merged);
      }
      return;
    }
    indexByExpr.set(expr, result.length);
    result.push(d);
    termMaps.push(buildTermMap(d));
  };
  const trySubsumedResolve = (
    small: ReadonlyMap<string, Condition>,
    large: ReadonlyMap<string, Condition>,
  ) => {
    let diffTerm: Condition | undefined;
    for (const [expr, term] of small) {
      if (!large.has(expr)) {
        if (diffTerm !== undefined) return;
        diffTerm = term;
      }
    }
    if (diffTerm === undefined || hasAnyWrapperOnlySources(diffTerm)) return;
    let compExpr: string | undefined;
    for (const [expr, term] of large) {
      if (
        !small.has(expr) &&
        !hasAnyWrapperOnlySources(term) &&
        areComplements(diffTerm, term)
      ) {
        compExpr = expr;
        break;
      }
    }
    if (compExpr === undefined) return;
    const rest: Condition[] = [];
    for (const [expr, term] of large) {
      if (expr !== compExpr) rest.push(term);
    }
    if (rest.length === 0) return;
    let conj = rest[0];
    for (let k = 1; k < rest.length; k++) {
      conj = conj.and(rest[k]);
    }
    const flats = hasWrapperOnlySources(conj, "||")
      ? [conj]
      : conj[internal.flattenOr]();
    for (const flat of flats) {
      addWithTerms(flat);
    }
  };
  for (let i = 0; i < result.length && result.length < MAX_CLOSED; i++) {
    const mapI = termMaps[i];
    if (!mapI) continue;
    for (let j = 0; j < i && result.length < MAX_CLOSED; j++) {
      const mapJ = termMaps[j];
      if (!mapJ) continue;
      trySubsumedResolve(mapI, mapJ);
      if (result.length >= MAX_CLOSED) break;
      trySubsumedResolve(mapJ, mapI);
    }
  }
  return result;
}

function sameNumberArray(
  a: readonly number[],
  b: readonly number[],
): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function isNumberArraySubset(
  sub: readonly number[],
  sup: readonly number[],
): boolean {
  return sub.length <= sup.length && sub.every((v) => sup.includes(v));
}

function coversWithConfig(
  rawForwarded: readonly Condition[],
  need: Condition,
  curCfg: Condition | undefined,
  extraAbsorptionNonStatus?: readonly Condition[],
  cfgAbsorption?: readonly Condition[],
): boolean {
  const curCfgHasStatus = curCfg != null && containsStatusCheck(curCfg);
  const forwarded = !curCfgHasStatus
    ? materializeImplicitSuccessForNeed(rawForwarded, containsStatusCheck(need))
    : rawForwarded;
  if (coversCondition(forwarded, need, extraAbsorptionNonStatus)) return true;
  if (curCfg == null || forwarded.length === 0) return false;
  const merged = simplifyOrConditions([...forwarded]);
  if (merged == null || isDeadCondition(merged)) return false;

  // retain individual `forwarded` branches and status-only merges alongside
  // `merged` so pre-`curCfg` absorption against an unrelated non-status branch
  // does not erase a direct split-diamond status cover (e.g. `{m1, m2}`); track
  // branches originating only from `simplifyOrConditions` merges so synthesized
  // `always()` cannot masquerade as an explicit raw `always()`
  const directCombined: Condition[] = [];
  const seenDirect = new Set<string>();
  const rawDirectExprs = new Set<string>();
  const synthesizedDirectExprs = new Set<string>();
  const addDirect = (cond: ConditionLike | undefined, isRaw: boolean) => {
    if (cond == null || isDeadCondition(cond)) return;
    const c = toCondition(cond);
    const flats = hasWrapperOnlySources(c, "||")
      ? [c]
      : c[internal.flattenOr]();
    for (const flat of flats) {
      const flatExpr = deduplicateAndTerms(flat).toExpression();
      if (isRaw) {
        rawDirectExprs.add(flatExpr);
      } else if (!rawDirectExprs.has(flatExpr)) {
        synthesizedDirectExprs.add(flatExpr);
      }
    }
    const expr = c.toExpression();
    if (!seenDirect.has(expr)) {
      seenDirect.add(expr);
      directCombined.push(c);
    }
  };
  for (const f of forwarded) {
    addDirect(combineAndConditions(f, curCfg), true);
  }
  addDirect(combineAndConditions(merged, curCfg), false);
  const needHasStatus = containsStatusCheck(need);
  if (needHasStatus) {
    const flatForwarded = forwarded.flatMap((c) =>
      hasWrapperOnlySources(c, "||") ? [c] : c[internal.flattenOr]()
    );
    const statusBranches = flatForwarded.filter(containsStatusCheck);
    if (
      statusBranches.length > 0 && statusBranches.length < flatForwarded.length
    ) {
      addDirect(
        combineAndConditions(simplifyOrConditions(statusBranches), curCfg),
        false,
      );
    }
  }
  if (directCombined.length === 0) return false;

  // strip status branches already subsumed before `curCfg` when computing
  // `hasUnabsorbedStatusCover` so a pre-`curCfg`-subsumed status branch cannot
  // multiply with `curCfg`'s status disjunct and escape `cfgAbsorption`
  let statusSource: readonly Condition[] | undefined;
  if (
    needHasStatus &&
    extraAbsorptionNonStatus &&
    extraAbsorptionNonStatus.length > 0
  ) {
    const rawPre = forwarded
      .flatMap((c) =>
        hasWrapperOnlySources(c, "||") ? [c] : c[internal.flattenOr]()
      )
      .map(deduplicateAndTerms);
    const simpPre = simplifyOrBranches(rawPre);
    const { nonStatusKept, statusKept } = filterUnsubsumedStatusBranches(
      rawPre,
      simpPre,
      extraAbsorptionNonStatus,
    );
    const preCfgKept = [...nonStatusKept, ...statusKept];
    const statusCombined: Condition[] = [];
    const seenStatus = new Set<string>();
    const addStatus = (cond: ConditionLike | undefined) => {
      if (cond == null || isDeadCondition(cond)) return;
      const c = toCondition(cond);
      const expr = c.toExpression();
      if (!seenStatus.has(expr)) {
        seenStatus.add(expr);
        statusCombined.push(c);
      }
    };
    if (preCfgKept.length > 0) {
      addStatus(combineAndConditions(simplifyOrConditions(preCfgKept), curCfg));
      for (const f of preCfgKept) {
        addStatus(combineAndConditions(f, curCfg));
      }
    }
    statusSource = statusCombined;
  }

  return coversCondition(
    directCombined,
    need,
    cfgAbsorption ?? extraAbsorptionNonStatus,
    statusSource,
    synthesizedDirectExprs.size > 0 ? synthesizedDirectExprs : undefined,
  );
}

function restrictNeedToForwarded(
  need: Condition,
  forwarded: readonly Condition[],
  canStripStatus?: (
    props: readonly Condition[],
    branch: Condition,
  ) => boolean,
  materializeSuccess = false,
): Condition {
  const covers = (target: Condition): boolean =>
    coversCondition(
      forwarded,
      target,
      undefined,
      undefined,
      undefined,
      materializeSuccess,
    );
  if (covers(need)) return need;
  const forwardedHasStatus = forwarded.some(containsStatusCheck);
  const sourceBranches: Condition[] = [];
  if (forwardedHasStatus) {
    const statusBranches: Condition[] = [];
    for (const dist of splitDistributedStatusBranches(need)) {
      if (containsStatusCheck(dist)) {
        for (const exp of expandOrBranches(dist, 32, true)) {
          const d = deduplicateAndTerms(exp);
          if (!isDeadCondition(d)) statusBranches.push(d);
        }
      } else {
        sourceBranches.push(dist);
      }
    }
    if (statusBranches.length > 1) {
      const simplifiedStatus = simplifyOrBranches(statusBranches);
      if (
        simplifiedStatus.length > 0 &&
        simplifiedStatus.length < statusBranches.length
      ) {
        sourceBranches.push(...simplifiedStatus);
      } else {
        sourceBranches.push(...statusBranches);
      }
    } else {
      sourceBranches.push(...statusBranches);
    }
  } else {
    sourceBranches.push(...splitPropagatedOrBranches(need));
  }
  let splitLiterals: Condition[] | undefined;
  const getSplitLiterals = (): readonly Condition[] => {
    if (!splitLiterals) {
      splitLiterals = collectStatusBranchLiterals(forwarded);
    }
    return splitLiterals;
  };
  let statusBranchLiteralGroups: Condition[][] | undefined;
  const getStatusBranchLiteralGroups =
    (): readonly (readonly Condition[])[] => {
      if (!statusBranchLiteralGroups) {
        const entries: { key: string; lits: Condition[] }[] = [];
        const seenGroup = new Set<string>();
        for (const f of forwarded) {
          if (!containsStatusCheck(f)) continue;
          for (const dist of splitDistributedStatusBranches(f)) {
            if (!containsStatusCheck(dist)) continue;
            for (const exp of expandOrBranches(dist, 32, true)) {
              if (!containsStatusCheck(exp)) continue;
              const lits = collectStatusBranchLiterals([exp]);
              if (lits.length === 0) continue;
              lits.sort((a, b) => {
                const ea = a.toExpression();
                const eb = b.toExpression();
                return ea < eb ? -1 : ea > eb ? 1 : 0;
              });
              const key = lits.map((l) => l.toExpression()).join("\0");
              if (seenGroup.has(key)) continue;
              seenGroup.add(key);
              entries.push({ key, lits });
            }
          }
        }
        entries.sort((a, b) =>
          a.lits.length - b.lits.length ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
        );
        statusBranchLiteralGroups = entries.map((e) => e.lits);
      }
      return statusBranchLiteralGroups;
    };
  const tryDirectOrStripStatus = (sub: Condition): Condition | undefined => {
    if (covers(sub)) return sub;
    const subStripped = stripStatusConjuncts(sub);
    const subStripTarget = subStripped ?? conditions.isTrue();
    if (
      !isDeadCondition(subStripTarget) &&
      !isContradictoryCondition(subStripTarget) &&
      covers(subStripTarget) &&
      canStripStatus?.([subStripTarget], sub) === true
    ) {
      return subStripTarget;
    }
    return undefined;
  };
  const applySplitLiteral = (
    sub: Condition,
    lit: Condition,
  ): Condition | undefined => {
    const litExpr = lit.toExpression();
    const terms = hasWrapperOnlySources(sub, "&&")
      ? [sub]
      : sub[internal.flattenAnd]();
    const andExprs = new Set(terms.map((t) => t.toExpression()));
    andExprs.add(litExpr);
    const out: Condition[] = [];
    for (const term of terms) {
      const ds = !hasAnyWrapperOnlySources(term)
        ? term[internal.flattenOr]()
        : [term];
      if (ds.length > 1) {
        if (
          (!ds.some(containsStatusCheck) || containsStatusCheck(lit)) &&
          ds.some((d) =>
            d.toExpression() === litExpr ||
            (!hasAnyWrapperOnlySources(d) &&
              d[internal.flattenAnd]().every((dt) =>
                andExprs.has(dt.toExpression())
              ))
          )
        ) {
          continue;
        }
        const kept = ds.filter((d) => {
          const conj = deduplicateAndTerms(d.and(lit));
          return !isDeadCondition(conj) && !isContradictoryCondition(conj);
        });
        if (kept.length === 0) return undefined;
        if (kept.length === ds.length) {
          out.push(term);
        } else {
          let orTerm = kept[0];
          for (let i = 1; i < kept.length; i++) orTerm = orTerm.or(kept[i]);
          out.push(orTerm);
        }
      } else {
        out.push(term);
      }
    }
    out.push(lit);
    let conj = out[0];
    for (let i = 1; i < out.length; i++) conj = conj.and(out[i]);
    const res = deduplicateAndTerms(conj);
    return isDeadCondition(res) || isContradictoryCondition(res)
      ? undefined
      : res;
  };
  // partition `sub` around a status branch's literals (`curAll` plus its O(k)
  // De Morgan negated remainders) so multi-literal split-status diamonds
  // resolve in linear size without exponential literal search
  const resolveByStatusBranch = (
    sub: Condition,
    branchDepth: number,
    budget: { remaining: number },
    skipDirect = false,
  ): Condition[] | undefined => {
    if (!skipDirect) {
      const direct = tryDirectOrStripStatus(sub);
      if (direct != null) return [direct];
    }
    if (branchDepth <= 0 || budget.remaining <= 0) return undefined;
    const subTerms = new Set(
      sub[internal.flattenAnd]().map((t) => t.toExpression()),
    );
    for (const group of getStatusBranchLiteralGroups()) {
      if (budget.remaining <= 0) break;
      const extraLits: Condition[] = [];
      let incompatible = false;
      for (const lit of group) {
        if (subTerms.has(lit.toExpression())) continue;
        if (subTerms.has(lit.not().toExpression())) {
          incompatible = true;
          break;
        }
        extraLits.push(lit);
      }
      if (incompatible || extraLits.length === 0 || extraLits.length > 16) {
        continue;
      }
      let curAll: Condition | undefined = sub;
      for (const lit of extraLits) {
        curAll = applySplitLiteral(curAll, lit);
        if (!curAll) break;
      }
      if (!curAll) continue;
      if (budget.remaining <= 0) break;
      budget.remaining--;
      const targetRes = tryDirectOrStripStatus(curAll);
      if (!targetRes) continue;
      let cur: Condition = sub;
      const resolvedPieces: Condition[] = [];
      const remaining = [...extraLits];
      let failed = false;
      while (remaining.length > 0 && !failed) {
        let pickedIdx = -1;
        let pickedPos: Condition | undefined;
        let pickedNegRes: Condition | undefined;
        for (let i = 0; i < remaining.length; i++) {
          const lit = remaining[i];
          const pos = applySplitLiteral(cur, lit);
          const neg = applySplitLiteral(cur, lit.not());
          if (!pos || !neg) {
            continue;
          }
          if (budget.remaining <= 0) {
            failed = true;
            break;
          }
          budget.remaining--;
          const negRes = tryDirectOrStripStatus(neg);
          if (negRes != null) {
            pickedIdx = i;
            pickedPos = pos;
            pickedNegRes = negRes;
            break;
          }
        }
        if (failed) break;
        if (pickedIdx !== -1) {
          if (pickedNegRes != null) resolvedPieces.push(pickedNegRes);
          cur = pickedPos!;
          remaining.splice(pickedIdx, 1);
          continue;
        }
        if (branchDepth <= 1) {
          failed = true;
          break;
        }
        const lit = remaining.shift()!;
        const pos = applySplitLiteral(cur, lit);
        const neg = applySplitLiteral(cur, lit.not());
        if (!pos || !neg) {
          failed = true;
          break;
        }
        const negSubRes = resolveByStatusBranch(
          neg,
          branchDepth - 1,
          budget,
        );
        if (!negSubRes) {
          failed = true;
          break;
        }
        resolvedPieces.push(...negSubRes);
        cur = pos;
      }
      if (!failed) {
        const finalRes = cur.toExpression() === curAll.toExpression()
          ? targetRes
          : tryDirectOrStripStatus(cur);
        if (finalRes != null) {
          resolvedPieces.push(finalRes);
          return resolvedPieces;
        }
      }
    }
    return undefined;
  };
  const resolveSplitStatus = (
    sub: Condition,
    depth: number,
    budget: { remaining: number },
    skipDirect = false,
  ): Condition[] | undefined => {
    if (!skipDirect) {
      const direct = tryDirectOrStripStatus(sub);
      if (direct != null) return [direct];
    }
    if (depth <= 0 || budget.remaining <= 0) return undefined;
    const subTerms = new Set(
      sub[internal.flattenAnd]().map((t) => t.toExpression()),
    );
    for (const lit of getSplitLiterals()) {
      if (budget.remaining <= 0) break;
      const litExpr = lit.toExpression();
      const negLit = lit.not();
      const negExpr = negLit.toExpression();
      if (subTerms.has(litExpr) || subTerms.has(negExpr)) continue;
      const posSub = applySplitLiteral(sub, lit);
      const negSub = applySplitLiteral(sub, negLit);
      if (!posSub || !negSub) {
        continue;
      }
      budget.remaining--;
      const posRes = resolveSplitStatus(posSub, depth - 1, budget);
      if (!posRes) continue;
      const negRes = resolveSplitStatus(negSub, depth - 1, budget);
      if (!negRes) continue;
      return [...posRes, ...negRes];
    }
    return undefined;
  };
  const branches: Condition[] = [];
  for (const nb of sourceBranches) {
    if (covers(nb)) {
      branches.push(nb);
      continue;
    }
    if (containsStatusCheck(nb)) {
      const stripped = stripStatusConjuncts(nb);
      const stripTarget = stripped ?? conditions.isTrue();
      // when `forwarded` carries status checks, only strip status if the
      // outgoing edge/config supplies status on every disjunct of `nb` without
      // borrowing status from `forwarded`, or split across literals of
      // `forwarded`'s status branches when status is split between `forwarded`
      // and the outgoing edge/config
      if (
        !isDeadCondition(stripTarget) &&
        !isContradictoryCondition(stripTarget) &&
        covers(stripTarget) &&
        (!forwardedHasStatus || canStripStatus?.([stripTarget], nb) === true)
      ) {
        branches.push(stripTarget);
        continue;
      }
      if (forwardedHasStatus) {
        let resolved: Condition[] | undefined;
        if (getStatusBranchLiteralGroups().length > 0) {
          const branchBudget = { remaining: 128 };
          for (
            let branchDepth = 1;
            branchDepth <= 2 && !resolved;
            branchDepth++
          ) {
            resolved = resolveByStatusBranch(
              nb,
              branchDepth,
              branchBudget,
              true,
            );
          }
        }
        if (!resolved && getSplitLiterals().length > 0) {
          const budget = { remaining: 64 };
          for (let maxDepth = 1; maxDepth <= 3 && !resolved; maxDepth++) {
            resolved = resolveSplitStatus(nb, maxDepth, budget, true);
          }
        }
        if (resolved && resolved.length > 0) {
          branches.push(...resolved);
        } else {
          branches.push(conditions.status.always());
        }
        continue;
      }
    }
    const nbTerms = hasWrapperOnlySources(nb, "&&")
      ? [nb]
      : nb[internal.flattenAnd]();
    const kept: Condition[] = [];
    for (const term of nbTerms) {
      if (covers(term)) {
        kept.push(term);
      } else if (containsStatusCheck(term)) {
        const strippedTerm = stripStatusConjuncts(term);
        if (
          strippedTerm != null &&
          !isDeadCondition(strippedTerm) &&
          !isContradictoryCondition(strippedTerm) &&
          covers(strippedTerm)
        ) {
          kept.push(strippedTerm);
        }
      }
    }
    if (kept.length === 0) {
      branches.push(conditions.isTrue());
    } else {
      let conj = kept[0];
      for (let i = 1; i < kept.length; i++) {
        conj = conj.and(kept[i]);
      }
      branches.push(deduplicateAndTerms(conj));
    }
  }
  return simplifyEncounterOr(branches, materializeSuccess) ??
    conditions.isTrue();
}

function stripStatusForSlice(cond: Condition): Condition | undefined {
  if (isAlwaysFalse(cond) || isContradictoryCondition(cond)) {
    return conditions.isFalse();
  }
  if (!containsStatusCheck(cond)) return cond;
  const orTerms = cond[internal.flattenOr]();
  if (orTerms.length > 1) {
    const kept: Condition[] = [];
    let sawFalse = false;
    for (const t of orTerms) {
      const sub = stripStatusForSlice(t);
      if (sub == null || isAlwaysTrue(sub)) return undefined;
      if (isAlwaysFalse(sub) || isContradictoryCondition(sub)) {
        sawFalse = true;
        continue;
      }
      kept.push(sub);
    }
    if (kept.length === 0) {
      return sawFalse ? conditions.isFalse() : undefined;
    }
    const simplified = simplifyOrConditions(kept);
    return simplified == null || isAlwaysTrue(simplified)
      ? undefined
      : simplified;
  }
  const andTerms = cond[internal.flattenAnd]();
  if (andTerms.length > 1) {
    const kept: Condition[] = [];
    for (const t of andTerms) {
      const sub = stripStatusForSlice(t);
      if (sub == null || isAlwaysTrue(sub)) continue;
      if (isAlwaysFalse(sub) || isContradictoryCondition(sub)) {
        return conditions.isFalse();
      }
      kept.push(sub);
    }
    if (kept.length === 0) return undefined;
    let conj = kept[0];
    for (let i = 1; i < kept.length; i++) {
      conj = conj.and(kept[i]);
    }
    conj = deduplicateAndTerms(conj);
    return isAlwaysFalse(conj) || isContradictoryCondition(conj)
      ? conditions.isFalse()
      : conj;
  }
  return undefined;
}

function collectStatusBranchLiterals(conds: readonly Condition[]): Condition[] {
  const literals: Condition[] = [];
  const seen = new Set<string>();
  for (const f of conds) {
    if (!containsStatusCheck(f)) continue;
    for (const dist of splitDistributedStatusBranches(f)) {
      if (!containsStatusCheck(dist)) continue;
      for (const exp of expandOrBranches(dist, 32, true)) {
        if (!containsStatusCheck(exp)) continue;
        for (const term of exp[internal.flattenAnd]()) {
          if (
            containsStatusCheck(term) ||
            isAlwaysTrue(term) ||
            isAlwaysFalse(term) ||
            hasAnyWrapperOnlySources(term) ||
            term[internal.flattenOr]().length > 1
          ) {
            continue;
          }
          const expr = term.toExpression();
          const negExpr = term.not().toExpression();
          if (seen.has(expr) || seen.has(negExpr)) continue;
          seen.add(expr);
          literals.push(term);
        }
      }
    }
  }
  return literals;
}

function forwardedGroupKey(
  forwarded: readonly Condition[],
  sourceIds: Map<ExpressionSource, number>,
  uniqueCounter: { next: number },
): string {
  // wrapper-only sources alter absorption and complement behavior depending on
  // exact tree placement, so keep wrapper-bearing contributors in distinct groups
  if (forwarded.some(hasAnyWrapperOnlySources)) {
    return `\x02${uniqueCounter.next++}`;
  }
  const getSourceId = (src: ExpressionSource): number => {
    let id = sourceIds.get(src);
    if (id === undefined) {
      id = sourceIds.size;
      sourceIds.set(src, id);
    }
    return id;
  };
  const condKey = (c: Condition): string => {
    const srcKey = c.sources.size === 0 ? "" : [...c.sources]
      .map(getSourceId)
      .sort((a, b) => a - b)
      .join(",");
    const orTerms = c[internal.flattenOr]();
    if (orTerms.length > 1) {
      return `(|${srcKey}:[${orTerms.map(condKey).join(",")}])`;
    }
    const andTerms = c[internal.flattenAnd]();
    if (andTerms.length > 1) {
      return `(&${srcKey}:[${andTerms.map(condKey).join(",")}])`;
    }
    if (c instanceof RawCondition) {
      return `R${srcKey}:${JSON.stringify(c.toExpression())}`;
    }
    if (c instanceof ComparisonCondition) {
      return `C${srcKey}:${JSON.stringify(c.toExpression())}`;
    }
    if (c instanceof FunctionCallCondition) {
      return `F${srcKey}:${JSON.stringify(c.toExpression())}`;
    }
    // remaining wrapper-free `Condition` subclass is `NotCondition`, whose
    // `not()` returns `inner` directly
    return `(!${srcKey}:${condKey(c.not())})`;
  };
  return [...new Set(forwarded.map(condKey))].join("\0");
}

function hasNonStatusDisjunct(cond: Condition): boolean {
  if (!containsStatusCheck(cond)) return true;
  const orTerms = cond[internal.flattenOr]();
  if (orTerms.length > 1) {
    return orTerms.some((t) => hasNonStatusDisjunct(t));
  }
  const andTerms = cond[internal.flattenAnd]();
  if (andTerms.length > 1) {
    return andTerms.every((t) => hasNonStatusDisjunct(t));
  }
  return false;
}

function resolveBranchSenderNeed(
  branch: Condition,
  senderNeed: Condition | undefined,
  edgeCond: ConditionLike | undefined,
): Condition {
  if (senderNeed == null) return branch;
  const propBranchRaw = propagatableCondition(branch);
  if (propBranchRaw == null || isDeadCondition(propBranchRaw)) {
    return senderNeed;
  }
  const propBranch = toCondition(propBranchRaw);
  if (senderNeed.toExpression() === propBranch.toExpression()) {
    return senderNeed;
  }
  return narrowSenderNeed(senderNeed, propBranch, edgeCond);
}

function narrowSenderNeed(
  cond: Condition,
  propBranch: Condition,
  edgeCond: ConditionLike | undefined,
): Condition {
  if (cond.toExpression() === propBranch.toExpression()) return cond;
  const coversViaEdge = (
    cand: Condition,
    target: Condition,
    extraEdge: ConditionLike | undefined,
  ): boolean => {
    const combined = extraEdge != null
      ? combineAndConditions(cand, extraEdge)
      : cand;
    if (combined == null || isDeadCondition(combined)) return false;
    const propComb = propagatableCondition(combined);
    if (propComb == null || isDeadCondition(propComb)) return false;
    return coversCondition([toCondition(propComb)], target);
  };

  if (!hasWrapperOnlySources(cond, "||")) {
    const orBranches = cond[internal.flattenOr]();
    if (orBranches.length > 1) {
      const matched: Condition[] = [];
      const live: { sb: Condition; propComb: Condition }[] = [];
      for (const sb of orBranches) {
        const combined = edgeCond != null
          ? combineAndConditions(sb, edgeCond)
          : sb;
        if (combined == null || isDeadCondition(combined)) continue;
        const propCombRaw = propagatableCondition(combined);
        if (propCombRaw == null || isDeadCondition(propCombRaw)) continue;
        const propComb = toCondition(propCombRaw);
        live.push({ sb, propComb });
        if (coversCondition([propComb], propBranch)) {
          matched.push(narrowSenderNeed(sb, propBranch, edgeCond));
        }
      }
      if (matched.length > 0) {
        return simplifyOrConditions(matched) ?? cond;
      }
      if (live.length > 0 && live.length <= 16) {
        // drop disjuncts that are dead or strictly subsumed by a sibling once
        // intersected with `edgeCond`, and narrow each surviving disjunct
        // against its own propagated branch
        const kept: Condition[] = [];
        const keptProps: Condition[] = [];
        for (let i = 0; i < live.length; i++) {
          let strictlySubsumed = false;
          for (let j = 0; j < live.length; j++) {
            if (j === i) continue;
            if (
              coversCondition([live[j].propComb], live[i].propComb) &&
              !coversCondition([live[i].propComb], live[j].propComb)
            ) {
              strictlySubsumed = true;
              break;
            }
          }
          if (strictlySubsumed) continue;
          kept.push(narrowSenderNeed(live[i].sb, live[i].propComb, edgeCond));
          keptProps.push(live[i].propComb);
        }
        if (kept.length > 0 && coversCondition(keptProps, propBranch)) {
          return simplifyOrConditions(kept) ?? cond;
        }
      }
      return cond;
    }
  }

  if (!hasWrapperOnlySources(cond, "&&")) {
    const andTerms = cond[internal.flattenAnd]();
    if (andTerms.length > 1) {
      const propAndTerms = propBranch[internal.flattenAnd]();
      const propAndExprs = new Set(propAndTerms.map((c) => c.toExpression()));
      const terms = [...andTerms];
      let changed = false;
      for (let i = 0; i < terms.length; i++) {
        const term = terms[i];
        if (hasWrapperOnlySources(term, "||")) continue;
        const orTerms = term[internal.flattenOr]();
        if (orTerms.length <= 1) continue;
        // a disjunctive factor still present verbatim in `propBranch` can only
        // narrow when `propBranch` directly implies one of its disjuncts (e.g.
        // `B1 && B2` matching `B1 && B2` inside an unabsorbed OR)
        if (
          propAndExprs.has(term.toExpression()) &&
          !orTerms.some((t) =>
            t[internal.flattenAnd]().every((lit) =>
              propAndExprs.has(lit.toExpression())
            )
          )
        ) {
          continue;
        }
        // test each disjunct against `propBranch` using only `edgeCond` (plus
        // any non-OR status conjuncts from sibling factors) rather than
        // re-conjoining sibling OR-factors, keeping multi-factor products fast;
        // only strip status conjuncts from `target` when neither `term` nor
        // `edgeCond` carries a status check
        const termHasStatus = containsStatusCheck(term);
        const edgeHasStatus = edgeCond != null &&
          containsStatusCheck(toCondition(edgeCond));
        const strippedTarget = !termHasStatus && !edgeHasStatus &&
            containsStatusCheck(propBranch)
          ? stripStatusConjuncts(propBranch)
          : undefined;
        const target = strippedTarget != null &&
            !isDeadCondition(strippedTarget) &&
            !isContradictoryCondition(strippedTarget)
          ? strippedTarget
          : propBranch;
        let probeEdge = edgeCond;
        if (termHasStatus) {
          for (let j = 0; j < terms.length; j++) {
            if (j === i) continue;
            if (
              containsStatusCheck(terms[j]) &&
              terms[j][internal.flattenOr]().length === 1
            ) {
              probeEdge = probeEdge != null
                ? combineAndConditions(probeEdge, terms[j])
                : terms[j];
            }
          }
        }
        const matched: Condition[] = [];
        for (const t of orTerms) {
          if (coversViaEdge(t, target, probeEdge)) {
            matched.push(narrowSenderNeed(t, target, probeEdge));
          }
        }
        if (matched.length > 0) {
          const narrowed = simplifyOrConditions(matched);
          if (
            narrowed != null &&
            !isDeadCondition(narrowed) &&
            narrowed.toExpression() !== term.toExpression()
          ) {
            terms[i] = narrowed;
            changed = true;
          }
        }
      }
      if (!changed) return cond;
      let conj = terms[0];
      for (let i = 1; i < terms.length; i++) {
        conj = conj.and(terms[i]);
      }
      const result = deduplicateAndTerms(conj);
      return isDeadCondition(result) || isContradictoryCondition(result)
        ? cond
        : result;
    }
  }

  return cond;
}

function coversCondition(
  rawForwarded: readonly Condition[],
  need: Condition,
  extraAbsorptionNonStatus?: readonly Condition[],
  statusSource?: readonly Condition[],
  synthesizedDirectExprs?: ReadonlySet<string>,
  materializeSuccess = false,
): boolean {
  if (rawForwarded.length === 0) return false;
  const forwarded = materializeSuccess
    ? materializeImplicitSuccessForNeed(rawForwarded, containsStatusCheck(need))
    : rawForwarded;
  const hasWrappers = forwarded.some(hasAnyWrapperOnlySources);
  const rawInput = forwarded
    .flatMap((c) =>
      hasWrapperOnlySources(c, "||") ? [c] : c[internal.flattenOr]()
    )
    .map(deduplicateAndTerms);
  const simplifiedInput = simplifyOrBranches(rawInput);
  if (simplifiedInput.length === 0 || simplifiedInput.every(isDeadCondition)) {
    return false;
  }

  const factorReduced = (terms: Condition[]): Condition[] => {
    if (terms.length < 2) return [];
    const reduced = extractCommonFactors(terms, { remaining: 32 }, true);
    if (reduced == null) return [];
    return (
      hasWrapperOnlySources(reduced, "||")
        ? [reduced]
        : reduced[internal.flattenOr]()
    ).map(deduplicateAndTerms);
  };
  const factoredSimplified = factorReduced(simplifiedInput);

  const unexpandedInput = [...simplifiedInput, ...factoredSimplified]
    .flatMap((c) => distributeStatusDisjuncts(c, 256, hasWrappers))
    .map(deduplicateAndTerms);
  const rawBranches = simplifyOrBranches(unexpandedInput);
  if (rawBranches.length === 0 || rawBranches.every(isDeadCondition)) {
    return false;
  }
  const factoredRaw = factorReduced(rawBranches);

  const expandedInput = [...rawBranches, ...factoredRaw]
    .flatMap((c) => expandOrBranches(c, 32, hasWrappers))
    .map(deduplicateAndTerms);
  const mergedBranches = simplifyOrBranches(expandedInput);
  if (mergedBranches.length === 0 || mergedBranches.every(isDeadCondition)) {
    return false;
  }
  const factoredMerged = factorReduced(mergedBranches);
  if (isAlwaysFalse(need)) return true;

  const mergedHasStatus = simplifiedInput.some(containsStatusCheck) ||
    rawBranches.some(containsStatusCheck) ||
    mergedBranches.some(containsStatusCheck) ||
    factoredMerged.some(containsStatusCheck);
  const needHasStatus = containsStatusCheck(need);
  if (needHasStatus && !mergedHasStatus) return false;
  if (
    simplifiedInput.some(isAlwaysTrue) ||
    factoredSimplified.some(isAlwaysTrue) ||
    rawBranches.some(isAlwaysTrue) ||
    factoredRaw.some(isAlwaysTrue) ||
    mergedBranches.some(isAlwaysTrue) ||
    factoredMerged.some(isAlwaysTrue)
  ) {
    return !needHasStatus;
  }

  // retain both unexpanded (factored) and expanded branches so expanding
  // `forwarded` can only strengthen coverage and never regress when a narrower
  // `need` overflows `expandOrBranches`'s branch cap; strip tautology conjuncts
  // (`"always()"`, `"true"`, or an OR containing one) from cover terms.
  const isTautologyConjunct = (term: Condition): boolean =>
    term[internal.flattenOr]().some(
      (b) => isAlwaysTrue(b) || b.toExpression() === "always()",
    );
  const coverEntries: {
    terms: Set<string>;
    hasDirectStatus: boolean;
    pureStatusMask?: number;
    nonStatusTerms: Set<string>;
  }[] = [];
  const seenCoverExprs = new Set<string>();
  const coverTermConds = new Map<string, Condition>();
  const addCover = (cond: Condition, allowTautologyStatus: boolean) => {
    if (isAlwaysFalse(cond)) return;
    const expr = cond.toExpression();
    if (seenCoverExprs.has(expr)) return;
    seenCoverExprs.add(expr);
    const terms = new Set<string>();
    const nonStatusTerms = new Set<string>();
    let hasDirectStatus = false;
    let statusMask = STATUS_ALL;
    let hasPureStatus = false;
    let hasComplexStatus = false;
    for (const child of cond[internal.flattenAnd]()) {
      if (isTautologyConjunct(child)) {
        if (allowTautologyStatus && containsStatusCheck(child)) {
          hasDirectStatus = true;
          hasPureStatus = true;
        }
        continue;
      }
      const termExpr = child.toExpression();
      terms.add(termExpr);
      const mask = statusTermMask(child);
      if (mask !== undefined) {
        statusMask &= mask;
        hasPureStatus = true;
      } else if (containsStatusCheck(child)) {
        hasComplexStatus = true;
        nonStatusTerms.add(termExpr);
      } else {
        nonStatusTerms.add(termExpr);
      }
      if (
        containsStatusCheck(child) &&
        (allowTautologyStatus || !containsAlwaysCall(child))
      ) {
        hasDirectStatus = true;
      }
      if (!coverTermConds.has(termExpr)) {
        coverTermConds.set(termExpr, child);
      }
    }
    coverEntries.push({
      terms,
      hasDirectStatus,
      pureStatusMask: hasPureStatus && !hasComplexStatus
        ? statusMask
        : undefined,
      nonStatusTerms,
    });
  };
  for (const c of rawInput) {
    const allowTautologyStatus = !synthesizedDirectExprs?.has(c.toExpression());
    addCover(c, allowTautologyStatus);
    if (allowTautologyStatus && containsStatusCheck(c)) {
      // distribute and expand raw explicit status branches before
      // `simplifyOrBranches` so explicit `always()` on factored branches
      // preserves `hasDirectStatus` without admitting `complementEliminate`-
      // synthesized `always()`
      for (const dist of distributeStatusDisjuncts(c, 256, false)) {
        addCover(deduplicateAndTerms(dist), true);
        for (const exp of expandOrBranches(dist, 32, false)) {
          addCover(deduplicateAndTerms(exp), true);
        }
      }
    }
  }
  for (const c of simplifiedInput) addCover(c, false);
  for (const c of factoredSimplified) addCover(c, false);
  for (const c of unexpandedInput) addCover(c, false);
  for (const c of rawBranches) addCover(c, false);
  for (const c of factoredRaw) addCover(c, false);
  for (const c of expandedInput) addCover(c, false);
  for (const c of mergedBranches) addCover(c, false);
  for (const c of factoredMerged) addCover(c, false);
  if (
    needHasStatus &&
    extraAbsorptionNonStatus &&
    extraAbsorptionNonStatus.length > 0
  ) {
    const rawStatusOnly = rawInput.filter(containsStatusCheck);
    if (rawStatusOnly.length > 0 && rawStatusOnly.length < rawInput.length) {
      const simpStatusOnly = simplifyOrBranches(rawStatusOnly);
      for (const c of simpStatusOnly) addCover(c, false);
      for (const c of factorReduced(simpStatusOnly)) addCover(c, false);
    }
  }
  if (hasWrappers) {
    // expand wrapper-bearing disjunctions solely for boolean coverage without
    // re-running complement elimination so wrapped branches cannot synthesize
    // `always()` or merge non-mergeable complements
    for (const c of [...mergedBranches, ...factoredMerged]) {
      for (const dist of distributeStatusDisjuncts(c, 256, false)) {
        for (const exp of expandOrBranches(dist, 32, false)) {
          addCover(deduplicateAndTerms(exp), false);
        }
      }
    }
  }

  let hasUnabsorbedStatusCover = false;
  if (statusSource !== undefined) {
    if (statusSource.length > 0) {
      const statusRaw = statusSource
        .flatMap((c) =>
          hasWrapperOnlySources(c, "||") ? [c] : c[internal.flattenOr]()
        )
        .map(deduplicateAndTerms);
      const statusSimp = simplifyOrBranches(statusRaw);
      if (statusSimp.some(containsStatusCheck)) {
        const { statusKept } = filterUnsubsumedStatusBranches(
          statusRaw,
          statusSimp,
          extraAbsorptionNonStatus,
        );
        hasUnabsorbedStatusCover = statusKept.length > 0;
      }
    }
  } else if (mergedHasStatus) {
    const { statusKept } = filterUnsubsumedStatusBranches(
      rawInput,
      simplifiedInput,
      extraAbsorptionNonStatus,
    );
    hasUnabsorbedStatusCover = statusKept.length > 0;
  }

  if (
    coverEntries.some(
      (cover) =>
        cover.terms.size === 0 &&
        (!needHasStatus || hasUnabsorbedStatusCover || cover.hasDirectStatus),
    )
  ) {
    return true;
  }
  if (isAlwaysTrue(need)) {
    let emptyMask = 0;
    for (const cover of coverEntries) {
      if (
        cover.pureStatusMask !== undefined &&
        cover.nonStatusTerms.size === 0
      ) {
        emptyMask |= cover.pureStatusMask;
      }
    }
    return (emptyMask & STATUS_SUCCESS) === STATUS_SUCCESS;
  }

  let complementPairs: [string, string, boolean][] | undefined;
  const getComplementPairs = (): readonly [string, string, boolean][] => {
    if (complementPairs) return complementPairs;
    complementPairs = [];
    const entries = [...coverTermConds.entries()];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        if (areComplements(entries[i][1], entries[j][1])) {
          complementPairs.push([
            entries[i][0],
            entries[j][0],
            containsStatusCheck(entries[i][1]) ||
            containsStatusCheck(entries[j][1]),
          ]);
        }
      }
    }
    return complementPairs;
  };

  const statusMaskOfTerms = (
    nbTerms: ReadonlySet<string>,
    requireStatus: boolean,
  ): { mask: number; nonStatus: Set<string> } | undefined => {
    let mask = STATUS_ALL;
    let hasPure = false;
    const nonStatus = new Set<string>();
    for (const t of nbTerms) {
      const m = t === "always()"
        ? STATUS_ALL
        : t === "success()"
        ? STATUS_SUCCESS
        : t === "failure()"
        ? STATUS_FAILURE
        : t === "cancelled()"
        ? STATUS_CANCELLED
        : t === "!success()"
        ? STATUS_FAILURE | STATUS_CANCELLED
        : t === "!failure()"
        ? STATUS_SUCCESS | STATUS_CANCELLED
        : t === "!cancelled()"
        ? STATUS_SUCCESS | STATUS_FAILURE
        : undefined;
      if (m !== undefined) {
        mask &= m;
        hasPure = true;
      } else if (
        /(?:^|[^A-Za-z0-9_.-])(?:always|success|failure|cancelled)\s*\(/i.test(
          t.replace(/'(?:''|[^'])*'/g, "''"),
        )
      ) {
        return undefined;
      } else {
        nonStatus.add(t);
      }
    }
    if (hasPure) return { mask, nonStatus };
    return {
      mask: requireStatus ? STATUS_ALL : STATUS_SUCCESS,
      nonStatus,
    };
  };

  const termsCoveredDirect = (
    nbTerms: Set<string>,
    requireStatus: boolean,
  ): boolean => {
    if (
      coverEntries.some(
        (cover) =>
          (!requireStatus || hasUnabsorbedStatusCover ||
            cover.hasDirectStatus) &&
          isSubsetOf(cover.terms, nbTerms),
      )
    ) {
      return true;
    }
    const needStatus = statusMaskOfTerms(nbTerms, requireStatus);
    if (!needStatus || needStatus.mask === 0) return false;
    let coveredMask = 0;
    for (const cover of coverEntries) {
      if (
        cover.pureStatusMask !== undefined &&
        cover.pureStatusMask !== 0 &&
        (!requireStatus || hasUnabsorbedStatusCover || cover.hasDirectStatus) &&
        isSubsetOf(cover.nonStatusTerms, needStatus.nonStatus)
      ) {
        if ((cover.pureStatusMask & needStatus.mask) === needStatus.mask) {
          return true;
        }
        if (!requireStatus || hasUnabsorbedStatusCover) {
          coveredMask |= cover.pureStatusMask;
          if ((coveredMask & needStatus.mask) === needStatus.mask) return true;
        }
      }
    }
    return false;
  };

  // resolve subsumed complement splits (e.g. `k || (x && !k)` covering `x`)
  // by case-splitting on complementary literals present in `coverEntries`;
  // skip status-check complement pairs when `hasUnabsorbedStatusCover` is
  // false so subsumed status branches (e.g. `x && failure()` + `x && !failure()`)
  // cannot re-synthesize `always()` via case-splitting
  const termsCovered = (
    nbTerms: Set<string>,
    requireStatus: boolean,
    depth = 3,
  ): boolean => {
    if (termsCoveredDirect(nbTerms, requireStatus)) return true;
    if (depth <= 0 || coverEntries.length < 2) return false;
    const pairs = getComplementPairs();
    const effectiveDepth = pairs.length > 8 ? Math.min(depth, 2) : depth;
    if (effectiveDepth <= 0) return false;
    for (const [pos, neg, isStatusPair] of pairs) {
      if (isStatusPair && requireStatus && !hasUnabsorbedStatusCover) continue;
      if (nbTerms.has(pos) || nbTerms.has(neg)) continue;
      const withPos = new Set(nbTerms);
      withPos.add(pos);
      if (!termsCovered(withPos, requireStatus, effectiveDepth - 1)) continue;
      const withNeg = new Set(nbTerms);
      withNeg.add(neg);
      if (termsCovered(withNeg, requireStatus, effectiveDepth - 1)) return true;
    }
    return false;
  };

  const coverTermSet = new Set(coverTermConds.keys());
  const isBranchCovered = (rawNb: Condition): boolean => {
    const nb = deduplicateAndTerms(rawNb);
    if (isAlwaysFalse(nb)) return true;
    const budget = { remaining: MAX_OR_COVER_STEPS };
    const check = (children: readonly Condition[]): boolean => {
      if (children.some(isAlwaysFalse)) return true;
      const terms = new Set(children.map((c) => c.toExpression()));
      if (termsCovered(terms, needHasStatus)) return true;

      // recursive OR-cover fallback when `nb` stayed unexpanded due to branch cap
      for (const idx of orderedDisjunctIndices(children, coverTermSet)) {
        if (budget.remaining <= 0) break;
        budget.remaining--;
        const disjunctBranches = children[idx][internal.flattenOr]();
        const rest = children.filter((_, k) => k !== idx);
        let allSubCovered = true;
        for (const sub of disjunctBranches) {
          const next = dedupAndChildren([
            ...sub[internal.flattenAnd](),
            ...rest,
          ]);
          if (!check(next)) {
            allSubCovered = false;
            break;
          }
        }
        if (allSubCovered) return true;
      }
      return false;
    };
    return check(dedupAndChildren(nb[internal.flattenAnd]()));
  };

  if (need[internal.flattenOr]().every(isBranchCovered)) return true;
  for (const nb of expandOrBranches(need)) {
    if (!isBranchCovered(nb)) return false;
  }
  return true;
}

function containsAlwaysCall(condition: Condition): boolean {
  const withoutStrings = condition.toExpression().replace(
    /'(?:''|[^'])*'/g,
    "''",
  );
  return /(?:^|[^A-Za-z0-9_.-])always\s*\(/i.test(withoutStrings);
}

// mirror `applyAbsorption`: check Phase C (`disjunctiveImplies`) only on
// pre-distribution, pre-expansion status branches from `sourceBranches`
// (`rawInput` when `simplifiedInput` synthesized `always()` without an
// explicit `always()` in `rawInput`, otherwise `simplifiedInput`), then check
// Phase A / Phase B (`isSubsetOf` / `terms.has` and recursive OR-cover) on
// surviving status branches with wrapper sources intact
function filterUnsubsumedStatusBranches(
  rawInput: readonly Condition[],
  simplifiedInput: readonly Condition[],
  extraAbsorptionNonStatus?: readonly Condition[],
): { nonStatusKept: Condition[]; statusKept: Condition[] } {
  const hasSynthesizedAlways =
    simplifiedInput.some((c) => c.toExpression() === "always()") &&
    !rawInput.some((c) => c.toExpression() === "always()");
  const sourceBranches = hasSynthesizedAlways ? rawInput : simplifiedInput;
  const nonStatusEntries: {
    cond: Condition;
    expr: string;
    terms: Set<string>;
  }[] = [];
  const nonStatusAtomSet = new Set<string>();
  const seenNonStatus = new Set<string>();
  const addNonStatus = (c: Condition) => {
    const d = deduplicateAndTerms(c);
    if (isAlwaysFalse(d) || isAlwaysTrue(d) || containsStatusCheck(d)) return;
    const expr = d.toExpression();
    if (seenNonStatus.has(expr)) return;
    seenNonStatus.add(expr);
    const terms = new Set(d[internal.getAndTerms]());
    nonStatusEntries.push({ cond: d, expr, terms });
    nonStatusAtomSet.add(expr);
    for (const t of terms) nonStatusAtomSet.add(t);
  };
  for (const c of rawInput) addNonStatus(c);
  for (const c of simplifiedInput) addNonStatus(c);
  for (const c of collectAbsorptionNonStatus(sourceBranches)) {
    addNonStatus(c);
  }
  if (extraAbsorptionNonStatus) {
    for (const c of extraAbsorptionNonStatus) addNonStatus(c);
  }

  const isDirectlySubsumedByPhaseC = (cond: Condition): boolean => {
    if (hasWrapperOnlySources(cond, "&&")) return false;
    const children = dedupAndChildren(cond[internal.flattenAnd]());
    const terms = new Set(children.map((ch) => ch.toExpression()));
    return nonStatusEntries.some(
      ({ cond: uCond, terms: uTerms }) =>
        !children.some(
          (ch) =>
            !uTerms.has(ch.toExpression()) && hasAnyWrapperOnlySources(ch),
        ) &&
        disjunctiveImplies(uCond, terms, { remaining: MAX_OR_COVER_STEPS }),
    );
  };

  const nonStatusKept: Condition[] = [];
  const statusConds: Condition[] = [];
  for (const c of sourceBranches) {
    if (!containsStatusCheck(c)) {
      if (!isAlwaysFalse(c)) nonStatusKept.push(c);
      continue;
    }
    if (isDirectlySubsumedByPhaseC(c)) continue;
    for (const dist of distributeStatusDisjuncts(c, 256, true)) {
      for (const expanded of expandOrBranches(dist, 32, true)) {
        const d = deduplicateAndTerms(expanded);
        if (isDeadCondition(d) || isContradictoryCondition(d)) continue;
        if (containsStatusCheck(d)) statusConds.push(d);
        else {
          addNonStatus(d);
          nonStatusKept.push(d);
        }
      }
    }
  }
  const isSubsumedByNonStatus = (cond: Condition): boolean => {
    if (hasWrapperOnlySources(cond, "&&")) return false;
    const budget = { remaining: MAX_OR_COVER_STEPS };
    const check = (children: readonly Condition[]): boolean => {
      const terms = new Set(children.map((c) => c.toExpression()));
      if (
        nonStatusEntries.some(
          ({ expr: uExpr, terms: uTerms }) =>
            (isSubsetOf(uTerms, terms) || terms.has(uExpr)) &&
            !children.some(
              (c) =>
                !uTerms.has(c.toExpression()) &&
                c.toExpression() !== uExpr &&
                hasAnyWrapperOnlySources(c),
            ),
        )
      ) {
        return true;
      }
      for (const idx of orderedDisjunctIndices(children, nonStatusAtomSet)) {
        const disjunct = children[idx];
        const disjunctBranches = disjunct[internal.flattenOr]();
        if (hasWrapperOnlySources(disjunct, "||")) continue;
        if (disjunctBranches.some((o) => hasWrapperOnlySources(o, "&&"))) {
          continue;
        }
        if (budget.remaining <= 0) break;
        budget.remaining--;
        const rest = children.filter((_, k) => k !== idx);
        let allSubCovered = true;
        for (const sub of disjunctBranches) {
          const next = dedupAndChildren([
            ...sub[internal.flattenAnd](),
            ...rest,
          ]);
          if (!check(next)) {
            allSubCovered = false;
            break;
          }
        }
        if (allSubCovered) return true;
      }
      return false;
    };
    return check(dedupAndChildren(cond[internal.flattenAnd]()));
  };
  const statusKept = statusConds.filter((c) => !isSubsumedByNonStatus(c));
  return { nonStatusKept, statusKept };
}

/**
 * Distributes outer AND-factors across any disjunctive child containing a
 * status check (keeping non-status factored conjuncts unexpanded) so
 * common-factor-wrapped expressions such as `common && (y0 || ... || (y0 && failure()))`
 * expose their individual non-status and status branches without blowing up
 * unrelated factored conjuncts.
 */
function distributeStatusDisjuncts(
  cond: Condition,
  maxBranches = 256,
  preserveWrappers = false,
): Condition[] {
  const result: Condition[] = [];
  const queue: Condition[] = preserveWrappers &&
      hasWrapperOnlySources(cond, "||")
    ? [cond]
    : [...cond[internal.flattenOr]()];
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    if (preserveWrappers && hasWrapperOnlySources(cur, "&&")) {
      result.push(cur);
      continue;
    }
    const children = cur[internal.flattenAnd]();
    const statusDisjIdx = children.findIndex(
      (c) =>
        c[internal.flattenOr]().length > 1 &&
        containsStatusCheck(c) &&
        !(preserveWrappers && hasAnyWrapperOnlySources(c)),
    );
    if (statusDisjIdx === -1) {
      result.push(cur);
      continue;
    }
    const disjBranches = children[statusDisjIdx][internal.flattenOr]();
    const pending = queue.length - i - 1;
    if (result.length + pending + disjBranches.length > maxBranches) {
      result.push(cur);
      continue;
    }
    const rest = children.filter((_, k) => k !== statusDisjIdx);
    for (const sub of disjBranches) {
      let combined: ConditionLike | undefined = sub;
      for (const r of rest) {
        combined = combineAndConditions(r, combined);
        if (combined == null || isDeadCondition(combined)) break;
      }
      if (combined != null && !isDeadCondition(combined)) {
        queue.push(toCondition(combined));
      }
    }
  }
  return result.length > 0 ? result : [conditions.isFalse()];
}

/**
 * Returns indices of disjunctive children in `children` that contain at least
 * one term from `knownTerms`, ordered by:
 * 1. disjuncts not in `knownTerms` where every OR-branch contains a known term,
 * 2. disjuncts not in `knownTerms` where at least one OR-branch contains a known term,
 * 3. disjuncts present as whole terms in `knownTerms` that also contain a known term.
 *
 * Disjuncts with no sub-term in `knownTerms` are omitted because splitting
 * them cannot introduce any term needed to form a subset cover.
 */
function orderedDisjunctIndices(
  children: readonly Condition[],
  knownTerms: ReadonlySet<string>,
): number[] {
  const allBranchesMatch: number[] = [];
  const someBranchMatches: number[] = [];
  const alreadyKnown: number[] = [];
  for (let idx = 0; idx < children.length; idx++) {
    const child = children[idx];
    const branches = child[internal.flattenOr]();
    if (branches.length <= 1) continue;
    let matchedCount = 0;
    for (const b of branches) {
      if (containsKnownTerm(b, knownTerms)) matchedCount++;
    }
    if (matchedCount === 0) continue;
    if (knownTerms.has(child.toExpression())) {
      alreadyKnown.push(idx);
    } else if (matchedCount === branches.length) {
      allBranchesMatch.push(idx);
    } else {
      someBranchMatches.push(idx);
    }
  }
  return [...allBranchesMatch, ...someBranchMatches, ...alreadyKnown];
}

function containsKnownTerm(
  cond: Condition,
  knownTerms: ReadonlySet<string>,
): boolean {
  for (const b of cond[internal.flattenOr]()) {
    for (const c of b[internal.flattenAnd]()) {
      if (knownTerms.has(c.toExpression())) return true;
      if (
        c[internal.flattenOr]().length > 1 &&
        containsKnownTerm(c, knownTerms)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Splits a condition into disjunctive branches, recursively distributing small
 * OR-children inside AND conjunctions. When `preserveWrappers` is true,
 * `||`-wrappers, `&&`-wrappers, and wrapper-bearing terms are kept intact
 * without splitting or rebuilding. If expanding an individual branch would
 * exceed `maxBranches`, only that branch is left unexpanded so earlier expanded
 * branches are preserved.
 */
function expandOrBranches(
  cond: Condition,
  maxBranches = 32,
  preserveWrappers = false,
): Condition[] {
  const topBranches = preserveWrappers && hasWrapperOnlySources(cond, "||")
    ? [cond]
    : cond[internal.flattenOr]();
  const result: Condition[] = [];
  for (const branch of topBranches) {
    if (preserveWrappers && hasWrapperOnlySources(branch, "&&")) {
      result.push(branch);
      continue;
    }
    const andTerms = branch[internal.flattenAnd]();
    const budget = maxBranches - result.length;
    if (andTerms.length <= 1 || budget <= 1) {
      result.push(branch);
      continue;
    }
    let acc: Condition[] = [];
    let overflow = false;
    let expandedAny = false;
    for (const term of andTerms) {
      // keep wrapper-bearing terms intact when preserving wrappers so
      // distribution never strips or decouples wrapper guards
      const subOr = preserveWrappers && hasAnyWrapperOnlySources(term)
        ? [term]
        : expandOrBranches(term, budget, preserveWrappers);
      if (subOr.length > 1 || (subOr.length === 1 && subOr[0] !== term)) {
        expandedAny = true;
      }
      if (acc.length === 0) {
        if (subOr.length > budget) {
          overflow = true;
          break;
        }
        acc = [...subOr];
      } else {
        if (acc.length * subOr.length > budget) {
          overflow = true;
          break;
        }
        const next: Condition[] = [];
        for (const prefix of acc) {
          for (const s of subOr) {
            const combined = combineAndConditions(prefix, s);
            if (combined != null && !isDeadCondition(combined)) {
              next.push(toCondition(combined));
            }
          }
        }
        acc = next;
        if (acc.length === 0) break;
      }
    }
    if (overflow || !expandedAny) {
      result.push(branch);
    } else {
      for (const expanded of acc) result.push(expanded);
    }
  }
  return result.length > 0 ? result : [conditions.isFalse()];
}

/**
 * Prefers dead edges whose source was not widened by another dead edge in the
 * same simulation pass, so cascading victims of a stale Round-0 edge are not
 * permanently excluded alongside the stale edge that killed them.
 */
function filterUntaintedDeadEdges(
  deadEdges: StepEdge[],
  sim: DependsOnSim,
  firedCondEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
): StepEdge[] {
  if (deadEdges.length <= 1) return deadEdges;
  const directTargets = new Set<Step<string>>();
  const tainted = new Set<Step<string>>();
  const queue: Step<string>[] = [];
  for (const { to } of deadEdges) {
    directTargets.add(to);
    if (!tainted.has(to)) {
      tainted.add(to);
      queue.push(to);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    const entry = sim.simEntries.get(cur);
    if (entry) {
      for (const dep of entry.deps) {
        if (!tainted.has(dep)) {
          tainted.add(dep);
          queue.push(dep);
        }
      }
    }
    const fired = firedCondEdges.get(cur);
    if (fired) {
      for (const dep of fired.keys()) {
        if (!tainted.has(dep)) {
          tainted.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  const untainted = deadEdges.filter(({ from }) => !tainted.has(from));
  if (untainted.length > 0) return untainted;
  const directUntainted = deadEdges.filter(({ from }) =>
    !directTargets.has(from)
  );
  return directUntainted.length > 0 ? directUntainted : deadEdges;
}

function buildSimAdjacency(
  sim: DependsOnSim,
  firedCondEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
  scope: ReadonlySet<Step<string>>,
): {
  fwdAdj: Map<Step<string>, Set<Step<string>>>;
  revAdj: Map<Step<string>, Set<Step<string>>>;
} {
  const fwdAdj = new Map<Step<string>, Set<Step<string>>>();
  const revAdj = new Map<Step<string>, Set<Step<string>>>();
  const addEdge = (u: Step<string>, v: Step<string>) => {
    if (!scope.has(u) || !scope.has(v)) return;
    let fwd = fwdAdj.get(u);
    if (!fwd) {
      fwd = new Set();
      fwdAdj.set(u, fwd);
    }
    fwd.add(v);
    let rev = revAdj.get(v);
    if (!rev) {
      rev = new Set();
      revAdj.set(v, rev);
    }
    rev.add(u);
  };
  for (const [u, entry] of sim.simEntries) {
    for (const dep of entry.deps) addEdge(u, dep);
    for (const dep of sim.liveSourcesOf(u)) addEdge(u, dep);
  }
  for (const [u, byTo] of firedCondEdges) {
    for (const v of byTo.keys()) addEdge(u, v);
  }
  return { fwdAdj, revAdj };
}

function reachableAvoiding(
  start: Step<string>,
  blocked: ReadonlySet<Step<string>>,
  adj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): Set<Step<string>> {
  const visited = new Set<Step<string>>();
  if (blocked.has(start)) return visited;
  visited.add(start);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const neighbors = adj.get(queue[i]);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!blocked.has(next) && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

interface FiredSimTarget {
  conds: Map<string, Condition>;
  refs: Map<StepRef<string>, Map<string, Condition>>;
}

function canReachInSim(
  sim: DependsOnSim,
  firedEdges: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, FiredSimTarget>
  >,
  start: Step<string>,
  target: Step<string>,
  scope: ReadonlySet<Step<string>>,
  startFired: FiredSimTarget,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedSteps?: ReadonlySet<Step<string>>,
): boolean {
  if (start === target) return true;
  if (excludedSteps?.has(start)) return false;
  const visited = new Set<Step<string>>();
  const nodeQueue: Step<string>[] = [];
  const seenIncoming = new Map<Step<string>, Map<string, Condition>>();
  const contextQueue: { step: Step<string>; branch: Condition }[] = [];
  const extraDeps = new Map<
    Step<string>,
    Map<Step<string>, DepEdgeConds>
  >();
  const baseSimContextsCache = new Map<Step<string>, Condition[]>();

  const mergeIncomingBranches = (
    branches: readonly Condition[],
    configHasStatus: boolean,
  ): Condition[] => {
    if (branches.length === 0) return [];
    return simplifyForwardedBranches(branches, configHasStatus);
  };

  const getBaseSimContexts = (
    step: Step<string>,
    simEntry: GraphEntry,
  ): Condition[] => {
    let cached = baseSimContextsCache.get(step);
    if (cached) return cached;
    const liveSources = new Set<StepSource>();
    for (const { source } of sim.liveStepSourcesWithContext(step)) {
      liveSources.add(source);
    }
    const rawContexts = simEntry.contexts.map(toCondition);
    const preparedContexts = stepConfigHasStatus(step)
      ? rawContexts
      : materializeImplicitSuccess(rawContexts);
    const flat: Condition[] = [];
    for (const ctx of preparedContexts) {
      for (const b of splitPropagatedOrBranches(ctx)) {
        if (!isAlwaysFalse(b)) flat.push(deduplicateAndTerms(b));
      }
    }
    const hasNonLiveStepSource = (c: Condition): boolean => {
      for (const s of c.sources) {
        if (
          isStepSource(s) &&
          !isDeadStepSource(s, forcedDropped) &&
          !liveSources.has(s)
        ) {
          return true;
        }
      }
      return false;
    };
    const deduped = deduplicateConditions(flat);
    const dedupedHasStatus = deduped.some(containsStatusCheck);
    if (deduped.some(isAlwaysTrue)) {
      cached = dedupedHasStatus
        ? [conditions.isTrue(), conditions.status.always()]
        : [conditions.isTrue()];
      baseSimContextsCache.set(step, cached);
      return cached;
    }
    if (!deduped.some(hasNonLiveStepSource)) {
      // keep pre-merge branches (e.g. `x && ok`, `x && !ok`) so duplicate
      // incoming branches deduplicate cleanly before complement elimination
      cached = deduped;
      baseSimContextsCache.set(step, cached);
      return cached;
    }
    // mirror `simplifyOrConditions` order: complement-eliminate before
    // status-check-preserving absorption so non-step merges from non-live
    // step-source branches (e.g. `x && u.u` + `x && !u.u` -> `x`) and
    // tautologies (`always()`) are preserved, while status-check step-source
    // branches absorbed only by non-status covers in pass1 stay available for
    // resurrection and branches subsumed by status-check covers stay dropped
    let isTautology = false;
    const merged = deduplicateConditions(
      complementEliminate([...deduped], () => {
        isTautology = true;
      }),
    );
    if (isTautology || merged.some(isAlwaysTrue)) {
      cached = dedupedHasStatus || merged.some(containsStatusCheck)
        ? [conditions.isTrue(), conditions.status.always()]
        : [conditions.isTrue()];
      baseSimContextsCache.set(step, cached);
      return cached;
    }
    const surviving = new Map<string, Condition>();
    const keptFromDeduped: Condition[] = [];
    for (const b of deduped) {
      if (!hasNonLiveStepSource(b)) {
        keptFromDeduped.push(b);
        surviving.set(b.toExpression(), b);
      }
    }
    const keptMergedExprs = new Set(
      deduplicateConditions(complementEliminate([...keptFromDeduped])).map(
        (c) => c.toExpression(),
      ),
    );
    for (const b of merged) {
      if (!hasNonLiveStepSource(b)) {
        const expr = b.toExpression();
        if (!keptMergedExprs.has(expr) && !surviving.has(expr)) {
          surviving.set(expr, b);
        }
      }
    }
    if (
      merged.some((b) => containsStatusCheck(b) && hasNonLiveStepSource(b))
    ) {
      const absorbed = runAbsorptionPass(
        merged.map((c) => ({
          condition: c,
          terms: new Set(c[internal.getAndTerms]()),
        })),
        true,
      );
      for (const b of absorbed) {
        if (containsStatusCheck(b) && hasNonLiveStepSource(b)) {
          const expr = b.toExpression();
          const prev = surviving.get(expr);
          surviving.set(expr, prev ? mergeDuplicateSources(prev, b) : b);
        }
      }
    }
    cached = [...surviving.values()];
    baseSimContextsCache.set(step, cached);
    return cached;
  };

  const visitNode = (step: Step<string>): boolean => {
    if (!scope.has(step)) return false;
    if (step === target) return true;
    if (!visited.has(step)) {
      visited.add(step);
      nodeQueue.push(step);
    }
    return false;
  };

  const deliverContext = (step: Step<string>, cond: Condition): boolean => {
    if (
      !scope.has(step) ||
      forcedDropped?.has(step) ||
      isDeadCondition(step.config.if) ||
      isDeadCondition(cond)
    ) {
      return false;
    }
    if (visitNode(step)) return true;
    const simEntry = sim.simEntries.get(step);
    if (simEntry?.hasUnconditionalContext || simEntry?.hasUnconditionalLeaf) {
      return false;
    }

    let byExpr = seenIncoming.get(step);
    if (!byExpr) {
      byExpr = new Map();
      seenIncoming.set(step, byExpr);
    }
    for (const branch of splitPropagatedOrBranches(cond)) {
      const expr = branch.toExpression();
      const prev = byExpr.get(expr);
      const next = prev ? mergeDuplicateSources(prev, branch) : branch;
      if (next === prev) continue;
      byExpr.set(expr, next);
      contextQueue.push({ step, branch: next });
    }
    return false;
  };

  const forwardBranchDownEdge = (
    owner: Step<string>,
    branch: Condition,
    dep: Step<string>,
    edgeConds: DepEdgeCondList | undefined,
  ): boolean => {
    if (isDeadCondition(owner.config.if)) return false;
    const baseCtx = combineAndConditions(
      propagatableCondition(branch),
      propagatableConfigIf(owner),
    );
    if (edgeConds == null) {
      if (baseCtx != null && !isDeadCondition(baseCtx)) {
        return deliverContext(dep, toCondition(baseCtx));
      }
      return false;
    }
    for (const edgeCond of edgeConds) {
      if (edgeCond == null) {
        if (
          baseCtx != null &&
          !isDeadCondition(baseCtx) &&
          deliverContext(dep, toCondition(baseCtx))
        ) {
          return true;
        }
        continue;
      }
      const childCtx = combineAndConditions(baseCtx, edgeCond);
      if (
        childCtx != null &&
        !isDeadCondition(childCtx) &&
        deliverContext(dep, toCondition(childCtx))
      ) {
        return true;
      }
    }
    return false;
  };

  const addExtraDep = (
    owner: Step<string>,
    dep: Step<string>,
    relativeCond?: ConditionLike,
  ): boolean => {
    if (!scope.has(owner) || !scope.has(dep) || excludedSteps?.has(owner)) {
      return false;
    }
    if (visitNode(dep)) return true;
    const simEntry = sim.simEntries.get(owner);
    const prevConds = extraDeps.get(owner)?.get(dep) ??
      (simEntry?.deps.has(dep)
        ? (simEntry.depEdgeConditions.get(dep) ?? UNGUARDED_DEP_EDGE)
        : undefined);
    const { next: nextConds, changed, added: newEdgeConds } = mergeDepEdgeConds(
      prevConds,
      relativeCond,
    );
    if (!changed) return false;
    let byDep = extraDeps.get(owner);
    if (!byDep) {
      byDep = new Map();
      extraDeps.set(owner, byDep);
    }
    byDep.set(dep, nextConds);
    if (newEdgeConds === undefined) return false;
    const ownerProp = sim.propagatedOf(owner);
    const ownerByExpr = seenIncoming.get(owner);
    if (
      (ownerProp && ownerProp.length > 0) ||
      ownerByExpr
    ) {
      const ownerBase = ownerProp ?? [];
      const ownerBranches = ownerByExpr ? [...ownerByExpr.values()] : [];
      const combined = [...ownerBase, ...ownerBranches];
      const ownerCfgHasStatus = stepConfigHasStatus(owner);
      const toForward = deduplicateConditions([
        ...ownerBranches,
        ...(ownerBranches.length > 1
          ? mergeIncomingBranches(ownerBranches, ownerCfgHasStatus)
          : []),
        ...mergeIncomingBranches(combined, ownerCfgHasStatus),
      ]);
      for (const branch of toForward) {
        if (forwardBranchDownEdge(owner, branch, dep, newEdgeConds)) {
          return true;
        }
      }
    }
    return false;
  };

  const walkDep = (
    rawItem: StepLike,
    parent: Step<string>,
    relCond?: ConditionLike,
    ctx?: ConditionLike,
  ): { reached: boolean; contributed: Step<string>[] } => {
    const item = normalizeStepLike(rawItem);
    if (item instanceof StepRef) {
      const nextRel = combineAndConditions(relCond, item.condition);
      const nextCtx = ctx != null
        ? combineAndConditions(ctx, item.condition)
        : undefined;
      if (isDeadCondition(nextRel) || isDeadCondition(nextCtx)) {
        return { reached: false, contributed: [] };
      }
      if (item.step.children.length > 0) {
        const contributed: Step<string>[] = [];
        for (const child of item.step.children) {
          const res = walkDep(child, parent, nextRel, nextCtx);
          if (res.reached) return { reached: true, contributed };
          contributed.push(...res.contributed);
        }
        const subCtx = nextCtx != null
          ? propagatableRunCondition(
            item.step,
            forcedDropped,
            propagatableCondition(nextCtx),
          )
          : undefined;
        for (const dep of item.dependencies) {
          for (const s of contributed) {
            if (excludedSteps?.has(s)) continue;
            if (walkDep(dep, s, undefined, subCtx).reached) {
              return { reached: true, contributed };
            }
          }
        }
        return { reached: false, contributed };
      }
      if (isDeadStepRef(item, forcedDropped)) {
        return { reached: false, contributed: [] };
      }
      const depStep = item.step;
      if (addExtraDep(parent, depStep, nextRel)) {
        return { reached: true, contributed: [depStep] };
      }
      if (nextCtx != null && deliverContext(depStep, toCondition(nextCtx))) {
        return { reached: true, contributed: [depStep] };
      }
      if (!excludedSteps?.has(depStep)) {
        const subCtx = nextCtx != null
          ? combineAndConditions(
            propagatableCondition(nextCtx),
            propagatableConfigIf(depStep),
          )
          : undefined;
        for (const dep of item.dependencies) {
          if (walkDep(dep, depStep, undefined, subCtx).reached) {
            return { reached: true, contributed: [depStep] };
          }
        }
      }
      return { reached: false, contributed: [depStep] };
    }
    if (item.children.length > 0) {
      const contributed: Step<string>[] = [];
      for (const child of item.children) {
        const res = walkDep(child, parent, relCond, ctx);
        if (res.reached) return { reached: true, contributed };
        contributed.push(...res.contributed);
      }
      return { reached: false, contributed };
    }
    if (forcedDropped?.has(item) || isDeadCondition(item.config.if)) {
      return { reached: false, contributed: [] };
    }
    if (addExtraDep(parent, item, relCond)) {
      return { reached: true, contributed: [item] };
    }
    if (ctx != null && deliverContext(item, toCondition(ctx))) {
      return { reached: true, contributed: [item] };
    }
    return { reached: false, contributed: [item] };
  };

  if (visitNode(start)) return true;
  for (const cond of startFired.conds.values()) {
    if (deliverContext(start, cond)) return true;
  }
  for (const [ref, refConds] of startFired.refs) {
    if (ref.dependencies.length === 0 || isDeadStepRef(ref, forcedDropped)) {
      continue;
    }
    for (const cond of refConds.values()) {
      const refDepCtx = combineAndConditions(
        propagatableCondition(cond),
        propagatableConfigIf(start),
      );
      for (const dep of ref.dependencies) {
        if (walkDep(dep, start, undefined, refDepCtx).reached) return true;
      }
    }
  }

  let nodeIdx = 0;
  let ctxIdx = 0;
  while (nodeIdx < nodeQueue.length || ctxIdx < contextQueue.length) {
    while (nodeIdx < nodeQueue.length) {
      const cur = nodeQueue[nodeIdx++];
      if (excludedSteps?.has(cur)) continue;
      const entry = sim.simEntries.get(cur);
      if (entry) {
        for (const dep of entry.deps) {
          if (visitNode(dep)) return true;
        }
      }
      for (const dep of sim.liveSourcesOf(cur)) {
        if (visitNode(dep)) return true;
      }
      const curFired = firedEdges.get(cur);
      if (curFired) {
        for (const dep of curFired.keys()) {
          if (visitNode(dep)) return true;
        }
      }
    }
    while (ctxIdx < contextQueue.length) {
      const { step, branch } = contextQueue[ctxIdx++];
      if (excludedSteps?.has(step)) continue;
      const simEntry = sim.simEntries.get(step);
      const incomingByExpr = seenIncoming.get(step);
      const allIncoming = incomingByExpr
        ? [...incomingByExpr.values()]
        : [branch];
      let effective: Condition | undefined;
      if (simEntry) {
        effective = effectiveConditionOf(step, {
          ...simEntry,
          contexts: [...getBaseSimContexts(step, simEntry), ...allIncoming],
        });
      } else {
        effective = effectiveConditionOf(step, {
          deps: new Set(),
          depEdgeConditions: new Map(),
          afterDeps: new Set(),
          contexts: allIncoming,
        });
      }
      const propagateEffectiveSources = (
        eff: Condition | undefined,
        onlyFrom?: ReadonlySet<ExpressionSource>,
      ): boolean => {
        if (eff == null || isAlwaysFalse(eff) || isAlwaysTrue(eff)) {
          return false;
        }
        let depCtx: Condition | undefined;
        for (const s of eff.sources) {
          if (!isStepSource(s) || isDeadStepSource(s, forcedDropped)) continue;
          const srcStep = stepOfSource(s);
          if (
            onlyFrom &&
            (!onlyFrom.has(s) || sim.isPreservedExcluded(step, srcStep))
          ) {
            continue;
          }
          depCtx ??= toCondition(propagatableCondition(eff)!);
          const targetCond = s instanceof StepRef && s.condition != null
            ? toCondition(combineAndConditions(depCtx, s.condition)!)
            : depCtx;
          if (isDeadCondition(targetCond)) continue;
          if (deliverContext(srcStep, targetCond)) return true;
          if (
            s instanceof StepRef &&
            s.dependencies.length > 0 &&
            !excludedSteps?.has(srcStep) &&
            !isDeadStepRef(s, forcedDropped)
          ) {
            const refDepCtx = combineAndConditions(
              propagatableCondition(targetCond),
              propagatableConfigIf(srcStep),
            );
            for (const dep of s.dependencies) {
              if (walkDep(dep, srcStep, undefined, refDepCtx).reached) {
                return true;
              }
            }
          }
        }
        return false;
      };
      if (propagateEffectiveSources(effective)) return true;
      // preserve StepRef.if step-output contexts on `branch` against Phase-2
      // widening in `simEntry` or earlier incoming branches
      if (
        !simEntry?.hasUnconditionalContext &&
        !simEntry?.hasUnconditionalLeaf &&
        hasLiveStepSource(branch, forcedDropped)
      ) {
        const basePhase1 = simEntry ? sim.phase1ContextsOf(step) : undefined;
        const preservedEff = effectiveConditionOf(step, {
          deps: simEntry?.deps ?? new Set(),
          depEdgeConditions: simEntry?.depEdgeConditions ?? new Map(),
          afterDeps: simEntry?.afterDeps ?? new Set(),
          contexts: basePhase1 ? [...basePhase1, branch] : [branch],
        });
        if (propagateEffectiveSources(preservedEff, branch.sources)) {
          return true;
        }
      }
      // forward `branch`, merges among `allIncoming`, and any new branches
      // produced by combining `sim.propagatedOf(step)` with `allIncoming`
      // (mirroring `forwardStep` without re-forwarding unchanged `sim` branches)
      const stepCfgHasStatus = stepConfigHasStatus(step);
      const forwardList: Condition[] = [branch];
      if (allIncoming.length > 1) {
        forwardList.push(
          ...mergeIncomingBranches(allIncoming, stepCfgHasStatus),
        );
      }
      const simProp = sim.propagatedOf(step);
      if (simProp && simProp.length > 0) {
        const baseMergedByExpr = new Map<string, Condition>();
        for (const base of mergeIncomingBranches(simProp, stepCfgHasStatus)) {
          baseMergedByExpr.set(base.toExpression(), base);
        }
        for (
          const merged of mergeIncomingBranches(
            [...simProp, ...allIncoming],
            stepCfgHasStatus,
          )
        ) {
          const basePrev = baseMergedByExpr.get(merged.toExpression());
          if (
            !basePrev || mergeDuplicateSources(basePrev, merged) !== basePrev
          ) {
            forwardList.push(merged);
          }
        }
      }
      const forwardBranches = forwardList.length > 1
        ? deduplicateConditions(forwardList)
        : forwardList;
      const curExtra = extraDeps.get(step);
      if (simEntry) {
        for (const dep of simEntry.deps) {
          if (curExtra?.has(dep)) continue;
          const edgeConds = simEntry.depEdgeConditions.get(dep)?.live;
          for (const fwd of forwardBranches) {
            if (forwardBranchDownEdge(step, fwd, dep, edgeConds)) return true;
          }
        }
      }
      if (curExtra) {
        for (const [dep, edgeConds] of curExtra) {
          for (const fwd of forwardBranches) {
            if (forwardBranchDownEdge(step, fwd, dep, edgeConds.live)) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

function collectLiveSimRefDeps(
  sim: DependsOnSim,
  scope: ReadonlySet<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
): Map<Step<string>, Set<Step<string>>> {
  const result = new Map<Step<string>, Set<Step<string>>>();
  const walkDep = (
    rawItem: StepLike,
    owner: Step<string>,
    ctx?: ConditionLike,
  ): Step<string>[] => {
    const item = normalizeStepLike(rawItem);
    if (item instanceof StepRef) {
      const nextCtx = ctx != null
        ? combineAndConditions(ctx, item.condition)
        : item.condition;
      if (isDeadCondition(nextCtx)) return [];
      if (item.step.children.length > 0) {
        const contributed: Step<string>[] = [];
        for (const child of item.step.children) {
          contributed.push(...walkDep(child, owner, nextCtx));
        }
        const subCtx = nextCtx != null
          ? propagatableRunCondition(
            item.step,
            forcedDropped,
            propagatableCondition(nextCtx),
          )
          : undefined;
        for (const dep of item.dependencies) {
          for (const s of contributed) {
            walkDep(dep, s, subCtx);
          }
        }
        return contributed;
      }
      if (isDeadStepRef(item, forcedDropped)) return [];
      const depStep = item.step;
      if (scope.has(owner) && scope.has(depStep)) {
        addPin(result, { from: owner, to: depStep });
      }
      const subCtx = nextCtx != null
        ? combineAndConditions(
          propagatableCondition(nextCtx),
          propagatableConfigIf(depStep),
        )
        : undefined;
      for (const dep of item.dependencies) {
        walkDep(dep, depStep, subCtx);
      }
      return [depStep];
    }
    if (item.children.length > 0) {
      const contributed: Step<string>[] = [];
      for (const child of item.children) {
        contributed.push(...walkDep(child, owner, ctx));
      }
      return contributed;
    }
    if (
      forcedDropped?.has(item) ||
      isDeadCondition(item.config.if) ||
      isDeadCondition(ctx)
    ) {
      return [];
    }
    if (scope.has(owner) && scope.has(item)) {
      addPin(result, { from: owner, to: item });
    }
    return [item];
  };

  for (const step of sim.simEntries.keys()) {
    for (
      const { source, depContext } of sim.liveStepSourcesWithContext(step)
    ) {
      if (!(source instanceof StepRef) || source.dependencies.length === 0) {
        continue;
      }
      if (isDeadStepRef(source, forcedDropped)) continue;
      const target = source.step;
      const targetCond = source.condition != null
        ? toCondition(combineAndConditions(depContext, source.condition)!)
        : depContext;
      if (isDeadCondition(targetCond)) continue;
      const refDepCtx = combineAndConditions(
        propagatableCondition(targetCond),
        propagatableConfigIf(target),
      );
      for (const dep of source.dependencies) {
        walkDep(dep, target, refDepCtx);
      }
    }
  }
  return result;
}

interface PreservedContextEntry {
  cond: Condition;
  senders: Map<Step<string>, Map<string, Condition>>;
}

interface DependsOnSim {
  simEntries: Map<Step<string>, GraphEntry>;
  activatedRefDeps: Map<Step<string>, Set<Step<string>>>;
  setPreventCycleContextAbsorption: (
    enabled: boolean,
    excludedPreservedEdges?: ReadonlyMap<
      Step<string>,
      ReadonlySet<Step<string>>
    >,
  ) => void;
  preservedEntriesOf: (
    step: Step<string>,
  ) => ReadonlyMap<string, PreservedContextEntry> | undefined;
  keepFromStepBranches: () => readonly {
    cond: Condition;
    senders: ReadonlySet<Step<string>>;
  }[];
  phase1ContextsOf: (
    step: Step<string>,
  ) => readonly ConditionLike[] | undefined;
  propagatedOf: (step: Step<string>) => readonly Condition[] | undefined;
  isPreservedExcluded: (step: Step<string>, target: Step<string>) => boolean;
  liveStepSourcesWithContext: (
    step: Step<string>,
  ) => { source: StepSource; depContext: Condition }[];
  liveSourcesOf: (step: Step<string>) => Set<Step<string>>;
  isRestrictedTransferBlocked: (
    target: Step<string>,
    sender?: Step<string>,
  ) => boolean;
  filterDirectSeedBranches: (
    target: Step<string>,
    cond: Condition,
  ) => Condition | undefined;
  applyBranch: (
    target: Step<string>,
    cond: Condition,
    sender?: Step<string>,
    senderNeed?: Condition,
    edgeCond?: ConditionLike,
  ) => boolean;
  addSimEdge: (
    owner: Step<string>,
    dep: Step<string>,
    relativeCond?: ConditionLike,
  ) => boolean;
  drainDependsOn: () => boolean;
}

function runFullSccRounds(
  scope: ReadonlySet<Step<string>>,
  sim: DependsOnSim,
  excludedSteps?: ReadonlySet<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedCondEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): Map<Step<string>, Map<Step<string>, FiredSimTarget>> {
  const firedCondEdges = new Map<
    Step<string>,
    Map<Step<string>, FiredSimTarget>
  >();
  for (let round = 0; round < scope.size; round++) {
    const toApply: {
      sender: Step<string>;
      target: Step<string>;
      cond: Condition;
      senderNeed: Condition;
      edgeCond?: ConditionLike;
      ref?: StepRef<string>;
    }[] = [];
    for (const step of sim.simEntries.keys()) {
      if (excludedSteps?.has(step)) continue;
      const excluded = excludedCondEdges?.get(step);
      for (
        const { source, depContext } of sim.liveStepSourcesWithContext(step)
      ) {
        const srcStep = stepOfSource(source);
        if (!scope.has(srcStep) || excluded?.has(srcStep)) continue;
        const edgeCond = source instanceof StepRef
          ? source.condition
          : undefined;
        const targetCond = edgeCond != null
          ? toCondition(combineAndConditions(depContext, edgeCond)!)
          : depContext;
        if (isDeadCondition(targetCond)) continue;
        let byTo = firedCondEdges.get(step);
        if (!byTo) {
          byTo = new Map();
          firedCondEdges.set(step, byTo);
        }
        let fired = byTo.get(srcStep);
        if (!fired) {
          fired = { conds: new Map(), refs: new Map() };
          byTo.set(srcStep, fired);
        }
        const condExpr = targetCond.toExpression();
        const prevCond = fired.conds.get(condExpr);
        fired.conds.set(
          condExpr,
          prevCond ? mergeDuplicateSources(prevCond, targetCond) : targetCond,
        );
        if (source instanceof StepRef) {
          let refConds = fired.refs.get(source);
          if (!refConds) {
            refConds = new Map();
            fired.refs.set(source, refConds);
          }
          const prevRefCond = refConds.get(condExpr);
          refConds.set(
            condExpr,
            prevRefCond
              ? mergeDuplicateSources(prevRefCond, targetCond)
              : targetCond,
          );
        }
        toApply.push({
          sender: step,
          target: srcStep,
          cond: targetCond,
          senderNeed: depContext,
          edgeCond,
          ref: source instanceof StepRef ? source : undefined,
        });
      }
    }

    let changed = false;
    for (const { sender, target, cond, senderNeed, edgeCond } of toApply) {
      if (sim.applyBranch(target, cond, sender, senderNeed, edgeCond)) {
        changed = true;
      }
    }
    for (const { sender, target, cond, ref } of toApply) {
      if (
        ref &&
        ref.dependencies.length > 0 &&
        !excludedSteps?.has(target) &&
        !sim.isRestrictedTransferBlocked(target, sender)
      ) {
        const allowedCond = sim.filterDirectSeedBranches(target, cond);
        if (allowedCond == null) continue;
        const refDepCtx = combineAndConditions(
          propagatableCondition(allowedCond),
          propagatableConfigIf(target),
        );
        for (const dep of ref.dependencies) {
          if (
            registerSimDepTree(
              target,
              dep,
              sim,
              scope,
              forcedDropped,
              excludedSteps,
              undefined,
              refDepCtx,
            )
          ) {
            changed = true;
          }
        }
      }
    }

    if (sim.drainDependsOn()) changed = true;
    if (!changed) break;
  }
  return firedCondEdges;
}

function registerSimDepTree(
  owner: Step<string>,
  rawDep: StepLike,
  sim: DependsOnSim,
  scope: ReadonlySet<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
  excludedSteps?: ReadonlySet<Step<string>>,
  relativeCond?: ConditionLike,
  directCtx?: ConditionLike,
): boolean {
  let changed = false;
  const toPropagatable = (
    c: ConditionLike | undefined,
  ): Condition | undefined => {
    if (c == null || isDeadCondition(c)) return undefined;
    const p = propagatableCondition(c);
    return p != null && !isDeadCondition(p) ? toCondition(p) : undefined;
  };
  const walk = (
    rawItem: StepLike,
    parent: Step<string>,
    relCond?: ConditionLike,
    ctx?: ConditionLike,
    parentNeed?: Condition,
  ): Step<string>[] => {
    const item = normalizeStepLike(rawItem);
    if (item instanceof StepRef) {
      const nextRel = combineAndConditions(relCond, item.condition);
      const nextCtx = ctx != null
        ? combineAndConditions(ctx, item.condition)
        : undefined;
      if (isDeadCondition(nextRel) || isDeadCondition(nextCtx)) return [];
      if (item.step.children.length > 0) {
        const contributed: Step<string>[] = [];
        for (const child of item.step.children) {
          contributed.push(
            ...walk(child, parent, nextRel, nextCtx, parentNeed),
          );
        }
        const subCtx = nextCtx != null
          ? propagatableRunCondition(
            item.step,
            forcedDropped,
            propagatableCondition(nextCtx),
          )
          : undefined;
        const subNeed = toPropagatable(subCtx);
        for (const dep of item.dependencies) {
          for (const s of contributed) {
            if (excludedSteps?.has(s)) continue;
            walk(dep, s, undefined, subCtx, subNeed);
          }
        }
        return contributed;
      }
      if (isDeadStepRef(item, forcedDropped)) return [];
      const target = item.step;
      if (sim.isRestrictedTransferBlocked(target, parent)) return [];
      const allowedCtx = nextCtx != null && scope.has(target)
        ? sim.filterDirectSeedBranches(target, toCondition(nextCtx))
        : nextCtx;
      if (nextCtx != null && scope.has(target) && allowedCtx == null) {
        return [];
      }
      if (scope.has(target)) {
        if (sim.addSimEdge(parent, target, nextRel)) changed = true;
        if (
          allowedCtx != null &&
          sim.applyBranch(
            target,
            toCondition(allowedCtx),
            parent,
            parentNeed,
            nextRel,
          )
        ) {
          changed = true;
        }
      }
      if (!excludedSteps?.has(target)) {
        const subCtx = allowedCtx != null
          ? combineAndConditions(
            propagatableCondition(allowedCtx),
            propagatableConfigIf(target),
          )
          : undefined;
        const subNeed = toPropagatable(subCtx);
        for (const dep of item.dependencies) {
          walk(dep, target, undefined, subCtx, subNeed);
        }
      }
      return [target];
    }
    if (item.children.length > 0) {
      const contributed: Step<string>[] = [];
      for (const child of item.children) {
        contributed.push(...walk(child, parent, relCond, ctx, parentNeed));
      }
      return contributed;
    }
    if (forcedDropped?.has(item) || isDeadCondition(item.config.if)) return [];
    if (sim.isRestrictedTransferBlocked(item, parent)) return [];
    const allowedCtx = ctx != null && scope.has(item)
      ? sim.filterDirectSeedBranches(item, toCondition(ctx))
      : ctx;
    if (ctx != null && scope.has(item) && allowedCtx == null) return [];
    if (scope.has(item)) {
      if (sim.addSimEdge(parent, item, relCond)) changed = true;
      if (
        allowedCtx != null &&
        sim.applyBranch(
          item,
          toCondition(allowedCtx),
          parent,
          parentNeed,
          relCond,
        )
      ) {
        changed = true;
      }
    }
    return [item];
  };

  walk(rawDep, owner, relativeCond, directCtx, toPropagatable(directCtx));
  return changed;
}

/**
 * Computes cloned `GraphEntry` copies for `nodes` after transitively
 * forwarding pending `propagatedToNode` contexts down `dependsOn` edges within
 * `nodes`, without mutating `graph`.
 */
function forwardPendingDependsOn(
  nodes: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
): Map<Step<string>, GraphEntry> {
  let hasPendingProp = false;
  for (const step of nodes) {
    if ((propagatedToNode.get(step)?.length ?? 0) > 0) {
      hasPendingProp = true;
      break;
    }
  }
  if (!hasPendingProp) return new Map();

  const sim = createDependsOnSim(nodes, graph, propagatedToNode);
  sim.drainDependsOn();
  return sim.simEntries;
}

function createDependsOnSim(
  scope: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
  excludedSteps?: ReadonlySet<Step<string>>,
  forcedDropped?: ReadonlySet<Step<string>>,
  directSeed?: DirectSeedConfig,
): DependsOnSim {
  const simEntries = new Map<Step<string>, GraphEntry>();
  const activatedRefDeps = new Map<Step<string>, Set<Step<string>>>();
  const allPropagated = new Map<Step<string>, Condition[]>();
  const unconditionalDirty = new Set<Step<string>>();
  const dirty = new Set<Step<string>>();
  const seenBranches = new Map<Step<string>, Map<string, Condition>>();
  let preventCycleContextAbsorption = false;
  let excludedPreserved:
    | ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>
    | undefined;
  const phase1Contexts = new Map<Step<string>, ConditionLike[]>();
  const drainedPreserved: {
    target: Step<string>;
    cond: Condition;
    sender: Step<string>;
    senderNeed: Condition;
  }[] = [];
  const preservedStepContexts = new Map<
    Step<string>,
    Map<string, PreservedContextEntry>
  >();

  const directSeedRootsAllowed = (
    roots: ReadonlySet<Step<string>>,
    cfg: DirectSeedConfig,
    targetStep?: Step<string>,
  ): boolean => {
    if (cfg.onlyRoots) {
      if (roots.size === 0) return false;
      for (const r of roots) {
        if (!cfg.onlyRoots.has(r)) return false;
      }
      return true;
    }
    if (
      targetStep &&
      cfg.restrictSteps?.has(targetStep) &&
      cfg.restrictStepsOnlyRoots
    ) {
      if (roots.size === 0) return false;
      for (const r of roots) {
        if (!cfg.restrictStepsOnlyRoots.has(r)) return false;
      }
      return true;
    }
    for (const r of roots) {
      if (cfg.sharedRoots.has(r)) return false;
    }
    if (cfg.blockedRootSets) {
      for (const blocked of cfg.blockedRootSets) {
        if (blocked.size > 0 && isStepSetSubset(blocked, roots)) return false;
      }
    }
    return true;
  };

  const filterDepEdges = (
    entry: GraphEntry,
    cfg: DirectSeedConfig,
  ): {
    deps: Set<Step<string>>;
    depEdgeConditions: Map<Step<string>, DepEdgeConds>;
  } => {
    const deps = new Set<Step<string>>();
    const depEdgeConditions = new Map<Step<string>, DepEdgeConds>();
    for (const dep of entry.deps) {
      const rootEntries = entry.depEdgeEntries?.get(dep);
      if (rootEntries && rootEntries.length > 0) {
        const kept = rootEntries.filter((re) =>
          directSeedRootsAllowed(re.roots, cfg, dep)
        );
        if (kept.length === 0) continue;
        deps.add(dep);
        let merged: DepEdgeConds | undefined;
        for (const re of kept) {
          merged = mergeDepEdgeCondsPair(merged, re.conds);
        }
        depEdgeConditions.set(dep, merged!);
        continue;
      }
      if (cfg.onlyRoots || cfg.restrictSteps?.has(dep)) continue;
      deps.add(dep);
      const conds = entry.depEdgeConditions.get(dep);
      if (conds !== undefined) {
        depEdgeConditions.set(dep, conds);
      }
    }
    return { deps, depEdgeConditions };
  };

  const directSeedPhase1Uncond = new Set<Step<string>>();
  const directSeedPhase1Contexts = new Map<Step<string>, ConditionLike[]>();
  const seedPreservedStepBranches: {
    step: Step<string>;
    cond: Condition;
  }[] = [];
  const keepFromStepBranches = new Map<
    string,
    { cond: Condition; senders: Set<Step<string>> }
  >();
  const recordKeepFromBranch = (
    cond: Condition,
    deliveringStep?: Step<string>,
  ) => {
    for (const sub of splitPropagatedOrBranches(cond)) {
      if (!hasLiveStepSource(sub, forcedDropped)) continue;
      const expr = sub.toExpression();
      let entry = keepFromStepBranches.get(expr);
      if (entry) {
        entry.cond = mergeDuplicateSources(entry.cond, sub);
      } else {
        entry = { cond: sub, senders: new Set() };
        keepFromStepBranches.set(expr, entry);
      }
      if (deliveringStep) entry.senders.add(deliveringStep);
    }
  };

  if (directSeed) {
    const onlyRoots = directSeed.onlyRoots;
    const rootsAllowed = (
      roots: ReadonlySet<Step<string>>,
      targetStep?: Step<string>,
    ): boolean => directSeedRootsAllowed(roots, directSeed, targetStep);
    const addSeedContext = (
      step: Step<string>,
      cond: ConditionLike | undefined,
      deliveringStep?: Step<string>,
      isLeaf = false,
    ): boolean => {
      const base = graph.get(step);
      const isGlobalUncond = Boolean(
        base?.hasUnconditionalContext ||
          (base?.hasUnconditionalLeaf && !isLeaf),
      );
      let branchesToApply: Condition[] | undefined;
      if (cond != null) {
        const c = toCondition(cond);
        if (isDeadCondition(c)) return false;
        if (isGlobalUncond && containsStatusCheck(c)) {
          branchesToApply = stripUncondStatusBranches(c);
          if (branchesToApply.length === 0) return false;
        } else {
          branchesToApply = [c];
        }
      }
      let simEntry = simEntries.get(step);
      if (!simEntry) {
        const { deps, depEdgeConditions } = base
          ? filterDepEdges(base, directSeed)
          : {
            deps: new Set<Step<string>>(),
            depEdgeConditions: new Map<Step<string>, DepEdgeConds>(),
          };
        simEntry = {
          deps,
          depEdgeConditions,
          afterDeps: new Set(),
          contexts: [],
        };
        simEntries.set(step, simEntry);
      }
      if (directSeed.preserveSeedStepSources && branchesToApply) {
        for (const b of branchesToApply) {
          for (const sub of splitPropagatedOrBranches(b)) {
            if (hasLiveStepSource(sub, forcedDropped)) {
              seedPreservedStepBranches.push({ step, cond: sub });
            }
          }
        }
      }
      if (
        directSeed.recordKeepFromStepBranches &&
        step === directSeed.keepFrom &&
        branchesToApply
      ) {
        for (const b of branchesToApply) {
          recordKeepFromBranch(b, deliveringStep);
        }
      }
      if (
        simEntry.hasUnconditionalLeaf
          ? !isLeaf
          : simEntry.hasUnconditionalContext
      ) {
        return true;
      }
      if (cond == null) {
        if (isLeaf) {
          applyContextCondition(simEntry, undefined, true);
        } else {
          simEntry.hasUnconditionalContext = true;
          simEntry.contexts = [];
        }
        return true;
      }
      for (const b of branchesToApply!) {
        applyContextCondition(simEntry, b, isLeaf);
      }
      return true;
    };

    if (onlyRoots) {
      if (directSeed.keepFromExtraContexts) {
        for (const ctx of directSeed.keepFromExtraContexts) {
          addSeedContext(
            directSeed.keepFrom,
            ctx.cond,
            undefined,
            Boolean(ctx.fromLeaf),
          );
        }
      }
    } else {
      const keepEntry = graph.get(directSeed.keepFrom);
      if (keepEntry?.directContexts) {
        for (const dc of keepEntry.directContexts) {
          if (rootsAllowed(dc.roots)) {
            if (directSeed.skipFromDirectToExprs && dc.cond != null) {
              for (
                const branch of splitPropagatedOrBranches(toCondition(dc.cond))
              ) {
                if (
                  !directSeed.skipFromDirectToExprs.has(branch.toExpression())
                ) {
                  addSeedContext(
                    directSeed.keepFrom,
                    branch,
                    undefined,
                    Boolean(dc.fromLeaf),
                  );
                }
              }
            } else {
              addSeedContext(
                directSeed.keepFrom,
                dc.cond,
                undefined,
                Boolean(dc.fromLeaf),
              );
            }
          }
        }
      }
    }

    // replay exact per-encounter initialDepDeliveries matching `rootsAllowed`
    // and a root set that actually reached `owner` (preventing an unrelated
    // direct listing on `owner` from replaying deliveries across `excludedSteps`
    // or cross-forwarding into another root's dependsOn edges)
    const deliveryQueue: {
      step: Step<string>;
      roots: ReadonlySet<Step<string>>;
    }[] = [];
    const reachedRoots = new Map<
      Step<string>,
      ReadonlySet<Step<string>>[]
    >();
    const enqueueDelivery = (
      s: Step<string>,
      roots: ReadonlySet<Step<string>>,
    ) => {
      if (excludedSteps?.has(s) || roots.size === 0) return;
      let list = reachedRoots.get(s);
      if (!list) {
        list = [];
        reachedRoots.set(s, list);
      }
      if (list.some((r) => sameStepSet(r, roots))) return;
      list.push(roots);
      deliveryQueue.push({ step: s, roots });
    };
    for (const step of scope) {
      if (step === directSeed.keepFrom || excludedSteps?.has(step)) continue;
      const entry = graph.get(step);
      if (entry?.directContexts) {
        for (const dc of entry.directContexts) {
          if (!rootsAllowed(dc.roots, step)) continue;
          if (directSeed.skipDirectBranch && dc.cond != null) {
            let seededAny = false;
            for (
              const branch of splitPropagatedOrBranches(toCondition(dc.cond))
            ) {
              if (directSeed.skipDirectBranch(step, branch)) continue;
              if (
                addSeedContext(step, branch, undefined, Boolean(dc.fromLeaf))
              ) {
                seededAny = true;
              }
            }
            if (seededAny) enqueueDelivery(step, dc.roots);
          } else if (
            addSeedContext(step, dc.cond, undefined, Boolean(dc.fromLeaf))
          ) {
            enqueueDelivery(step, dc.roots);
          }
        }
      }
      if (entry?.uncondTriggerRoots) {
        for (const dc of entry.uncondTriggerRoots) {
          if (!rootsAllowed(dc.roots, step) || dc.cond == null) continue;
          const hasLiveTrigger = hasLiveStatusBranch(
            toCondition(dc.cond),
            (b) => directSeed.skipDirectBranch?.(step, b) ?? false,
          );
          if (hasLiveTrigger) enqueueDelivery(step, dc.roots);
        }
      }
    }
    if (directSeed.preserveSeedStepSources) {
      // snapshot each step's own directContexts before deliveryQueue replays
      // in-scope dependsOn deliveries so cycle-member deliveries cannot absorb
      // preserved step-source branches
      for (const [step, entry] of simEntries) {
        if (entry.hasUnconditionalContext || entry.hasUnconditionalLeaf) {
          directSeedPhase1Uncond.add(step);
        } else {
          directSeedPhase1Contexts.set(step, [...entry.contexts]);
        }
      }
    }
    for (let i = 0; i < deliveryQueue.length; i++) {
      const { step: owner, roots: ownerRoots } = deliveryQueue[i];
      if (isDeadCondition(owner.config.if)) continue;
      const ownerEntry = graph.get(owner);
      if (!ownerEntry?.initialDepDeliveries) continue;
      const isSelfRoot = ownerRoots.size === 1 && ownerRoots.has(owner);
      for (const [dep, deliveries] of ownerEntry.initialDepDeliveries) {
        if (!scope.has(dep)) continue;
        if (dep !== directSeed.keepFrom && excludedSteps?.has(dep)) continue;
        const depIsGlobalUncond = Boolean(
          graph.get(dep)?.hasUnconditionalContext ||
            graph.get(dep)?.hasUnconditionalLeaf,
        );
        for (const dc of deliveries) {
          if (!rootsAllowed(dc.roots, dep)) continue;
          if (
            !sameStepSet(ownerRoots, dc.roots) &&
            !(isSelfRoot && dc.roots.has(owner))
          ) {
            continue;
          }
          const wasUncond = Boolean(
            simEntries.get(dep)?.hasUnconditionalContext ||
              simEntries.get(dep)?.hasUnconditionalLeaf,
          );
          const allowUnwidenedDep = Boolean(
            onlyRoots ||
              (directSeed.restrictSteps?.has(dep) &&
                directSeed.restrictStepsOnlyRoots),
          );
          const canWiden = Boolean(
            dc.widensDep &&
              dep !== directSeed.keepFrom &&
              !excludedSteps?.has(dep) &&
              !wasUncond &&
              (!depIsGlobalUncond || allowUnwidenedDep),
          );
          if (dc.cond == null) {
            if (addSeedContext(dep, undefined, owner)) {
              enqueueDelivery(dep, dc.roots);
              if (canWiden) {
                allPropagated.delete(dep);
                unconditionalDirty.add(dep);
                dirty.add(dep);
              }
            }
            continue;
          }
          const c = toCondition(dc.cond);
          if (isDeadCondition(c)) continue;
          const isSkippedForDep = (b: Condition): boolean =>
            isDeadCondition(b) ||
            (dep !== directSeed.keepFrom &&
              (directSeed.skipDirectBranch?.(dep, b) ?? false));
          const rawBranches = (
            depIsGlobalUncond && containsStatusCheck(c)
              ? stripUncondStatusBranches(c)
              : splitPropagatedOrBranches(c)
          ).filter((b) => !isSkippedForDep(b));
          let seededAny = false;
          let prop = canWiden ? allPropagated.get(dep) : undefined;
          for (const branch of rawBranches) {
            if (addSeedContext(dep, branch, owner)) {
              seededAny = true;
              if (canWiden) {
                if (!prop) {
                  prop = [];
                  allPropagated.set(dep, prop);
                }
                prop.push(branch);
                dirty.add(dep);
              }
            }
          }
          const hasUncondStatusTrigger = Boolean(
            !seededAny &&
              dc.widensDep &&
              depIsGlobalUncond &&
              containsStatusCheck(c) &&
              hasLiveStatusBranch(c, isSkippedForDep),
          );
          if (seededAny || hasUncondStatusTrigger) {
            enqueueDelivery(dep, dc.roots);
          }
        }
      }
    }

    // Phase-2 contexts widened before the SCC by allowed roots do forward down
    // allowed dependsOn edges (skipping steps already unconditional in Phase 1
    // and skipping `unwidened` entries outside `onlyRoots`)
    for (const step of scope) {
      if (step === directSeed.keepFrom || excludedSteps?.has(step)) continue;
      if (
        simEntries.get(step)?.hasUnconditionalContext ||
        simEntries.get(step)?.hasUnconditionalLeaf
      ) {
        continue;
      }
      const stepEntry = graph.get(step);
      const propDcs = stepEntry?.propagatedDirect;
      if (!propDcs) continue;
      const isGlobalUncond = Boolean(
        stepEntry?.hasUnconditionalContext || stepEntry?.hasUnconditionalLeaf,
      );
      for (const dc of propDcs) {
        if (
          dc.unwidened &&
          !onlyRoots &&
          !(directSeed.restrictSteps?.has(step) &&
            directSeed.restrictStepsOnlyRoots)
        ) {
          continue;
        }
        if (!rootsAllowed(dc.roots, step)) continue;
        if (dc.cond == null) {
          addSeedContext(step, undefined);
          allPropagated.delete(step);
          unconditionalDirty.add(step);
          dirty.add(step);
          break;
        } else {
          const c = toCondition(dc.cond);
          if (isDeadCondition(c)) continue;
          const validBranches = (
            isGlobalUncond && containsStatusCheck(c)
              ? stripUncondStatusBranches(c)
              : splitPropagatedOrBranches(c)
          ).filter(
            (b) =>
              !isDeadCondition(b) &&
              !(directSeed.skipDirectBranch?.(step, b) ?? false),
          );
          if (validBranches.length === 0) continue;
          let prop = allPropagated.get(step);
          if (!prop) {
            prop = [];
            allPropagated.set(step, prop);
          }
          for (const branch of validBranches) {
            addSeedContext(step, branch);
            prop.push(branch);
          }
          if (prop.length > 0) dirty.add(step);
        }
      }
    }
  } else {
    for (const step of scope) {
      const entry = graph.get(step);
      if (!entry) continue;
      simEntries.set(step, {
        deps: new Set(entry.deps),
        depEdgeConditions: cloneDepEdgeConditions(entry.depEdgeConditions),
        afterDeps: new Set(),
        contexts: [...entry.contexts],
        leafContexts: entry.leafContexts ? [...entry.leafContexts] : undefined,
        hasUnconditionalLeaf: entry.hasUnconditionalLeaf,
        hasUnconditionalContext: entry.hasUnconditionalContext,
      });
      const extra = propagatedToNode.get(step);
      if (extra && extra.length > 0) {
        allPropagated.set(step, [...extra]);
        if (!excludedSteps?.has(step)) dirty.add(step);
      }
    }
  }

  const ensureSimEntry = (step: Step<string>): GraphEntry => {
    let entry = simEntries.get(step);
    if (!entry) {
      const base = directSeed ? graph.get(step) : undefined;
      if (base && directSeed) {
        const { deps, depEdgeConditions } = filterDepEdges(base, directSeed);
        entry = {
          deps,
          depEdgeConditions,
          afterDeps: new Set(),
          contexts: [],
        };
      } else {
        entry = {
          deps: new Set(),
          depEdgeConditions: new Map(),
          afterDeps: new Set(),
          contexts: [],
        };
      }
      simEntries.set(step, entry);
    }
    return entry;
  };

  const recordPreservedContext = (
    target: Step<string>,
    cond: Condition,
    sender?: Step<string>,
    senderNeed?: Condition,
  ) => {
    if (!hasLiveStepSource(cond, forcedDropped)) return;
    const expr = cond.toExpression();
    let preserved = preservedStepContexts.get(target);
    if (!preserved) {
      preserved = new Map();
      preservedStepContexts.set(target, preserved);
    }
    let entry = preserved.get(expr);
    if (entry) {
      entry.cond = mergeDuplicateSources(entry.cond, cond);
    } else {
      entry = { cond, senders: new Map() };
      preserved.set(expr, entry);
    }
    if (sender) {
      let needs = entry.senders.get(sender);
      if (!needs) {
        needs = new Map();
        entry.senders.set(sender, needs);
      }
      const need = senderNeed ?? cond;
      needs.set(need.toExpression(), need);
    }
  };

  const liveStepSourcesWithContext = (
    step: Step<string>,
  ): { source: StepSource; depContext: Condition }[] => {
    const entry = simEntries.get(step);
    if (!entry) return [];
    const result: { source: StepSource; depContext: Condition }[] = [];
    const effective = effectiveConditionOf(step, entry);
    if (
      effective != null &&
      !isAlwaysFalse(effective) &&
      !isAlwaysTrue(effective)
    ) {
      let depContext: Condition | undefined;
      for (const source of effective.sources) {
        if (!isStepSource(source) || isDeadStepSource(source, forcedDropped)) {
          continue;
        }
        depContext ??= toCondition(propagatableCondition(effective)!);
        result.push({ source, depContext });
      }
    }
    const preserved = preservedStepContexts.get(step);
    const bypassUncondPreserved = Boolean(
      directSeed?.preserveSeedStepSources &&
        !directSeedPhase1Uncond.has(step),
    );
    if (
      preserved &&
      ((!entry.hasUnconditionalContext && !entry.hasUnconditionalLeaf) ||
        bypassUncondPreserved)
    ) {
      const baseCtxs = phase1Contexts.get(step);
      const excludedForStep = excludedPreserved?.get(step);
      for (const { cond } of preserved.values()) {
        const tempEntry: GraphEntry = {
          deps: entry.deps,
          depEdgeConditions: entry.depEdgeConditions,
          afterDeps: entry.afterDeps,
          contexts: baseCtxs ? [...baseCtxs, cond] : [cond],
        };
        const tempEff = effectiveConditionOf(step, tempEntry);
        if (
          tempEff == null ||
          isAlwaysFalse(tempEff) ||
          isAlwaysTrue(tempEff)
        ) {
          continue;
        }
        let tempDepCtx: Condition | undefined;
        for (const source of tempEff.sources) {
          if (
            !isStepSource(source) ||
            !cond.sources.has(source) ||
            isDeadStepSource(source, forcedDropped) ||
            excludedForStep?.has(stepOfSource(source))
          ) {
            continue;
          }
          tempDepCtx ??= toCondition(propagatableCondition(tempEff)!);
          result.push({ source, depContext: tempDepCtx });
        }
      }
    }
    return result;
  };

  const liveSourcesOf = (step: Step<string>): Set<Step<string>> => {
    const result = new Set<Step<string>>();
    for (const { source } of liveStepSourcesWithContext(step)) {
      result.add(stepOfSource(source));
    }
    return result;
  };

  const isRestrictedTransferBlocked = (
    target: Step<string>,
    sender?: Step<string>,
  ): boolean =>
    Boolean(
      directSeed?.restrictSteps?.has(target) &&
        directSeed.restrictStepsOnlyRoots &&
        sender != null &&
        !directSeed.restrictSteps.has(sender) &&
        !directSeed.restrictStepsOnlyRoots.has(sender),
    );

  const filterDirectSeedBranches = (
    target: Step<string>,
    cond: Condition,
  ): Condition | undefined => {
    if (!directSeed?.skipDirectBranch || target === directSeed.keepFrom) {
      return cond;
    }
    const kept = splitPropagatedOrBranches(cond).filter(
      (b) => !directSeed.skipDirectBranch!(target, b),
    );
    if (kept.length === 0) return undefined;
    return kept.length === 1 ? kept[0] : simplifyOrConditions(kept);
  };

  const addSimEdge = (
    owner: Step<string>,
    dep: Step<string>,
    relativeCond?: ConditionLike,
  ): boolean => {
    if (!scope.has(owner) || !scope.has(dep)) return false;
    if (isRestrictedTransferBlocked(dep, owner)) return false;
    // never fabricate an empty `simEntries` record on an un-entered owner
    // (empty `contexts` evaluates as unconditional in `effectiveConditionOf`)
    const entry = simEntries.get(owner);
    if (!entry) return false;
    addPin(activatedRefDeps, { from: owner, to: dep });
    const hadDep = entry.deps.has(dep);
    const prevConds = hadDep
      ? (entry.depEdgeConditions.get(dep) ?? UNGUARDED_DEP_EDGE)
      : undefined;
    const { next: nextConds, changed, added } = mergeDepEdgeConds(
      prevConds,
      relativeCond,
    );
    const edgeChanged = !hadDep || added !== undefined;
    if (changed) {
      entry.depEdgeConditions.set(dep, nextConds);
    }
    entry.deps.add(dep);
    if (
      edgeChanged &&
      !excludedSteps?.has(owner) &&
      (allPropagated.get(owner)?.length ?? 0) > 0
    ) {
      dirty.add(owner);
    }
    return edgeChanged;
  };

  const applyBranch = (
    target: Step<string>,
    cond: Condition,
    sender?: Step<string>,
    senderNeed?: Condition,
    edgeCond?: ConditionLike,
  ): boolean => {
    if (!scope.has(target) || isDeadCondition(cond)) return false;
    if (isRestrictedTransferBlocked(target, sender)) return false;
    const blockGlobalUncondStatus = Boolean(
      directSeed &&
        (graph.get(target)?.hasUnconditionalContext ||
          graph.get(target)?.hasUnconditionalLeaf),
    );
    const skipBranch = directSeed?.skipDirectBranch &&
        target !== directSeed.keepFrom
      ? directSeed.skipDirectBranch
      : undefined;
    const branches = blockGlobalUncondStatus && containsStatusCheck(cond)
      ? stripUncondStatusBranches(cond)
      : splitPropagatedOrBranches(cond);
    if (
      directSeed?.recordKeepFromStepBranches &&
      target === directSeed.keepFrom
    ) {
      for (const branch of branches) {
        recordKeepFromBranch(branch, sender);
      }
    }
    const existing = simEntries.get(target);
    if (existing?.hasUnconditionalContext || existing?.hasUnconditionalLeaf) {
      if (
        directSeed?.preserveSeedStepSources &&
        !directSeedPhase1Uncond.has(target)
      ) {
        for (const branch of branches) {
          if (skipBranch?.(target, branch)) continue;
          if (!hasLiveStepSource(branch, forcedDropped)) continue;
          if (preventCycleContextAbsorption) {
            recordPreservedContext(
              target,
              branch,
              sender,
              resolveBranchSenderNeed(branch, senderNeed, edgeCond),
            );
          } else {
            seedPreservedStepBranches.push({ step: target, cond: branch });
          }
        }
      }
      return false;
    }

    // filter before `ensureSimEntry` so skipping or blocking every branch never
    // leaves an un-entered step with empty `contexts` (which evaluates as
    // unconditional in `effectiveConditionOf`)
    const allowedBranches = branches.filter(
      (b) => !skipBranch?.(target, b),
    );
    if (allowedBranches.length === 0) return false;
    const entry = existing ?? ensureSimEntry(target);

    let seen = seenBranches.get(target);
    if (!seen) {
      seen = new Map();
      seenBranches.set(target, seen);
    }
    let added = false;
    let targetExtra = allPropagated.get(target);
    for (const branch of allowedBranches) {
      const expr = branch.toExpression();
      const prev = seen.get(expr);
      const next = prev ? mergeDuplicateSources(prev, branch) : branch;
      if (next === prev) {
        if (preventCycleContextAbsorption && sender) {
          recordPreservedContext(
            target,
            next,
            sender,
            resolveBranchSenderNeed(next, senderNeed, edgeCond),
          );
        } else if (
          directSeed?.preserveSeedStepSources &&
          !preventCycleContextAbsorption &&
          hasLiveStepSource(next, forcedDropped)
        ) {
          seedPreservedStepBranches.push({ step: target, cond: next });
        } else if (
          !directSeed &&
          !preventCycleContextAbsorption &&
          sender &&
          sender !== target &&
          hasLiveStepSource(next, forcedDropped)
        ) {
          drainedPreserved.push({
            target,
            cond: next,
            sender,
            senderNeed: resolveBranchSenderNeed(next, senderNeed, edgeCond),
          });
        }
        continue;
      }
      seen.set(expr, next);
      applyContextCondition(entry, next);
      if (preventCycleContextAbsorption) {
        recordPreservedContext(
          target,
          next,
          sender,
          resolveBranchSenderNeed(next, senderNeed, edgeCond),
        );
      } else if (
        directSeed?.preserveSeedStepSources &&
        hasLiveStepSource(next, forcedDropped)
      ) {
        seedPreservedStepBranches.push({ step: target, cond: next });
      } else if (
        !directSeed &&
        sender &&
        sender !== target &&
        hasLiveStepSource(next, forcedDropped)
      ) {
        drainedPreserved.push({
          target,
          cond: next,
          sender,
          senderNeed: resolveBranchSenderNeed(next, senderNeed, edgeCond),
        });
      }
      if (!targetExtra) {
        targetExtra = [];
        allPropagated.set(target, targetExtra);
      }
      targetExtra.push(next);
      added = true;
    }
    if (added && !excludedSteps?.has(target)) dirty.add(target);
    return added;
  };

  const forwardStep = (step: Step<string>): boolean => {
    const entry = simEntries.get(step);
    const hadUncond = unconditionalDirty.delete(step);
    const extra = allPropagated.get(step);
    if (
      !entry ||
      (!hadUncond && (!extra || extra.length === 0)) ||
      entry.deps.size === 0 ||
      isDeadCondition(step.config.if)
    ) {
      return false;
    }
    const cfgIf = propagatableConfigIf(step);
    let stepChanged = false;
    if (hadUncond && entry.hasUnconditionalContext) {
      for (const dep of entry.deps) {
        if (!scope.has(dep)) continue;
        const edgeConds = entry.depEdgeConditions.get(dep)?.live;
        const forwardUncondEdge = () => {
          const cond = cfgIf != null ? toCondition(cfgIf) : conditions.isTrue();
          if (applyBranch(dep, cond, step, cond)) stepChanged = true;
        };
        if (
          edgeConds == null ||
          (cfgIf == null && edgeConds.includes(null))
        ) {
          forwardUncondEdge();
        } else {
          const baseCond = cfgIf != null
            ? toCondition(cfgIf)
            : conditions.isTrue();
          for (const edgeCond of edgeConds) {
            if (edgeCond == null) {
              forwardUncondEdge();
            } else {
              const childCtx = combineAndConditions(cfgIf, edgeCond);
              if (
                childCtx != null &&
                applyBranch(
                  dep,
                  toCondition(childCtx),
                  step,
                  baseCond,
                  edgeCond,
                )
              ) {
                stepChanged = true;
              }
            }
          }
        }
      }
    }
    if (!extra || extra.length === 0) return stepChanged;
    const branches = simplifyForwardedBranches(
      extra,
      stepConfigHasStatus(step),
    );
    for (const dep of entry.deps) {
      if (!scope.has(dep)) continue;
      const edgeConds = entry.depEdgeConditions.get(dep)?.live;
      for (const branch of branches) {
        const baseCtx = combineAndConditions(
          propagatableCondition(branch),
          cfgIf,
        );
        const baseCond = baseCtx != null ? toCondition(baseCtx) : undefined;
        if (edgeConds == null) {
          if (baseCond != null && applyBranch(dep, baseCond, step, baseCond)) {
            stepChanged = true;
          }
        } else {
          for (const edgeCond of edgeConds) {
            if (edgeCond == null) {
              if (
                baseCond != null &&
                applyBranch(dep, baseCond, step, baseCond)
              ) {
                stepChanged = true;
              }
            } else {
              const childCtx = combineAndConditions(baseCtx, edgeCond);
              if (
                childCtx != null &&
                applyBranch(
                  dep,
                  toCondition(childCtx),
                  step,
                  baseCond,
                  edgeCond,
                )
              ) {
                stepChanged = true;
              }
            }
          }
        }
      }
    }
    return stepChanged;
  };

  // forward cumulative propagated contexts down in-scope dependsOn edges in
  // topological order so each step simplifies all upstream branches together
  const drainDependsOn = (): boolean => {
    if (dirty.size === 0) return false;
    let anyChanged = false;

    const reachable = new Set<Step<string>>(dirty);
    const walk = [...dirty];
    for (let i = 0; i < walk.length; i++) {
      const entry = simEntries.get(walk[i]);
      if (!entry) continue;
      for (const dep of entry.deps) {
        if (scope.has(dep) && !reachable.has(dep)) {
          reachable.add(dep);
          walk.push(dep);
        }
      }
    }

    const inDeg = new Map<Step<string>, number>();
    for (const s of reachable) inDeg.set(s, 0);
    for (const s of reachable) {
      const entry = simEntries.get(s);
      if (!entry) continue;
      for (const dep of entry.deps) {
        if (reachable.has(dep)) inDeg.set(dep, inDeg.get(dep)! + 1);
      }
    }

    const ready: Step<string>[] = [];
    for (const [s, deg] of inDeg) {
      if (deg === 0) ready.push(s);
    }
    for (let i = 0; i < ready.length; i++) {
      const step = ready[i];
      if (dirty.delete(step) && forwardStep(step)) {
        anyChanged = true;
      }
      const entry = simEntries.get(step);
      if (!entry) continue;
      for (const dep of entry.deps) {
        if (!reachable.has(dep)) continue;
        const next = inDeg.get(dep)! - 1;
        inDeg.set(dep, next);
        if (next === 0) ready.push(dep);
      }
    }

    // fallback for any remaining dirty nodes inside or downstream of a dependsOn cycle
    for (let round = 0; round < scope.size && dirty.size > 0; round++) {
      const pending = [...dirty];
      dirty.clear();
      let roundChanged = false;
      for (const step of pending) {
        if (forwardStep(step)) roundChanged = true;
      }
      if (roundChanged) anyChanged = true;
      else break;
    }
    return anyChanged;
  };

  return {
    simEntries,
    activatedRefDeps,
    setPreventCycleContextAbsorption: (
      enabled: boolean,
      excludedPreservedEdges?: ReadonlyMap<
        Step<string>,
        ReadonlySet<Step<string>>
      >,
    ) => {
      preventCycleContextAbsorption = enabled;
      excludedPreserved = enabled ? excludedPreservedEdges : undefined;
      if (enabled) {
        preservedStepContexts.clear();
        phase1Contexts.clear();
        if (directSeed?.preserveSeedStepSources) {
          for (const [step, ctxs] of directSeedPhase1Contexts) {
            phase1Contexts.set(step, [...ctxs]);
          }
          for (const { step, cond } of seedPreservedStepBranches) {
            if (!directSeedPhase1Uncond.has(step)) {
              recordPreservedContext(step, cond);
            }
          }
        } else {
          for (const [step, entry] of simEntries) {
            phase1Contexts.set(step, [...entry.contexts]);
          }
          // seed preserved contexts from Phase-1 conditional dependsOn edges
          // (recorded during flattening or drained from external widening) so
          // Phase-2 diamond widening checks them via causal-ancestor absorption
          for (const [step, entry] of simEntries) {
            if (entry.hasUnconditionalContext || entry.hasUnconditionalLeaf) {
              continue;
            }
            const p1Deps = graph.get(step)?.phase1StepDepContexts;
            if (!p1Deps) continue;
            for (const p of p1Deps) {
              if (excludedSteps?.has(p.sender)) continue;
              if (isDeadCondition(p.sender.config.if)) continue;
              if (!hasLiveStepSource(p.cond, forcedDropped)) continue;
              recordPreservedContext(step, p.cond, p.sender, p.senderNeed);
            }
          }
          for (const p of drainedPreserved) {
            if (excludedSteps?.has(p.sender)) continue;
            const targetEntry = simEntries.get(p.target);
            if (
              !targetEntry ||
              targetEntry.hasUnconditionalContext ||
              targetEntry.hasUnconditionalLeaf
            ) {
              continue;
            }
            recordPreservedContext(p.target, p.cond, p.sender, p.senderNeed);
          }
        }
      }
    },
    preservedEntriesOf: (step: Step<string>) => preservedStepContexts.get(step),
    keepFromStepBranches: () => [...keepFromStepBranches.values()],
    phase1ContextsOf: (step: Step<string>) => phase1Contexts.get(step),
    propagatedOf: (step: Step<string>) => allPropagated.get(step),
    isPreservedExcluded: (step: Step<string>, target: Step<string>) =>
      excludedPreserved?.get(step)?.has(target) ?? false,
    liveStepSourcesWithContext,
    liveSourcesOf,
    isRestrictedTransferBlocked,
    filterDirectSeedBranches,
    applyBranch,
    addSimEdge,
    drainDependsOn,
  };
}

function cloneDepEdgeConditions(
  source: Map<Step<string>, DepEdgeConds>,
): Map<Step<string>, DepEdgeConds> {
  return new Map(source);
}

function cloneMembership(source: Membership): Membership {
  const memberToGroup = new Map(source.memberToGroup);
  const groupMembers = new Map<Step<string>, Step<string>[]>();
  for (const [group, members] of source.groupMembers) {
    groupMembers.set(group, [...members]);
  }
  return { memberToGroup, groupMembers };
}

function commitMembership(target: Membership, source: Membership): void {
  target.memberToGroup.clear();
  for (const [m, g] of source.memberToGroup) {
    target.memberToGroup.set(m, g);
  }
  target.groupMembers.clear();
  for (const [g, members] of source.groupMembers) {
    target.groupMembers.set(g, [...members]);
  }
}

function cloneGraph(
  graph: Map<Step<string>, GraphEntry>,
): Map<Step<string>, GraphEntry> {
  const copy = new Map<Step<string>, GraphEntry>();
  for (const [step, entry] of graph) {
    let depEdgeEntries: Map<Step<string>, DepEdgeRootEntry[]> | undefined;
    if (entry.depEdgeEntries) {
      depEdgeEntries = new Map();
      for (const [dep, list] of entry.depEdgeEntries) {
        depEdgeEntries.set(
          dep,
          list.map((re) => ({
            conds: re.conds,
            roots: new Set(re.roots),
          })),
        );
      }
    }
    let initialDepDeliveries: Map<Step<string>, DirectContext[]> | undefined;
    if (entry.initialDepDeliveries) {
      initialDepDeliveries = new Map();
      for (const [dep, list] of entry.initialDepDeliveries) {
        initialDepDeliveries.set(
          dep,
          list.map((dc) => {
            const cloned: DirectContext = {
              cond: dc.cond,
              roots: new Set(dc.roots),
            };
            if (dc.ambiguous) cloned.ambiguous = true;
            if (dc.widensDep) cloned.widensDep = true;
            return cloned;
          }),
        );
      }
    }
    copy.set(step, {
      deps: new Set(entry.deps),
      depEdgeConditions: cloneDepEdgeConditions(entry.depEdgeConditions),
      depEdgeEntries,
      initialDepDeliveries,
      afterDeps: new Set(entry.afterDeps),
      contexts: [...entry.contexts],
      leafContexts: entry.leafContexts ? [...entry.leafContexts] : undefined,
      hasUnconditionalLeaf: entry.hasUnconditionalLeaf,
      hasUnconditionalContext: entry.hasUnconditionalContext,
      directContexts: entry.directContexts
        ? entry.directContexts.map((dc) => {
          const cloned: DirectContext = {
            cond: dc.cond,
            roots: new Set(dc.roots),
          };
          if (dc.ambiguous) cloned.ambiguous = true;
          if (dc.fromLeaf) cloned.fromLeaf = true;
          return cloned;
        })
        : undefined,
      propagatedDirect: entry.propagatedDirect
        ? entry.propagatedDirect.map((dc) => {
          const cloned: DirectContext = {
            cond: dc.cond,
            roots: new Set(dc.roots),
          };
          if (dc.unwidened) cloned.unwidened = true;
          if (dc.ambiguous) cloned.ambiguous = true;
          return cloned;
        })
        : undefined,
      uncondTriggerRoots: entry.uncondTriggerRoots
        ? entry.uncondTriggerRoots.map((dc) => {
          const cloned: DirectContext = {
            cond: dc.cond,
            roots: new Set(dc.roots),
          };
          if (dc.ambiguous) cloned.ambiguous = true;
          return cloned;
        })
        : undefined,
      phase1StepDepContexts: entry.phase1StepDepContexts
        ? entry.phase1StepDepContexts.map((p) => ({ ...p }))
        : undefined,
      phase1AggregateSplits: entry.phase1AggregateSplits
        ? new Map(
          [...entry.phase1AggregateSplits].map(([k, list]) => [k, [...list]]),
        )
        : undefined,
    });
  }
  return copy;
}

function restoreGraph(
  target: Map<Step<string>, GraphEntry>,
  snapshot: Map<Step<string>, GraphEntry>,
): void {
  target.clear();
  for (const [s, e] of cloneGraph(snapshot)) {
    target.set(s, e);
  }
}

function clonePinMap(
  pins: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): Map<Step<string>, Set<Step<string>>> {
  const copy = new Map<Step<string>, Set<Step<string>>>();
  for (const [from, tos] of pins) {
    if (tos.size > 0) copy.set(from, new Set(tos));
  }
  return copy;
}

function addPin(
  pins: Map<Step<string>, Set<Step<string>>>,
  edge: StepEdge,
): void {
  let set = pins.get(edge.from);
  if (!set) {
    set = new Set<Step<string>>();
    pins.set(edge.from, set);
  }
  set.add(edge.to);
}

function removePin(
  pins: Map<Step<string>, Set<Step<string>>>,
  edge: StepEdge,
): void {
  const set = pins.get(edge.from);
  if (!set) return;
  set.delete(edge.to);
  if (set.size === 0) pins.delete(edge.from);
}

function canReachInAdj(
  start: Step<string>,
  target: Step<string>,
  adj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): boolean {
  if (start === target) return true;
  const visited = new Set<Step<string>>([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const neighbors = adj.get(queue[i]);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function reachableFromMany(
  starts: readonly Step<string>[],
  adj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): Set<Step<string>> {
  const visited = new Set<Step<string>>();
  const queue: Step<string>[] = [];
  for (const start of starts) {
    if (!visited.has(start)) {
      visited.add(start);
      queue.push(start);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const neighbors = adj.get(queue[i]);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

function groupEdgesByCandidateScc(
  edges: readonly StepEdge[],
  adj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): StepEdge[][] {
  const groups: StepEdge[][] = [];
  for (const edge of edges) {
    let placed = false;
    for (const group of groups) {
      const rep = group[0].from;
      if (
        canReachInAdj(edge.from, rep, adj) &&
        canReachInAdj(rep, edge.from, adj)
      ) {
        group.push(edge);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([edge]);
  }
  return groups;
}

function pickUpstreamSccGroup(
  groups: readonly StepEdge[][],
  adj: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
): StepEdge[] {
  for (let i = 0; i < groups.length; i++) {
    const rep = groups[i][0].from;
    const hasUpstream = groups.some((other, j) =>
      j !== i && canReachInAdj(other[0].from, rep, adj)
    );
    if (!hasUpstream) return groups[i];
  }
  return groups[0];
}

function hasLiveActivatedRefDep(
  from: Step<string>,
  to: Step<string>,
  graph: Map<Step<string>, GraphEntry>,
  activatedRefDepCauses: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, readonly ActivatedRefDepCause[]>
  >,
  forcedDropped?: ReadonlySet<Step<string>>,
): boolean {
  const causes = activatedRefDepCauses.get(from)?.get(to);
  if (!causes) return false;
  return causes.some(({ from: causeFrom, ref }) => {
    const fromEntry = graph.get(causeFrom);
    return fromEntry != null &&
      liveCondStepSources(causeFrom, fromEntry, forcedDropped).includes(ref);
  });
}

function canReachViaLiveDeps(
  start: Step<string>,
  target: Step<string>,
  graph: Map<Step<string>, GraphEntry>,
  initialDepsMap: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  activatedRefDepCauses?: ReadonlyMap<
    Step<string>,
    ReadonlyMap<Step<string>, readonly ActivatedRefDepCause[]>
  >,
  excludedCondEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  droppedRefDeps?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  forcedDropped?: ReadonlySet<Step<string>>,
): boolean {
  const visited = new Set<Step<string>>([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    if (cur === target) return true;
    const initialDeps = initialDepsMap.get(cur);
    if (initialDeps) {
      for (const dep of initialDeps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const refDeps = activatedRefDepCauses?.get(cur);
    if (refDeps) {
      for (const [dep, causes] of refDeps) {
        if (excludedCondEdges && droppedRefDeps?.get(cur)?.has(dep)) continue;
        const hasLiveCause = causes.some(({ from, ref }) => {
          if (excludedCondEdges?.get(from)?.has(ref.step)) return false;
          const fromEntry = graph.get(from);
          return fromEntry != null &&
            liveCondStepSources(from, fromEntry, forcedDropped).includes(ref);
        });
        if (!hasLiveCause) continue;
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const entry = graph.get(cur);
    if (entry) {
      const excluded = excludedCondEdges?.get(cur);
      for (const dep of liveCondSources(cur, entry, forcedDropped)) {
        if (excluded?.has(dep)) continue;
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  return false;
}

function flushLiveCondSourceDeps(
  graph: Map<Step<string>, GraphEntry>,
  forcedDropped?: ReadonlySet<Step<string>>,
  droppedSteps?: Set<Step<string>>,
): void {
  const queue = [...graph.keys()];
  const queued = new Set<Step<string>>(queue);
  const enqueue = (s: Step<string>) => {
    if (!queued.has(s)) {
      queued.add(s);
      queue.push(s);
    }
  };
  const visitedRefs = new Map<StepRef<string>, Set<string>>();
  for (let i = 0; i < queue.length; i++) {
    const step = queue[i];
    const entry = graph.get(step)!;
    const effective = effectiveConditionOf(step, entry);
    const liveSources = liveCondStepSources(
      step,
      entry,
      forcedDropped,
      droppedSteps,
    );
    const depContext = liveSources.length > 0 && effective != null
      ? toCondition(propagatableCondition(effective)!)
      : undefined;
    for (const src of liveSources) {
      flushStepSourceForCycle(
        step,
        src,
        depContext,
        graph,
        visitedRefs,
        forcedDropped,
        enqueue,
        droppedSteps,
      );
    }
  }
}

// --- Job class ---

/**
 * A resolved job. Prefer the `job()` free function over constructing this
 * directly.
 */
export class Job implements ExpressionSource {
  readonly #id: string;
  readonly #config: JobConfig;
  readonly #leafItems: StepLike[] = [];
  readonly #outputDefs: Record<string, ExpressionValue> = Object.create(null);
  /** Expressions referencing this job's outputs from a dependent job. */
  readonly outputs: Readonly<Record<string, ExpressionValue>> = {};

  // cached graph — built lazily
  #cachedGraph?: Map<Step<string>, GraphEntry>;
  #cachedLeafSteps?: Step<string>[];
  #cachedMembership?: Membership;
  #cachedDroppedSteps?: Set<Step<string>>;

  constructor(
    id: string,
    config: JobConfig,
    init?: {
      steps?: StepLike[];
      outputs?: Record<string, ExpressionValue>;
    },
  ) {
    assertValidJobId(id);
    if (
      "uses" in config &&
      (config as { continueOnError?: unknown }).continueOnError != null
    ) {
      throw new Error(
        `Job "${id}" calls a reusable workflow (\`uses\`), which does not support \`continueOnError\`.`,
      );
    }
    this.#id = id;
    this.#config = config;

    if (init?.steps) {
      for (const s of init.steps) {
        this.#leafItems.push(s);
      }
    }

    if (init?.outputs) {
      const outputs = this.outputs as Record<string, ExpressionValue>;
      for (const [name, stepOutput] of Object.entries(init.outputs)) {
        this.#outputDefs[name] = stepOutput;
        Object.defineProperty(outputs, name, {
          value: new ExpressionValue(
            propertyAccess(`needs.${this.#id}.outputs`, name),
            this,
          ),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  }

  /** The job's id, used as its key in the workflow's `jobs` map. */
  get id(): string {
    return this.#id;
  }

  #buildGraph(): {
    graph: Map<Step<string>, GraphEntry>;
    leafSteps: Step<string>[];
    membership: Membership;
    droppedSteps: Set<Step<string>>;
  } {
    if (
      this.#cachedGraph &&
      this.#cachedLeafSteps &&
      this.#cachedMembership &&
      this.#cachedDroppedSteps
    ) {
      return {
        graph: this.#cachedGraph,
        leafSteps: this.#cachedLeafSteps,
        membership: this.#cachedMembership,
        droppedSteps: this.#cachedDroppedSteps,
      };
    }

    const forcedDropped = new Set<Step<string>>();
    let graph: Map<Step<string>, GraphEntry>;
    let leafSteps: Step<string>[];
    let deferredAfterDeps: DeferredAfterDep[];
    let membership: Membership;
    let droppedSteps: Set<Step<string>>;

    while (true) {
      graph = new Map<Step<string>, GraphEntry>();
      leafSteps = [];
      deferredAfterDeps = [];
      membership = {
        memberToGroup: new Map(),
        groupMembers: new Map(),
      };
      droppedSteps = new Set<Step<string>>();

      for (const item of this.#leafItems) {
        flattenStepLike(
          item,
          graph,
          true,
          leafSteps,
          deferredAfterDeps,
          membership,
          droppedSteps,
          undefined,
          undefined,
          forcedDropped.size > 0 ? forcedDropped : undefined,
        );
      }

      addConditionSourceDeps(
        graph,
        deferredAfterDeps,
        membership,
        droppedSteps,
        forcedDropped.size > 0 ? forcedDropped : undefined,
      );

      // if any wait/cancel step only targets always-false steps, re-flatten
      // with it forced to false so its own dependsOn and condition-source
      // steps are pruned without poisoning shared conditional deps
      let foundNewlyDropped = false;
      for (const s of graph.keys()) {
        if (
          !forcedDropped.has(s) &&
          !isDroppedStep(s, graph) &&
          hasOnlyDroppedWaitCancelTargets(s, graph, droppedSteps)
        ) {
          forcedDropped.add(s);
          foundNewlyDropped = true;
        }
      }
      if (!foundNewlyDropped) break;
    }

    // resolve deferred after-deps: only add ordering edges for steps
    // already present in the graph (comesAfter does not pull in steps)
    for (const { step, target } of deferredAfterDeps) {
      if (isDroppedStep(step, graph)) continue;
      const entry = graph.get(step)!;
      for (const t of unwrapSteps(target)) {
        if (graph.has(t) && !isDroppedStep(t, graph)) {
          entry.afterDeps.add(t);
        }
      }
    }

    this.#cachedGraph = graph;
    this.#cachedLeafSteps = leafSteps;
    this.#cachedMembership = membership;
    this.#cachedDroppedSteps = droppedSteps;
    return { graph, leafSteps, membership, droppedSteps };
  }

  /**
   * Resolves every step the job runs, in execution order, with parallel group
   * members flattened into the list. `#resolveUnits` is the grouped form used
   * for serialization.
   */
  [internal.resolveSteps](): Step<string>[] {
    const { graph, leafSteps } = this.#buildGraph();
    const priority = computePriorities(graph, leafSteps);
    const ordered = topoSort(new Set(graph.keys()), priority, graph);
    return ordered.filter((s) => !isDroppedStep(s, graph));
  }

  /**
   * Resolves the job's steps into ordered units. Each unit is either a single
   * step or a parallel group whose members run concurrently. Parallel groups
   * are contracted to a single node for ordering, so the whole block is placed
   * as a unit relative to its dependencies and stays contiguous in the output.
   */
  #resolveUnits(): ResolvedUnit[] {
    const { graph, leafSteps, membership } = this.#buildGraph();
    const { memberToGroup, groupMembers } = membership;

    // representative node of a step: its parallel group, or the step itself
    const repOf = (s: Step<string>): Step<string> => memberToGroup.get(s) ?? s;

    // build a contracted graph with one node per group + each free step
    const nodes = new Set<Step<string>>();
    for (const s of graph.keys()) nodes.add(repOf(s));

    const contracted = new Map<Step<string>, GraphEntry>();
    for (const node of nodes) {
      contracted.set(node, {
        deps: new Set(),
        depEdgeConditions: new Map(),
        afterDeps: new Set(),
        contexts: [],
      });
    }
    for (const [s, entry] of graph) {
      const from = repOf(s);
      const cEntry = contracted.get(from)!;
      for (const dep of entry.deps) {
        const to = repOf(dep);
        if (to === from) {
          if (s === dep) {
            throw new Error(
              `Cycle detected in step ordering: ${stepLabel(s)} → ${
                stepLabel(s)
              }`,
            );
          }
          throw new Error(
            `Steps in a parallel group cannot depend on each other: ${
              stepLabel(dep)
            } → ${stepLabel(s)}`,
          );
        }
        cEntry.deps.add(to);
      }
      for (const dep of entry.afterDeps) {
        const to = repOf(dep);
        if (to === from) {
          if (s === dep) {
            throw new Error(
              `Cycle detected in step ordering: ${stepLabel(s)} → ${
                stepLabel(s)
              }`,
            );
          }
          throw new Error(
            `Steps in a parallel group cannot be ordered after each other: ${
              stepLabel(dep)
            } → ${stepLabel(s)}`,
          );
        }
        cEntry.afterDeps.add(to);
      }
    }

    // compute priorities on the contracted graph so a parallel group's minimum
    // priority propagates through all of its members' dependencies
    const contractedPriority = computePriorities(
      contracted,
      leafSteps.map(repOf),
    );

    return topoSort(nodes, contractedPriority, contracted).map((node) => {
      const members = groupMembers.get(node);
      return members
        ? { parallel: true, steps: members }
        : { parallel: false, steps: [node] };
    });
  }

  /**
   * Infers the jobs this job depends on: the explicitly declared `needs` plus
   * every job referenced by an expression anywhere in the job's configuration
   * or steps. The result is deduplicated and ordered deterministically.
   */
  [internal.inferNeeds](stepOwners?: Map<Step<string>, Job[]>): Job[] {
    const config = this.#config;
    const jobSources = new Set<Job>();

    // explicit needs
    if (config.needs) {
      for (const j of config.needs) jobSources.add(j);
    }

    // fields common to both job kinds
    collectJobSources(config.name, jobSources);
    if (
      config.if != null && !isAlwaysTrue(config.if) && !isAlwaysFalse(config.if)
    ) {
      collectJobSources(config.if, jobSources);
    }

    if ("uses" in config) {
      // Reusable workflow job — collect from with/secrets. `secrets: "inherit"`
      // is a plain string, so it contributes nothing.
      collectJobSources(config.with, jobSources);
      collectJobSources(config.secrets, jobSources);
    } else {
      // steps job — every field that can embed an expression, then the steps
      collectJobSources(config.env, jobSources);
      collectJobSources(config.runsOn, jobSources);
      collectJobSources(config.environment, jobSources);
      collectJobSources(config.container, jobSources);
      collectJobSources(config.services, jobSources);
      collectJobSources(config.strategy, jobSources);
      collectJobSources(this.#outputDefs, jobSources);

      const { graph } = this.#buildGraph();
      collectJobSourcesFromGraph(graph, jobSources, stepOwners);
    }

    // filter out self-references (can happen with cross-job deps in the same
    // job) and deduplicate by id so factory-rebuilt Job instances don't emit
    // duplicate needs
    const seen = new Set<string>([this.#id]);
    const unique: Job[] = [];
    for (const j of jobSources) {
      if (!seen.has(j.id)) {
        seen.add(j.id);
        unique.push(j);
      }
    }
    return unique;
  }

  /** Serializes the job to its GitHub Actions YAML object representation. */
  [internal.toYaml](
    stepOwners?: Map<Step<string>, Job[]>,
  ): Record<string, unknown> {
    const config = this.#config;
    const result: Record<string, unknown> = {};

    if (config.name != null) {
      result.name = config.name instanceof ExpressionValue
        ? config.name.toString()
        : config.name;
    }

    const needs = this[internal.inferNeeds](stepOwners);
    if (needs.length > 0) {
      result.needs = needs.map((j) => j.id);
    }

    if (config.if != null && !isAlwaysTrue(config.if)) {
      result.if = serializeConditionLike(config.if);
    }

    if ("uses" in config) {
      // reusable workflow job
      if (config.permissions != null) {
        result.permissions = serializePermissions(config.permissions);
      }

      if (config.concurrency != null) {
        const c: Record<string, unknown> = {
          group: config.concurrency.group,
        };
        if (config.concurrency.cancelInProgress != null) {
          c["cancel-in-progress"] = config.concurrency.cancelInProgress;
        }
        result.concurrency = c;
      }

      result.uses = config.uses;

      if (config.with != null) {
        result.with = serializeConfigValues(config.with);
      }

      if (config.secrets != null) {
        result.secrets = config.secrets === "inherit"
          ? "inherit"
          : serializeConfigValues(config.secrets);
      }

      return result;
    }

    // steps-based job
    result["runs-on"] = serializeRunsOn(config.runsOn);

    if (config.container != null) {
      result.container = typeof config.container === "string"
        ? config.container
        : serializeService(config.container);
    }

    if (config.permissions != null) {
      result.permissions = serializePermissions(config.permissions);
    }

    if (config.environment != null) {
      result.environment = serializeEnvironment(config.environment);
    }

    if (config.concurrency != null) {
      const c: Record<string, unknown> = {
        group: config.concurrency.group,
      };
      if (config.concurrency.cancelInProgress != null) {
        c["cancel-in-progress"] = config.concurrency.cancelInProgress;
      }
      result.concurrency = c;
    }

    if (config.timeoutMinutes != null) {
      result["timeout-minutes"] = config.timeoutMinutes;
    }

    if (config.continueOnError != null) {
      result["continue-on-error"] = config.continueOnError;
    }

    if (config.defaults != null) {
      const defaults = serializeDefaults(config.defaults);
      if (defaults != null) result.defaults = defaults;
    }

    if (config.strategy != null) {
      const s: Record<string, unknown> = {};
      if (config.strategy.matrix != null) {
        s.matrix = serializeMatrix(config.strategy.matrix);
      }
      if (config.strategy.failFast != null) {
        const ff = config.strategy.failFast;
        s["fail-fast"] = typeof ff === "boolean" || typeof ff === "string"
          ? ff
          : ff.toString();
      }
      if (config.strategy.maxParallel != null) {
        s["max-parallel"] = config.strategy.maxParallel;
      }
      // an empty strategy is meaningless — omit it rather than emit `{}`
      if (Object.keys(s).length > 0) {
        result.strategy = s;
      }
    }

    if (config.env != null) {
      result.env = serializeConfigValues(config.env);
    }

    if (config.services != null) {
      const services: Record<string, unknown> = Object.create(null);
      for (const [name, svc] of Object.entries(config.services)) {
        services[name] = serializeService(svc);
      }
      result.services = services;
    }

    const { steps, outputs } = this[internal.toStepsYaml](
      `Job "${this.#id}"`,
      "job",
    );
    if (outputs != null) {
      result.outputs = outputs;
    }
    result.steps = steps;

    return result;
  }

  /**
   * Serializes the job's resolved steps and the outputs declared against them.
   *
   * Steps are resolved before outputs so outputs and wait/cancel targets can be
   * validated against the steps that actually survive condition filtering.
   * `owner` and `ownerNoun` name what the steps belong to in those validation
   * error messages, so a composite action built on this method reports itself
   * rather than a job.
   */
  [internal.toStepsYaml](
    owner: string,
    ownerNoun: string,
  ): { steps: unknown[]; outputs: Record<string, string> | undefined } {
    const { graph, droppedSteps } = this.#buildGraph();
    const units = this.#resolveUnits();
    const effectiveConditions = computeEffectiveConditions(
      units.flatMap((u) => u.steps),
      graph,
    );
    const isVisible = (s: Step<string>) => {
      const cond = effectiveConditions.get(s);
      return cond == null || !isAlwaysFalse(cond);
    };
    const visibleSteps = new Set<Step<string>>();
    for (const unit of units) {
      for (const s of unit.steps) {
        if (isVisible(s)) visibleSteps.add(s);
      }
    }
    const isEmitted = (s: Step<string>): boolean => {
      if (!visibleSteps.has(s)) return false;
      const refs = waitCancelTargetRefs(s);
      if (refs == null) return true;
      const kind = s.config.cancel != null ? "cancel" : "wait";
      for (const ref of refs) {
        if (isDeadWaitCancelRef(ref)) continue;
        const target = unwrapStep(ref);
        if (!graph.has(target) && !droppedSteps.has(target)) {
          throw new Error(
            `${owner} ${kind} step references step "${
              stepLabel(target)
            }", which is not one of the ${ownerNoun}'s steps.`,
          );
        }
      }
      return refs.some((ref) =>
        !isDeadWaitCancelRef(ref) && visibleSteps.has(unwrapStep(ref))
      );
    };
    const serialize = (s: Step<string>) =>
      s[internal.toYaml](effectiveConditions.get(s), visibleSteps);

    const emittedSteps = new Set<Step<string>>();
    const steps: unknown[] = [];
    for (const unit of units) {
      const visible = unit.steps.filter(isEmitted);
      if (visible.length === 0) continue;
      for (const s of visible) emittedSteps.add(s);
      // a parallel block only makes sense with more than one step; collapse a
      // single remaining step back to a normal sequential step
      if (unit.parallel && visible.length > 1) {
        steps.push({ parallel: visible.map(serialize) });
      } else {
        for (const s of visible) steps.push(serialize(s));
      }
    }

    let outputs: Record<string, string> | undefined;
    if (Object.keys(this.#outputDefs).length > 0) {
      outputs = Object.create(null) as Record<string, string>;
      for (const [name, exprValue] of Object.entries(this.#outputDefs)) {
        assertOutputStepsAreEmitted(
          owner,
          ownerNoun,
          name,
          exprValue,
          emittedSteps,
        );
        outputs[name] = exprValue.toString();
      }
    }

    return { steps, outputs };
  }
}

/**
 * Rejects an output whose expression references a step its owner does not
 * emit — either a step belonging to another job, or one dropped because its
 * condition is always false. GitHub resolves `steps.<id>.outputs.*` within
 * the job only, so such an output would silently be empty at runtime.
 */
function assertOutputStepsAreEmitted(
  owner: string,
  ownerNoun: string,
  name: string,
  value: ExpressionValue,
  emittedSteps: Set<Step<string>>,
): void {
  for (const source of value[internal.allSources]) {
    if (isStepSource(source)) {
      const step = stepOfSource(source);
      if (!emittedSteps.has(step)) {
        throw new Error(
          `${owner} output "${name}" references step "${
            stepLabel(step)
          }", which is not one of the ${ownerNoun}'s steps.`,
        );
      }
    }
  }
}

/** Creates a job, with helpers for defining its parts. */
export interface JobFunction {
  /** Creates a job with the given id. */
  (id: string, config: JobDef): Job;
  /**
   * Defines a build matrix, returning it with a typed property per matrix key
   * (including keys introduced by `include` entries) holding that key's
   * `matrix.<key>` expression.
   */
  defineMatrix<const T extends Record<string, unknown>>(
    def: T,
  ): MatrixWithExprs<ExtractMatrixKeys<T>>;
}

/** Creates a job with the given id. */
export const job: JobFunction = Object.assign(createJob, { defineMatrix });

function createJob(id: string, config: JobDef): Job {
  if ("uses" in config) {
    const { id: _id, ...reusableConfig } = config;
    return new Job(id, reusableConfig);
  }
  const { id: _id, steps, outputs, ...jobConfig } = config;
  return new Job(id, jobConfig, {
    steps: Array.isArray(steps) ? steps : [steps],
    outputs,
  });
}

// --- effective conditions ---

/**
 * Computes effective conditions for all steps. Each step's effective condition
 * is the combination of its collected context conditions (OR'd together,
 * simplified) AND'd with its intrinsic config.if.
 *
 * Context conditions are collected during the tree walk — they flow DOWN
 * from parent groups and StepRef conditions through dependencies, so shared
 * top-level conditions like `!(matrix.skip)` naturally stay factored out.
 */
function computeEffectiveConditions(
  steps: Step<string>[],
  graph: Map<Step<string>, GraphEntry>,
): Map<Step<string>, Condition | undefined> {
  const effective = new Map<Step<string>, Condition | undefined>();
  for (const s of steps) {
    effective.set(s, effectiveConditionOf(s, graph.get(s)!));
  }
  return effective;
}

function effectiveConditionOf(
  step: Step<string>,
  entry: GraphEntry,
): Condition | undefined {
  const configIf = step.config.if != null
    ? toCondition(step.config.if)
    : undefined;
  const configHasStatus = configIf != null && containsStatusCheck(configIf);
  const ctx = combineContexts(entry, configHasStatus);
  if (ctx != null && configIf != null) {
    const simplified = simplifyContextAndConfigIf(ctx, configIf);
    return deduplicateAndTerms(simplified);
  }
  return ctx ?? configIf;
}

/**
 * Drops AND-children of `configIf` (such as `y || (failure() && dep.v)`) that
 * are already implied by a term shared across every OR-branch of `ctx` (such as
 * `y || (always() && x && y)`), while preserving status checks and wrapper-only
 * sources.
 */
function simplifyContextAndConfigIf(
  ctx: Condition,
  configIf: Condition,
): Condition {
  const ctxBranches = ctx[internal.flattenOr]();
  if (ctxBranches.length <= 1) return ctx.and(configIf);

  const commonCtxTerms = new Set(ctxBranches[0][internal.getAndTerms]());
  for (let i = 1; i < ctxBranches.length && commonCtxTerms.size > 0; i++) {
    const terms = new Set(ctxBranches[i][internal.getAndTerms]());
    for (const t of commonCtxTerms) {
      if (!terms.has(t)) commonCtxTerms.delete(t);
    }
  }
  if (commonCtxTerms.size === 0) return ctx.and(configIf);

  const configChildren = hasWrapperOnlySources(configIf, "&&")
    ? [configIf]
    : configIf[internal.flattenAnd]();
  const dropped: Condition[] = [];
  const kept: Condition[] = [];
  for (const child of configChildren) {
    const orTerms = !hasWrapperOnlySources(child, "||")
      ? child[internal.flattenOr]()
      : [child];
    const implied = orTerms.some((d) =>
      isSubsetOf(new Set(d[internal.getAndTerms]()), commonCtxTerms)
    );
    const dropsWrapper = hasWrapperOnlySources(child, "||") ||
      orTerms.some((d) =>
        hasWrapperOnlySources(d, "&&") ||
        (hasAnyWrapperOnlySources(d) &&
          !isSubsetOf(new Set(d[internal.getAndTerms]()), commonCtxTerms)) ||
        d[internal.flattenAnd]().some(
          (leaf) =>
            hasAnyWrapperOnlySources(leaf) &&
            !commonCtxTerms.has(leaf.toExpression()),
        )
      );
    if (implied && !dropsWrapper) {
      dropped.push(child);
    } else {
      kept.push(child);
    }
  }
  if (dropped.length === 0) return ctx.and(configIf);
  if (
    containsStatusCheck(configIf) &&
    !containsStatusCheck(ctx) &&
    !kept.some(containsStatusCheck)
  ) {
    return ctx.and(configIf);
  }
  const updatedCtx = mergeMatchingSubtreeSources(ctx, dropped);
  if (kept.length === 0) return updatedCtx;
  let rest = kept[0];
  for (let i = 1; i < kept.length; i++) rest = rest.and(kept[i]);
  return updatedCtx.and(mergeMatchingSubtreeSources(rest, dropped));
}

function isDeadCondition(condition?: ConditionLike): boolean {
  return condition != null && isAlwaysFalse(toCondition(condition));
}

/**
 * Checks whether a condition is always false or a boolean contradiction
 * (e.g. `A && !A`, or an OR whose branches are all contradictions).
 */
function isContradictoryCondition(condition?: ConditionLike): boolean {
  if (condition == null) return false;
  const cond = toCondition(condition);
  if (isAlwaysFalse(cond)) return true;
  const orBranches = cond[internal.flattenOr]();
  if (orBranches.length > 1) {
    return orBranches.every((b) => isContradictoryCondition(b));
  }
  return hasContradictoryAndTerms(cond[internal.flattenAnd](), { steps: 64 });
}

function hasContradictoryAndTerms(
  terms: readonly Condition[],
  budget: { steps: number },
): boolean {
  for (let i = 0; i < terms.length; i++) {
    if (isAlwaysFalse(terms[i])) return true;
    for (let j = i + 1; j < terms.length; j++) {
      if (areComplements(terms[i], terms[j])) return true;
    }
  }
  if (budget.steps <= 0) return false;
  // prioritize unit clauses (one surviving disjunct) before partial and
  // untouched OR-terms so leading unrelated or wider partial clauses do not
  // exhaust `budget.steps` before a contradicting chain is reached
  const unit: { idx: number; liveBranches: Condition[] }[] = [];
  const partial: { idx: number; liveBranches: Condition[] }[] = [];
  const other: { idx: number; liveBranches: Condition[] }[] = [];
  for (let i = 0; i < terms.length; i++) {
    const orBranches = terms[i][internal.flattenOr]();
    if (orBranches.length <= 1) continue;
    const liveBranches: Condition[] = [];
    for (const branch of orBranches) {
      const bTerms = branch[internal.flattenAnd]();
      const hitsLiteral = bTerms.some(
        (bt) =>
          isAlwaysFalse(bt) ||
          terms.some((t, k) => k !== i && areComplements(t, bt)),
      );
      if (!hitsLiteral) liveBranches.push(branch);
    }
    if (liveBranches.length === 0) return true;
    if (liveBranches.length === 1) {
      unit.push({ idx: i, liveBranches });
    } else if (orBranches.length <= 16) {
      if (liveBranches.length < orBranches.length) {
        partial.push({ idx: i, liveBranches });
      } else {
        other.push({ idx: i, liveBranches });
      }
    }
  }
  partial.sort((a, b) => a.liveBranches.length - b.liveBranches.length);
  for (const { idx, liveBranches } of [...unit, ...partial, ...other]) {
    if (budget.steps <= 0) return false;
    budget.steps--;
    const rest = terms.filter((_, k) => k !== idx);
    if (
      liveBranches.every((branch) =>
        hasContradictoryAndTerms(
          [...rest, ...branch[internal.flattenAnd]()],
          budget,
        )
      )
    ) {
      return true;
    }
  }
  return false;
}

function isDroppedStep(
  step: Step<string>,
  graph: Map<Step<string>, GraphEntry>,
): boolean {
  const entry = graph.get(step);
  if (entry == null) return false;
  const cond = effectiveConditionOf(step, entry);
  return cond != null && isAlwaysFalse(cond);
}

function hasOnlyDroppedWaitCancelTargets(
  step: Step<string>,
  graph: Map<Step<string>, GraphEntry>,
  droppedSteps: ReadonlySet<Step<string>>,
): boolean {
  const refs = waitCancelTargetRefs(step);
  if (refs == null) return false;
  return refs.every((ref) => {
    if (isDeadWaitCancelRef(ref)) return true;
    const t = unwrapStep(ref);
    return graph.has(t) ? isDroppedStep(t, graph) : droppedSteps.has(t);
  });
}

function waitCancelTargetRefs(
  step: Step<string>,
): readonly StepLike[] | undefined {
  if (step.config.cancel != null) return [step.config.cancel];
  if (step.config.wait != null) {
    return Array.isArray(step.config.wait)
      ? step.config.wait
      : [step.config.wait as StepLike];
  }
  return undefined;
}

// --- condition simplification ---

/**
 * Simplifies an array of conditions that will be OR'd together:
 * 1. Deduplicates identical conditions (by expression string)
 * 2. Deduplicates AND-terms within each condition (A && B && A → A && B)
 * 3. Complement elimination: A && X || A && !X → A (with inline OR-flattening)
 * 4. Deduplicates again, since complement merges can produce duplicates
 * 5. Absorption: A || (A && B) → A (including disjunctive covers and OR-covers)
 * 6. Flattens remaining wrapper-free OR branches and re-runs steps 1–5
 * 7. Simplifies factored subsets sharing an AND-term when a wrapper-free
 *    disjunctive AND-child survives into the subset's remainders and
 *    `simplifyOrBranches` simplifies those remainders
 * 8. Common factor extraction: (A && B) || (A && C) → A && (B || C)
 *
 * Direct absorption runs before flattening nested OR branches so compound
 * conditions still match their parents in O(1) without expansion.
 */
function simplifyOrConditions(
  input: Condition[],
  tautology?: { hit: boolean },
  factorBudget: { remaining: number } = { remaining: 32 },
): Condition | undefined {
  const terms = simplifyOrBranches(input, tautology, factorBudget);
  if (terms.length === 0) return undefined;
  if (terms.length === 1) return terms[0];

  // 8. common factor extraction: (A && B) || (A && C) → A && (B || C)
  const factored = extractCommonFactors(terms, factorBudget);
  if (factored != null) return factored;

  // OR the remaining conditions together so absorption sees every branch
  return orConditions(terms);
}

/**
 * Runs steps 1–7 of `simplifyOrConditions` (dedup, complement elimination,
 * absorption, post-absorption nested-OR flattening, and partial factored-group
 * simplification) and returns the resulting disjunctive branches before full
 * common factor extraction.
 */
function simplifyOrBranches(
  input: readonly Condition[],
  tautology?: { hit: boolean },
  factorBudget: { remaining: number } = { remaining: 32 },
): Condition[] {
  if (input.length === 0) return [];
  if (input.length === 1) return [input[0]];

  // 1. dedup by expression string and drop always-false branches when any
  // non-false branch exists
  let terms = deduplicateConditions([...input]);
  const liveTerms = terms.filter((t) => !isAlwaysFalse(t));
  if (liveTerms.length > 0) terms = liveTerms;
  if (terms.length <= 1) return terms;
  if (terms.some(isAlwaysTrue)) {
    if (tautology) tautology.hit = true;
    return [
      terms.some(containsStatusCheck)
        ? conditions.status.always()
        : conditions.isTrue(),
    ];
  }

  // 2. dedup AND-terms within each condition
  terms = terms.map(deduplicateAndTerms);

  // 3. complement elimination (iterative, with inline OR-flattening)
  terms = complementEliminate(
    terms,
    tautology
      ? () => {
        tautology.hit = true;
      }
      : undefined,
  );
  if (terms.length <= 1) return terms;

  // 4. dedup again after complement merges
  terms = deduplicateConditions(terms);
  if (terms.length <= 1) return terms;

  // 5. absorption: if A's AND-terms ⊆ B's AND-terms, B is redundant
  terms = applyAbsorption(terms);
  if (terms.length <= 1) return terms;

  // 6. flatten remaining wrapper-free OR branches so complement elimination,
  // absorption, and common factor extraction see inner disjuncts
  if (
    terms.some(
      (t) =>
        t[internal.flattenOr]().length > 1 && !hasWrapperOnlySources(t, "||"),
    )
  ) {
    const flattened: Condition[] = [];
    for (const t of terms) {
      if (
        t[internal.flattenOr]().length > 1 && !hasWrapperOnlySources(t, "||")
      ) {
        flattened.push(...t[internal.flattenOr]());
      } else {
        flattened.push(t);
      }
    }
    return simplifyOrBranches(flattened, tautology, factorBudget);
  }

  // 7. simplify factored subsets when a branch carries a disjunctive AND-child
  const factored = simplifyFactoredGroups(terms, tautology, factorBudget);
  if (factored !== terms) return factored;

  // 8. prune nested OR disjuncts already covered by a sibling OR branch
  //    (e.g. `A || (B && (A || C))` -> `A || (B && C)`)
  const pruned = pruneCoveredNestedOrDisjuncts(terms);
  if (pruned !== terms && factorBudget.remaining > 0) {
    factorBudget.remaining--;
    return simplifyOrBranches(pruned, tautology, factorBudget);
  }
  return pruned;
}

function pruneCoveredNestedOrDisjuncts(terms: Condition[]): Condition[] {
  if (terms.length < 2) return terms;
  const result = [...terms];
  const makeInfo = (cond: Condition) => ({
    expr: cond.toExpression(),
    terms: new Set(cond[internal.getAndTerms]()),
    hasStatus: containsStatusCheck(cond),
    decomp: decomposeStatusForAbsorption(cond),
  });
  const info = result.map(makeInfo);
  let changed = false;

  for (let j = 0; j < result.length; j++) {
    if (hasWrapperOnlySources(result[j], "&&")) continue;
    const andChildren = result[j][internal.flattenAnd]();
    let updatedChildren: Condition[] | undefined;

    for (let k = 0; k < andChildren.length; k++) {
      const child = updatedChildren ? updatedChildren[k] : andChildren[k];
      const disjuncts = child[internal.flattenOr]();
      if (disjuncts.length <= 1 || hasWrapperOnlySources(child, "||")) continue;

      const curChildren = updatedChildren ?? andChildren;
      const restChildren = curChildren.filter((_, idx) => idx !== k);
      const kept: Condition[] = [];
      const dropped: {
        disjunct: Condition;
        donors: Condition[];
        coverIdx: number;
      }[] = [];

      for (const d of disjuncts) {
        if (hasWrapperOnlySources(d, "&&")) {
          kept.push(d);
          continue;
        }
        const dChildren = d[internal.flattenAnd]();
        const branchChildren = dedupAndChildren([
          ...restChildren,
          ...dChildren,
        ]);
        const branchTerms = new Set(
          branchChildren.map((c) => c.toExpression()),
        );
        const dHasStatus = containsStatusCheck(d);
        let dj: AbsorptionStatusDecomp | undefined;
        let coverIdx = -1;

        for (let i = 0; i < result.length; i++) {
          if (i === j) continue;
          const ti = info[i];
          const exactMatch = (!dHasStatus || ti.hasStatus) &&
            (isSubsetOf(ti.terms, branchTerms) || branchTerms.has(ti.expr));
          let statusMatch = false;
          if (
            !exactMatch && ti.decomp.mask !== undefined && ti.decomp.mask !== 0
          ) {
            dj ??= decomposeChildrenForAbsorption(branchChildren);
            if (ti.decomp.mask === STATUS_ALL) {
              statusMatch = isSubsetOf(
                ti.decomp.nonStatusTerms,
                dj.nonStatusTerms,
              );
            } else if (
              !dj.isBareNonStatus &&
              dj.mask !== undefined &&
              dj.mask !== 0 &&
              (ti.decomp.mask & dj.mask) === dj.mask
            ) {
              statusMatch = isSubsetOf(
                ti.decomp.nonStatusTerms,
                dj.nonStatusTerms,
              );
            }
          }
          if (!exactMatch && !statusMatch) continue;
          const dropsWrapper = statusMatch
            ? dChildren.some(
              (c) =>
                !ti.decomp.nonStatusTerms.has(c.toExpression()) &&
                hasAnyWrapperOnlySources(c),
            )
            : dChildren.some(
              (c) =>
                !ti.terms.has(c.toExpression()) &&
                c.toExpression() !== ti.expr &&
                hasAnyWrapperOnlySources(c),
            );
          if (!dropsWrapper) {
            coverIdx = i;
            break;
          }
        }

        if (coverIdx !== -1) {
          dropped.push({ disjunct: d, donors: branchChildren, coverIdx });
        } else {
          kept.push(d);
        }
      }

      if (dropped.length > 0 && kept.length > 0) {
        const droppedDisjuncts = dropped.map((item) => item.disjunct);
        for (const item of dropped) {
          result[item.coverIdx] = mergeMatchingAndChildSources(
            result[item.coverIdx],
            item.donors,
          );
          info[item.coverIdx] = makeInfo(result[item.coverIdx]);
        }
        const mergedKept = kept.map((c) =>
          mergeMatchingSubtreeSources(c, droppedDisjuncts)
        );
        const rebuiltOr = mergedKept.length === 1
          ? mergedKept[0]
          : orConditions(mergedKept);
        updatedChildren = curChildren.map((c, idx) =>
          idx === k
            ? rebuiltOr
            : mergeMatchingSubtreeSources(c, droppedDisjuncts)
        );
      }
    }

    if (updatedChildren) {
      let rebuilt = updatedChildren[0];
      for (let k = 1; k < updatedChildren.length; k++) {
        rebuilt = rebuilt.and(updatedChildren[k]);
      }
      result[j] = deduplicateAndTerms(rebuilt);
      info[j] = makeInfo(result[j]);
      changed = true;
    }
  }

  return changed ? result : terms;
}

/**
 * Simplifies proper subsets of `terms` that share an AND-term (including
 * shared disjunctive AND-terms) when at least one wrapper-free disjunctive
 * AND-child survives into the subset's remainders and `simplifyOrBranches`
 * simplifies those remainders.
 */
function simplifyFactoredGroups(
  terms: Condition[],
  tautology: { hit: boolean } | undefined,
  budget: { remaining: number },
): Condition[] {
  if (terms.length < 3 || budget.remaining <= 0) return terms;

  const branchInfo = terms.map((t) => {
    if (hasWrapperOnlySources(t, "&&")) return undefined;
    const children = t[internal.flattenAnd]();
    const andTerms = new Set<string>();
    const disjunctiveTerms = new Set<string>();
    for (const c of children) {
      const expr = c.toExpression();
      andTerms.add(expr);
      if (
        c[internal.flattenOr]().length > 1 && !hasWrapperOnlySources(c, "||")
      ) {
        disjunctiveTerms.add(expr);
      }
    }
    return { andTerms, disjunctiveTerms };
  });

  const factorIndices = new Map<string, number[]>();
  for (let i = 0; i < terms.length; i++) {
    const info = branchInfo[i];
    if (!info) continue;
    for (const termExpr of info.andTerms) {
      let indices = factorIndices.get(termExpr);
      if (!indices) {
        indices = [];
        factorIndices.set(termExpr, indices);
      }
      indices.push(i);
    }
  }

  const candidates: number[][] = [];
  const seenGroups = new Set<string>();
  for (const indices of factorIndices.values()) {
    if (indices.length < 2 || indices.length >= terms.length) continue;
    const key = indices.join(",");
    if (seenGroups.has(key)) continue;
    seenGroups.add(key);
    // admit a group only when at least one wrapper-free disjunctive AND-child
    // survives into its remainders (i.e. is not shared by every branch in the group)
    const hasRemainderDisjunctive = indices.some((i) =>
      [...branchInfo[i]!.disjunctiveTerms].some((d) =>
        !indices.every((j) => branchInfo[j]!.andTerms.has(d))
      )
    );
    if (!hasRemainderDisjunctive) continue;
    candidates.push(indices);
  }
  if (candidates.length === 0) return terms;

  // try smallest (most specific) shared groups first
  candidates.sort((a, b) => a.length - b.length);

  for (const indices of candidates) {
    if (budget.remaining <= 0) break;
    budget.remaining--;
    const group = indices.map((i) => terms[i]);
    const collapsed = extractCommonFactors(group, budget, true);
    if (!collapsed) continue;

    const groupSet = new Set(indices);
    const firstIdx = indices[0];
    const next: Condition[] = [];
    for (let i = 0; i < terms.length; i++) {
      if (i === firstIdx) {
        next.push(collapsed);
      } else if (!groupSet.has(i)) {
        next.push(mergeMatchingSubtreeSources(terms[i], group));
      }
    }
    return simplifyOrBranches(next, tautology, budget);
  }

  return terms;
}

function deduplicateConditions(terms: Condition[]): Condition[] {
  const indexByExpr = new Map<string, number>();
  const unique: Condition[] = [];
  for (const c of terms) {
    const expr = c.toExpression();
    const existing = indexByExpr.get(expr);
    if (existing !== undefined) {
      unique[existing] = mergeDuplicateSources(unique[existing], c);
    } else {
      indexByExpr.set(expr, unique.length);
      unique.push(c);
    }
  }
  return unique;
}

/** Removes duplicate AND-terms within a single condition: A && B && A → A && B */
function deduplicateAndTerms(c: Condition): Condition {
  const children = c[internal.flattenAnd]();
  if (children.length <= 1) return c;

  const indexByExpr = new Map<string, number>();
  const unique: Condition[] = [];
  for (const child of children) {
    const expr = child.toExpression();
    const existing = indexByExpr.get(expr);
    if (existing !== undefined) {
      unique[existing] = mergeDuplicateSources(unique[existing], child);
    } else {
      indexByExpr.set(expr, unique.length);
      unique.push(child);
    }
  }

  if (unique.length === children.length) return c;

  let result = unique[0];
  for (let i = 1; i < unique.length; i++) {
    result = result.and(unique[i]);
  }
  const wrapper = wrapperSourcesOf(c, "&&");
  return wrapper.size > 0 ? result[internal.withSources](wrapper) : result;
}

/**
 * Iteratively merges OR-terms that differ in exactly one complementary
 * AND-term: (A && X) || (A && !X) → A
 */
function complementEliminate(
  terms: Condition[],
  onTautology?: () => void,
): Condition[] {
  const droppedPairs: Condition[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < terms.length; i++) {
      for (let j = i + 1; j < terms.length; j++) {
        const merged = tryComplementMerge(terms[i], terms[j]);
        if (merged === "tautology") {
          onTautology?.();
          // A || !A = always true → return isTrue() (omitted at serialization,
          // while preserving sibling status checks), or always() when a status
          // check function was present (disabling GitHub's implicit success())
          return [
            terms.some(containsStatusCheck)
              ? conditions.status.always()
              : conditions.isTrue(),
          ];
        }
        if (merged !== undefined) {
          droppedPairs.push(terms[i], terms[j]);
          terms[i] = merged;
          terms.splice(j, 1);
          // re-flatten in case the merged result is an OR, unless the outer
          // wrapper carries sources that aren't tracked on any individual child
          const flattened = terms[i][internal.flattenOr]();
          if (
            flattened.length > 1 && !hasWrapperOnlySources(terms[i], "||")
          ) {
            terms.splice(i, 1, ...flattened);
          }
          changed = true;
          break outer;
        }
      }
    }
  }
  if (droppedPairs.length > 0) {
    return terms.map((t) => mergeMatchingSubtreeSources(t, droppedPairs));
  }
  return terms;
}

/**
 * Tries to merge two conditions that differ in exactly one complementary
 * AND-term. Returns the merged condition, "tautology" if the result is
 * always true, or undefined if they can't be merged.
 */
function tryComplementMerge(
  a: Condition,
  b: Condition,
): Condition | "tautology" | undefined {
  const aChildren = a[internal.flattenAnd]();
  const bChildren = b[internal.flattenAnd]();

  const aMap = new Map<string, Condition>();
  for (const c of aChildren) {
    const expr = c.toExpression();
    const prev = aMap.get(expr);
    aMap.set(expr, prev ? mergeDuplicateSources(prev, c) : c);
  }
  const bMap = new Map<string, Condition>();
  for (const c of bChildren) {
    const expr = c.toExpression();
    const prev = bMap.get(expr);
    bMap.set(expr, prev ? mergeDuplicateSources(prev, c) : c);
  }

  const aOnly: Condition[] = [];
  let commonCount = 0;
  for (const [expr, cond] of aMap) {
    if (bMap.has(expr)) commonCount++;
    else aOnly.push(cond);
  }
  const bOnly: Condition[] = [];
  for (const [expr, cond] of bMap) {
    if (!aMap.has(expr)) bOnly.push(cond);
  }

  if (aOnly.length !== 1 || bOnly.length !== 1) return undefined;
  if (!areComplements(aOnly[0], bOnly[0])) return undefined;

  if (commonCount === 0) return "tautology";

  // wrapper-only sources on the outer conjunction or on the cancelled
  // complementary terms cannot be attributed safely, so skip merging
  if (
    hasWrapperOnlySources(a, "&&") ||
    hasWrapperOnlySources(b, "&&") ||
    hasAnyWrapperOnlySources(aOnly[0]) ||
    hasAnyWrapperOnlySources(bOnly[0])
  ) {
    return undefined;
  }

  // reconstruct from a's common AND-children, carrying over sources from b's
  // matching common children
  const aOnlyExpr = aOnly[0].toExpression();
  const filtered: Condition[] = [];
  for (const [expr, cond] of aMap) {
    if (expr === aOnlyExpr) continue;
    const bMatch = bMap.get(expr);
    filtered.push(bMatch ? mergeDuplicateSources(cond, bMatch) : cond);
  }

  let result = filtered[0];
  for (let i = 1; i < filtered.length; i++) {
    result = result.and(filtered[i]);
  }
  result = mergeMatchingSubtreeSources(result, [aOnly[0], bOnly[0]]);
  if (
    (containsStatusCheck(a) || containsStatusCheck(b)) &&
    !containsStatusCheck(result)
  ) {
    return conditions.status.always().and(result);
  }
  return result;
}

/** Checks whether two conditions are boolean complements. */
function areComplements(a: Condition, b: Condition): boolean {
  const aExpr = a.toExpression();
  const bExpr = b.toExpression();
  return a.not().toExpression() === bExpr ||
    b.not().toExpression() === aExpr ||
    aExpr === `!(${bExpr})` ||
    bExpr === `!(${aExpr})`;
}

function applyAbsorption(terms: Condition[]): Condition[] {
  const initialTermSets = terms.map((c) => ({
    condition: c,
    terms: new Set(c[internal.getAndTerms]()),
  }));

  // merge branches with identical AND-term sets first (e.g. reordered A && B
  // vs B && A) so wrapper-only sources are preserved before strict-subset checks
  const merged = new Set<number>();
  for (let i = 0; i < initialTermSets.length; i++) {
    if (merged.has(i)) continue;
    for (let j = i + 1; j < initialTermSets.length; j++) {
      if (merged.has(j)) continue;
      if (
        initialTermSets[i].terms.size === initialTermSets[j].terms.size &&
        isSubsetOf(initialTermSets[i].terms, initialTermSets[j].terms)
      ) {
        merged.add(j);
        const jWrapper = wrapperSourcesOf(initialTermSets[j].condition, "&&");
        const updated = mergeMatchingAndChildSources(
          initialTermSets[i].condition,
          initialTermSets[j].condition,
        );
        initialTermSets[i].condition = jWrapper.size > 0
          ? updated[internal.withSources](jWrapper)
          : updated;
      }
    }
  }
  const termSets = initialTermSets.filter((_, i) => !merged.has(i));

  const pass1 = runAbsorptionPass(termSets, false);
  if (
    termSets.some(({ condition }) => containsStatusCheck(condition)) &&
    !pass1.some(containsStatusCheck)
  ) {
    // rerun with status-check branches protected from non-status-check covers
    // so status-check branches still absorb narrower status-check branches
    return runAbsorptionPass(termSets, true);
  }
  return pass1;
}

interface AbsorptionStatusDecomp {
  mask: number | undefined;
  isBareNonStatus: boolean;
  hasComplexStatus: boolean;
  nonStatusTerms: Set<string>;
}

function decomposeChildrenForAbsorption(
  children: readonly Condition[],
): AbsorptionStatusDecomp {
  if (!children.some(containsStatusCheck)) {
    return {
      mask: undefined,
      isBareNonStatus: true,
      hasComplexStatus: false,
      nonStatusTerms: new Set(children.map((c) => c.toExpression())),
    };
  }
  let mask = STATUS_ALL;
  let hasPure = false;
  let hasComplexStatus = false;
  const nonStatusTerms = new Set<string>();
  for (const child of children) {
    const m = statusTermMask(child);
    if (m !== undefined) {
      mask &= m;
      hasPure = true;
    } else if (containsStatusCheck(child)) {
      hasComplexStatus = true;
      nonStatusTerms.add(child.toExpression());
    } else {
      nonStatusTerms.add(child.toExpression());
    }
  }
  return {
    mask: hasPure && !hasComplexStatus ? mask : undefined,
    isBareNonStatus: false,
    hasComplexStatus,
    nonStatusTerms,
  };
}

function decomposeStatusForAbsorption(
  cond: Condition,
): AbsorptionStatusDecomp {
  if (!containsStatusCheck(cond)) {
    return {
      mask: undefined,
      isBareNonStatus: true,
      hasComplexStatus: false,
      nonStatusTerms: new Set(cond[internal.getAndTerms]()),
    };
  }
  return decomposeChildrenForAbsorption(cond[internal.flattenAnd]());
}

function runAbsorptionPass(
  baseTermSets: readonly { condition: Condition; terms: Set<string> }[],
  preserveStatusChecks: boolean,
): Condition[] {
  const termSets = baseTermSets.map(({ condition, terms }) => ({
    condition,
    terms,
  }));

  const dropsNestedWrapper = (
    donor: Condition,
    coverTerms: ReadonlySet<string>,
  ): boolean =>
    donor[internal.flattenAnd]().some(
      (c) => !coverTerms.has(c.toExpression()) && hasAnyWrapperOnlySources(c),
    );

  const statusDecomps = termSets.map(({ condition }) =>
    decomposeStatusForAbsorption(condition)
  );

  const statusSubsumes = (i: number, j: number): boolean => {
    const di = statusDecomps[i];
    const dj = statusDecomps[j];
    if (di.mask === undefined || di.mask === 0) return false;
    if (di.mask === STATUS_ALL) {
      if (!isSubsetOf(di.nonStatusTerms, dj.nonStatusTerms)) return false;
      const strictlyStronger =
        di.nonStatusTerms.size < dj.nonStatusTerms.size ||
        dj.isBareNonStatus ||
        dj.hasComplexStatus ||
        dj.mask !== STATUS_ALL;
      return strictlyStronger &&
        !hasWrapperOnlySources(termSets[j].condition, "&&") &&
        !dropsNestedWrapper(termSets[j].condition, di.nonStatusTerms);
    }
    if (dj.isBareNonStatus || dj.mask === undefined || dj.mask === 0) {
      return false;
    }
    if ((di.mask & dj.mask) !== dj.mask) return false;
    if (!isSubsetOf(di.nonStatusTerms, dj.nonStatusTerms)) return false;
    const strictlyStronger = di.mask !== dj.mask ||
      di.nonStatusTerms.size < dj.nonStatusTerms.size;
    return strictlyStronger &&
      !hasWrapperOnlySources(termSets[j].condition, "&&") &&
      !dropsNestedWrapper(termSets[j].condition, di.nonStatusTerms);
  };

  const absorbed = new Set<number>();
  for (let i = 0; i < termSets.length; i++) {
    if (absorbed.has(i)) continue;
    const iHasStatusCheck = containsStatusCheck(termSets[i].condition);
    for (let j = 0; j < termSets.length; j++) {
      if (i === j || absorbed.has(j)) continue;
      if (
        preserveStatusChecks &&
        !iHasStatusCheck &&
        containsStatusCheck(termSets[j].condition)
      ) {
        continue;
      }
      if (
        (termSets[i].terms.size < termSets[j].terms.size &&
          isSubsetOf(termSets[i].terms, termSets[j].terms) &&
          !hasWrapperOnlySources(termSets[j].condition, "&&") &&
          !dropsNestedWrapper(termSets[j].condition, termSets[i].terms)) ||
        statusSubsumes(i, j)
      ) {
        absorbed.add(j);
      }
    }
  }
  // keep a Phase A branch absorbed only while a surviving cover retains its
  // nested wrapper-only children (transitive chains can absorb an intermediate
  // cover before sources are merged)
  let phaseAPruned = true;
  while (phaseAPruned) {
    phaseAPruned = false;
    for (const j of absorbed) {
      let hasSurvivingCover = false;
      for (let i = 0; i < termSets.length; i++) {
        if (i === j || absorbed.has(i)) continue;
        if (
          preserveStatusChecks &&
          !containsStatusCheck(termSets[i].condition) &&
          containsStatusCheck(termSets[j].condition)
        ) {
          continue;
        }
        if (
          (termSets[i].terms.size < termSets[j].terms.size &&
            isSubsetOf(termSets[i].terms, termSets[j].terms) &&
            !dropsNestedWrapper(termSets[j].condition, termSets[i].terms)) ||
          statusSubsumes(i, j)
        ) {
          hasSurvivingCover = true;
          break;
        }
      }
      if (!hasSurvivingCover) {
        absorbed.delete(j);
        phaseAPruned = true;
      }
    }
  }

  const updateTermCondition = (i: number, next: Condition): boolean => {
    if (next === termSets[i].condition) return false;
    termSets[i].condition = next;
    // refresh cached AND-term strings whenever a RawCondition upgrade or
    // rebuild changes parenthesization (e.g. `(a || b) || c` -> `a || b || c`)
    termSets[i].terms = new Set(next[internal.getAndTerms]());
    return true;
  };

  type DonorGroup = {
    terms: ReadonlySet<string>;
    donors: readonly Condition[];
    status: AbsorptionStatusDecomp;
  };

  const donorGroupOf = (donors: readonly Condition[]): DonorGroup => {
    const terms = new Set(donors.map((d) => d.toExpression()));
    const status = donors.some(containsStatusCheck)
      ? decomposeChildrenForAbsorption(donors)
      : {
        mask: undefined,
        isBareNonStatus: true,
        hasComplexStatus: false,
        nonStatusTerms: terms,
      };
    return { terms, donors, status };
  };

  const conditionDonorGroups = (cond: Condition): DonorGroup[] => {
    const groups: DonorGroup[] = [{
      terms: new Set(cond[internal.getAndTerms]()),
      donors: [cond],
      status: decomposeStatusForAbsorption(cond),
    }];
    for (const branchDonors of expandDonorBranches(cond, MAX_OR_COVER_STEPS)) {
      groups.push(donorGroupOf(branchDonors));
    }
    return groups;
  };

  // collect all matching donors per surviving target in a single call so
  // outer-expression sources attach before inner RawCondition upgrades alter
  // parenthesization, and iterate to a fixed point as upgrades expose matches
  const propagateDonorsToFixedPoint = (groups: readonly DonorGroup[]) => {
    if (groups.length === 0) return;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < termSets.length; i++) {
        if (absorbed.has(i)) continue;
        const matchingDonors: Condition[] = [];
        for (const group of groups) {
          if (
            disjunctiveImplies(termSets[i].condition, group.terms, {
              remaining: MAX_OR_COVER_STEPS,
            })
          ) {
            matchingDonors.push(...group.donors);
          }
        }
        if (
          matchingDonors.length > 0 &&
          updateTermCondition(
            i,
            mergeMatchingDisjunctiveChildSources(
              termSets[i].condition,
              matchingDonors,
            ),
          )
        ) {
          changed = true;
        }
      }
    }
  };

  // batch exact subset and whole-compound donor merges per surviving cover
  // before any inner RawCondition upgrade can alter outer parenthesization
  const mergeDirectDonors = (groups: readonly DonorGroup[]) => {
    if (groups.length === 0) return;
    for (let i = 0; i < termSets.length; i++) {
      if (absorbed.has(i)) continue;
      const coverExpr = termSets[i].condition.toExpression();
      const di = decomposeStatusForAbsorption(termSets[i].condition);
      const matchingDonors: Condition[] = [];
      for (const group of groups) {
        const dg = group.status;
        const statusSubsumed = di.mask !== undefined &&
          di.mask !== 0 &&
          di.nonStatusTerms.size > 0 &&
          isSubsetOf(di.nonStatusTerms, dg.nonStatusTerms) &&
          (di.mask === STATUS_ALL ||
            (!dg.isBareNonStatus &&
              dg.mask !== undefined &&
              dg.mask !== 0 &&
              (di.mask & dg.mask) === dg.mask));
        if (
          isSubsetOf(termSets[i].terms, group.terms) ||
          group.terms.has(coverExpr) ||
          statusSubsumed
        ) {
          matchingDonors.push(...group.donors);
        }
      }
      if (matchingDonors.length > 0) {
        updateTermCondition(
          i,
          mergeMatchingAndChildSources(termSets[i].condition, matchingDonors),
        );
      }
    }
  };

  // carry sources of matching AND-children from strict-subset-absorbed branches
  // onto direct covers first (before disjunctive RawCondition upgrades can
  // alter parenthesization), then propagate onto disjunctive covers to a fixed
  // point before OR-cover checks wrapper-only sources
  const donorGroups: DonorGroup[] = [];
  for (let j = 0; j < termSets.length; j++) {
    if (absorbed.has(j)) {
      donorGroups.push(...conditionDonorGroups(termSets[j].condition));
    }
  }
  mergeDirectDonors(donorGroups);
  propagateDonorsToFixedPoint(donorGroups);

  // iterate OR-cover absorption (Phase B), disjunctive-child absorption
  // (Phase C), and incremental source propagation together to a fixed point so
  // upgrading a RawCondition inside a surviving branch exposes disjunctive or
  // normalized children for both Phase B and Phase C regardless of order
  let passChanged = true;
  while (passChanged) {
    passChanged = false;

    // OR-cover absorption: drop any branch whose disjunctive AND-child is
    // completely covered by other non-absorbed branches (e.g.
    // `outer && (A || B)` when `A` and `B` are both present)
    let phaseBChanged = true;
    while (phaseBChanged) {
      phaseBChanged = false;
      for (let j = 0; j < termSets.length; j++) {
        if (absorbed.has(j)) continue;
        const cover = findOrCover(
          j,
          termSets,
          absorbed,
          preserveStatusChecks,
          false,
        );
        if (!cover) continue;
        absorbed.add(j);
        phaseBChanged = true;
        for (const { donors } of cover) {
          donorGroups.push(donorGroupOf(donors));
        }
        donorGroups.push(...conditionDonorGroups(termSets[j].condition));
        mergeDirectDonors(donorGroups);
        propagateDonorsToFixedPoint(donorGroups);
      }
    }

    const newlyAbsorbed = new Set<number>();
    for (let i = 0; i < termSets.length; i++) {
      if (absorbed.has(i) || newlyAbsorbed.has(i)) continue;
      const iCond = termSets[i].condition;
      const iHasStatusCheck = containsStatusCheck(iCond);
      for (let j = 0; j < termSets.length; j++) {
        if (i === j || absorbed.has(j) || newlyAbsorbed.has(j)) continue;
        if (
          preserveStatusChecks &&
          !iHasStatusCheck &&
          containsStatusCheck(termSets[j].condition)
        ) {
          continue;
        }
        if (
          hasWrapperOnlySources(termSets[j].condition, "&&") ||
          dropsNestedWrapper(termSets[j].condition, termSets[i].terms)
        ) {
          continue;
        }
        if (
          disjunctiveImplies(iCond, termSets[j].terms, {
            remaining: MAX_OR_COVER_STEPS,
          })
        ) {
          newlyAbsorbed.add(j);
        }
      }
    }
    // prune transitive absorptions whose only wrapper-preserving cover was
    // itself absorbed in the same sweep before committing into `absorbed`
    let phaseCPruned = true;
    while (phaseCPruned) {
      phaseCPruned = false;
      for (const j of newlyAbsorbed) {
        let hasSurvivingCover = false;
        for (let i = 0; i < termSets.length; i++) {
          if (i === j || absorbed.has(i) || newlyAbsorbed.has(i)) continue;
          if (
            preserveStatusChecks &&
            !containsStatusCheck(termSets[i].condition) &&
            containsStatusCheck(termSets[j].condition)
          ) {
            continue;
          }
          if (
            !dropsNestedWrapper(termSets[j].condition, termSets[i].terms) &&
            disjunctiveImplies(termSets[i].condition, termSets[j].terms, {
              remaining: MAX_OR_COVER_STEPS,
            })
          ) {
            hasSurvivingCover = true;
            break;
          }
        }
        if (!hasSurvivingCover) {
          newlyAbsorbed.delete(j);
          phaseCPruned = true;
        }
      }
    }
    if (newlyAbsorbed.size > 0) {
      for (const j of newlyAbsorbed) {
        absorbed.add(j);
        donorGroups.push(...conditionDonorGroups(termSets[j].condition));
      }
      mergeDirectDonors(donorGroups);
      propagateDonorsToFixedPoint(donorGroups);
      passChanged = true;
    } else {
      // disjunctive OR-cover runs after Phase C reaches a fixed point so direct
      // disjunctive covers still batch before any RawCondition upgrade alters
      // outer parenthesization
      const usedAsCover = new Set<number>();
      let phaseDChanged = false;
      for (let j = 0; j < termSets.length; j++) {
        if (absorbed.has(j) || usedAsCover.has(j)) continue;
        const cover = findOrCover(
          j,
          termSets,
          absorbed,
          preserveStatusChecks,
          true,
        );
        if (!cover) continue;
        absorbed.add(j);
        phaseDChanged = true;
        for (const { donors, coverIndices } of cover) {
          for (const ci of coverIndices) usedAsCover.add(ci);
          donorGroups.push(donorGroupOf(donors));
        }
        donorGroups.push(...conditionDonorGroups(termSets[j].condition));
      }
      if (phaseDChanged) {
        mergeDirectDonors(donorGroups);
        propagateDonorsToFixedPoint(donorGroups);
        passChanged = true;
      }
    }
  }

  const absorbedConditions: Condition[] = [];
  for (const j of absorbed) absorbedConditions.push(termSets[j].condition);
  return termSets
    .filter((_, i) => !absorbed.has(i))
    .map(({ condition }) =>
      absorbedConditions.length > 0
        ? mergeMatchingSubtreeSources(condition, absorbedConditions)
        : condition
    );
}

const MAX_OR_COVER_STEPS = 64;

function dedupAndChildren(children: readonly Condition[]): Condition[] {
  const byExpr = new Map<string, Condition>();
  for (const child of children) {
    const expr = child.toExpression();
    const prev = byExpr.get(expr);
    byExpr.set(expr, prev ? mergeDuplicateSources(prev, child) : child);
  }
  return [...byExpr.values()];
}

function findOrCover(
  j: number,
  termSets: readonly { condition: Condition; terms: Set<string> }[],
  absorbed: ReadonlySet<number>,
  preserveStatusChecks: boolean,
  allowDisjunctive = false,
): { donors: Condition[]; coverIndices: number[] }[] | undefined {
  const jCond = termSets[j].condition;
  const rootChildren = dedupAndChildren(jCond[internal.flattenAnd]());
  if (hasWrapperOnlySources(jCond, "&&")) return undefined;
  const requireStatusCheckCover = preserveStatusChecks &&
    containsStatusCheck(jCond);

  const budget = { remaining: MAX_OR_COVER_STEPS };
  const siblingTermSet = new Set<string>();
  const addKnownAtoms = (cond: Condition) => {
    siblingTermSet.add(cond.toExpression());
    const ors = cond[internal.flattenOr]();
    if (ors.length > 1) {
      for (const o of ors) addKnownAtoms(o);
      return;
    }
    const ands = cond[internal.flattenAnd]();
    if (ands.length > 1) {
      for (const a of ands) addKnownAtoms(a);
    }
  };
  const siblingDecomps = termSets.map(({ condition }) =>
    decomposeStatusForAbsorption(condition)
  );
  for (let i = 0; i < termSets.length; i++) {
    if (i === j || absorbed.has(i)) continue;
    addKnownAtoms(termSets[i].condition);
    for (const t of termSets[i].terms) siblingTermSet.add(t);
  }

  const directCoverOf = (
    children: readonly Condition[],
    terms: ReadonlySet<string>,
  ): { coverIndices: number[]; hasStatusCheck: boolean } => {
    const coverIndices: number[] = [];
    let hasStatusCheck = false;
    let subDecomp: AbsorptionStatusDecomp | undefined;
    const getSubDecomp = () =>
      subDecomp ??= decomposeChildrenForAbsorption(children);
    for (let i = 0; i < termSets.length; i++) {
      if (i === j || absorbed.has(i)) continue;
      const coverExpr = termSets[i].condition.toExpression();
      const exactMatch = isSubsetOf(termSets[i].terms, terms) ||
        terms.has(coverExpr);
      const di = siblingDecomps[i];
      let statusMatch = false;
      if (!exactMatch && di.mask !== undefined && di.mask !== 0) {
        const dj = getSubDecomp();
        if (di.mask === STATUS_ALL) {
          statusMatch = isSubsetOf(di.nonStatusTerms, dj.nonStatusTerms);
        } else if (
          !dj.isBareNonStatus &&
          dj.mask !== undefined &&
          dj.mask !== 0 &&
          (di.mask & dj.mask) === dj.mask
        ) {
          statusMatch = isSubsetOf(di.nonStatusTerms, dj.nonStatusTerms);
        }
      }
      const disjMatch = allowDisjunctive &&
        !exactMatch &&
        !statusMatch &&
        disjunctiveImplies(termSets[i].condition, terms, {
          remaining: MAX_OR_COVER_STEPS,
        });
      if (!exactMatch && !statusMatch && !disjMatch) continue;
      const dropsWrapper = statusMatch
        ? children.some(
          (c) =>
            !di.nonStatusTerms.has(c.toExpression()) &&
            hasAnyWrapperOnlySources(c),
        )
        : children.some(
          (c) =>
            !termSets[i].terms.has(c.toExpression()) &&
            c.toExpression() !== coverExpr &&
            hasAnyWrapperOnlySources(c),
        );
      if (!dropsWrapper) {
        coverIndices.push(i);
        if (containsStatusCheck(termSets[i].condition)) {
          hasStatusCheck = true;
        }
      }
    }
    return { coverIndices, hasStatusCheck };
  };

  const coverConjunction = (
    children: readonly Condition[],
    mustIncludeStatusCheck: boolean,
  ): {
    cover: { donors: Condition[]; coverIndices: number[] }[];
    hasStatusCheck: boolean;
  } | undefined => {
    let fallback:
      | {
        cover: { donors: Condition[]; coverIndices: number[] }[];
        hasStatusCheck: boolean;
      }
      | undefined;

    for (const idx of orderedDisjunctIndices(children, siblingTermSet)) {
      const disjunct = children[idx];
      const disjunctBranches = disjunct[internal.flattenOr]();
      if (hasWrapperOnlySources(disjunct, "||")) continue;
      if (disjunctBranches.some((o) => hasWrapperOnlySources(o, "&&"))) {
        continue;
      }
      if (budget.remaining <= 0) break;
      budget.remaining--;

      const restChildren = children.filter((_, k) => k !== idx);
      const cover: { donors: Condition[]; coverIndices: number[] }[] = [];
      const deferredStatusChecks: Condition[][] = [];
      let allCovered = true;
      let anyStatusCheckCover = false;

      for (const branch of disjunctBranches) {
        const nextChildren = dedupAndChildren([
          ...branch[internal.flattenAnd](),
          ...restChildren,
        ]);
        const nextTerms = new Set(nextChildren.map((c) => c.toExpression()));
        const direct = directCoverOf(nextChildren, nextTerms);
        if (direct.coverIndices.length > 0) {
          cover.push({
            donors: nextChildren,
            coverIndices: direct.coverIndices,
          });
          if (direct.hasStatusCheck) {
            anyStatusCheckCover = true;
          } else if (requireStatusCheckCover) {
            deferredStatusChecks.push(nextChildren);
          }
          continue;
        }
        const sub = coverConjunction(nextChildren, false);
        if (!sub) {
          allCovered = false;
          break;
        }
        cover.push(...sub.cover);
        if (sub.hasStatusCheck) anyStatusCheckCover = true;
      }

      if (allCovered && requireStatusCheckCover && !anyStatusCheckCover) {
        for (const nextChildren of deferredStatusChecks) {
          const statusSub = coverConjunction(nextChildren, true);
          if (statusSub) {
            cover.push(...statusSub.cover);
            anyStatusCheckCover = true;
            break;
          }
        }
      }

      if (allCovered) {
        if (anyStatusCheckCover || !requireStatusCheckCover) {
          return { cover, hasStatusCheck: anyStatusCheckCover };
        }
        fallback ??= { cover, hasStatusCheck: false };
      }
    }

    return mustIncludeStatusCheck ? undefined : fallback;
  };

  const result = coverConjunction(rootChildren, requireStatusCheckCover);
  if (!result) return undefined;
  return result.cover;
}

function expandDonorBranches(
  cond: Condition,
  maxBranches: number,
): Condition[][] {
  const andTerms = cond[internal.flattenAnd]();
  if (!andTerms.some((c) => c[internal.flattenOr]().length > 1)) return [];
  let acc: Condition[][] = [[]];
  for (const term of andTerms) {
    const orBranches = term[internal.flattenOr]();
    if (
      orBranches.length <= 1 ||
      hasWrapperOnlySources(term, "||") ||
      orBranches.some((b) => hasWrapperOnlySources(b, "&&"))
    ) {
      for (const prefix of acc) prefix.push(term);
      continue;
    }
    if (acc.length * orBranches.length > maxBranches) {
      for (const prefix of acc) prefix.push(term);
      continue;
    }
    const next: Condition[][] = [];
    let remaining = acc.length * orBranches.length;
    for (const prefix of acc) {
      for (const branch of orBranches) {
        remaining--;
        const subExpanded = expandDonorBranches(
          branch,
          Math.max(1, maxBranches - next.length - remaining),
        );
        if (
          subExpanded.length > 0 &&
          next.length + subExpanded.length + remaining <= maxBranches
        ) {
          for (const sub of subExpanded) next.push([...prefix, ...sub]);
        } else {
          next.push([...prefix, ...branch[internal.flattenAnd]()]);
        }
      }
    }
    acc = next;
  }
  return acc.length > 1 ? acc : [];
}

function isSubsetOf(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  for (const term of a) {
    if (!b.has(term)) return false;
  }
  return true;
}

function disjunctiveImplies(
  cover: Condition,
  donorTerms: ReadonlySet<string>,
  budget: { remaining: number },
): boolean {
  if (donorTerms.has(cover.toExpression())) return true;
  for (const child of cover[internal.flattenAnd]()) {
    if (donorTerms.has(child.toExpression())) continue;
    const orBranches = child[internal.flattenOr]();
    if (orBranches.length <= 1 || budget.remaining <= 0) return false;
    budget.remaining--;
    if (
      !orBranches.some((branch) =>
        disjunctiveImplies(branch, donorTerms, budget)
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts AND-terms common to ALL OR branches (distributive law):
 * (A && B) || (A && C) → A && (B || C)
 */
function extractCommonFactors(
  terms: Condition[],
  factorBudget: { remaining: number } = { remaining: 32 },
  requireReduction = false,
): Condition | undefined {
  if (terms.length < 2) return undefined;

  // get AND-term string sets for each OR term
  const termSets = terms.map((t) => new Set(t[internal.getAndTerms]()));

  // intersect all sets to find common terms
  const common = new Set(termSets[0]);
  for (let i = 1; i < termSets.length; i++) {
    for (const t of common) {
      if (!termSets[i].has(t)) common.delete(t);
    }
  }

  if (common.size === 0) return undefined;

  // collect merged sources for each common AND-term across all branches,
  // preserving the first branch's order
  const commonByExpr = new Map<string, Condition>();
  for (const term of terms) {
    for (const c of term[internal.flattenAnd]()) {
      const expr = c.toExpression();
      if (!common.has(expr)) continue;
      const prev = commonByExpr.get(expr);
      commonByExpr.set(expr, prev ? mergeDuplicateSources(prev, c) : c);
    }
  }
  const commonConditions = [...commonByExpr.values()];

  // build remainders for each OR term while tracking wrapper-only sources
  const remainders: Condition[] = [];
  const branchHasWrapper: boolean[] = [];
  const allWrapperSources = new Set<ExpressionSource>();
  for (const term of terms) {
    const children = term[internal.flattenAnd]();
    const wrapper = wrapperSourcesOf(term, "&&");
    for (const s of wrapper) allWrapperSources.add(s);
    branchHasWrapper.push(wrapper.size > 0);
    const filtered = children.filter((c) => !common.has(c.toExpression()));
    if (filtered.length === 0) {
      if (
        terms.some(containsStatusCheck) &&
        !commonConditions.some(containsStatusCheck)
      ) {
        return undefined;
      }
      // skip collapsing if any branch with extra terms carries wrapper-only
      // sources that cannot be attributed between common and discarded terms
      const commonWrapperSources = new Set<ExpressionSource>();
      for (const t of terms) {
        const tChildren = t[internal.flattenAnd]();
        const tWrapper = wrapperSourcesOf(t, "&&");
        if (tChildren.every((c) => common.has(c.toExpression()))) {
          for (const s of tWrapper) commonWrapperSources.add(s);
        } else if (
          tWrapper.size > 0 ||
          tChildren.some(
            (c) => !common.has(c.toExpression()) && hasAnyWrapperOnlySources(c),
          )
        ) {
          return undefined;
        }
      }
      let result = commonConditions[0];
      for (let i = 1; i < commonConditions.length; i++) {
        result = result.and(commonConditions[i]);
      }
      if (commonWrapperSources.size > 0) {
        result = result[internal.withSources](commonWrapperSources);
      }
      return mergeMatchingSubtreeSources(result, terms);
    }
    let remainder = filtered[0];
    for (let i = 1; i < filtered.length; i++) {
      remainder = remainder.and(filtered[i]);
    }
    if (wrapper.size > 0) {
      if (isAlwaysFalse(remainder) || isAlwaysTrue(remainder)) {
        return undefined;
      }
      const remAndExprs = new Set(
        remainder[internal.flattenAnd]().map((c) => c.toExpression()),
      );
      if (filtered.some((c) => !remAndExprs.has(c.toExpression()))) {
        return undefined;
      }
    }
    remainders.push(remainder);
  }

  // build: common1 && common2 && (remainder1 || remainder2 || ...)
  let result = commonConditions[0];
  for (let i = 1; i < commonConditions.length; i++) {
    result = result.and(commonConditions[i]);
  }

  const tautology = { hit: false };
  const simplifiedBranches = simplifyOrBranches(
    remainders,
    tautology,
    factorBudget,
  );
  if (requireReduction && !tautology.hit) {
    // compare against wrapper-free flattened remainders (before step 8
    // sub-factoring or orConditions wrapper hoisting) so partial factoring
    // commits only when simplifyOrBranches genuinely simplified the remainders
    const flatRemainders: Condition[] = [];
    for (const r of remainders) {
      if (
        r[internal.flattenOr]().length > 1 && !hasWrapperOnlySources(r, "||")
      ) {
        flatRemainders.push(...r[internal.flattenOr]());
      } else {
        flatRemainders.push(r);
      }
    }
    if (
      simplifiedBranches.length === flatRemainders.length &&
      simplifiedBranches.every(
        (b, idx) => b.toExpression() === flatRemainders[idx].toExpression(),
      )
    ) {
      return undefined;
    }
  }

  let orPart: Condition;
  if (simplifiedBranches.length === 0) {
    orPart = orConditions(remainders);
  } else if (simplifiedBranches.length === 1) {
    orPart = simplifiedBranches[0];
  } else {
    orPart = extractCommonFactors(simplifiedBranches, factorBudget) ??
      orConditions(simplifiedBranches);
  }

  if (allWrapperSources.size > 0) {
    const isWrapperSafe = (candidate: Condition): boolean => {
      if (isAlwaysTrue(candidate) || candidate.toExpression() === "always()") {
        return false;
      }
      const candidateExprs = new Set(
        candidate[internal.flattenOr]().map((c) => c.toExpression()),
      );
      for (let i = 0; i < remainders.length; i++) {
        if (!branchHasWrapper[i]) continue;
        for (const remChild of remainders[i][internal.flattenOr]()) {
          if (!candidateExprs.has(remChild.toExpression())) return false;
        }
      }
      return true;
    };
    if (!isWrapperSafe(orPart)) {
      // simplifying remainders absorbed or collapsed a branch with wrapper-only
      // sources; fall back to unsimplified OR before skipping factoring
      tautology.hit = false;
      orPart = orConditions(remainders);
      if (!isWrapperSafe(orPart)) return undefined;
      if (requireReduction) {
        const rawBefore = remainders.reduce(
          (sum, r) => sum + r[internal.flattenOr]().length,
          0,
        );
        if (orPart[internal.flattenOr]().length >= rawBefore) {
          return undefined;
        }
      }
    }
  }

  if (
    (tautology.hit || isAlwaysTrue(orPart)) &&
    remainders.some(hasAnyWrapperOnlySources)
  ) {
    // an unattributed wrapper source on a collapsed remainder may belong to an
    // untyped expression surviving in `common`
    return undefined;
  }

  // avoid synthesizing `always()` when a tautology among remainders collapsed
  // alongside status checks: if `common` already carries a status check, the
  // tautological remainders collapse directly to `common`; otherwise preserve
  // the status-check branches verbatim alongside `common` unless a source-free
  // bare `always()` remainder was present or the status-check remainders
  // themselves form a tautology
  if (tautology.hit && orPart.toExpression() === "always()") {
    if (commonConditions.some(containsStatusCheck)) {
      return mergeMatchingSubtreeSources(result, terms);
    }
    const hasBareAlways = remainders.some((r) => {
      if (r.toExpression() === "always()") {
        return !hasWrapperOnlySources(r, "||") && r.sources.size === 0;
      }
      if (hasWrapperOnlySources(r, "||")) return false;
      return r[internal.flattenOr]().some(
        (b) => b.toExpression() === "always()" && b.sources.size === 0,
      );
    });
    if (!hasBareAlways) {
      const statusSubBranches: Condition[] = [];
      for (const r of remainders) {
        const subBranches =
          r[internal.flattenOr]().length > 1 && !hasWrapperOnlySources(r, "||")
            ? r[internal.flattenOr]()
            : [r];
        for (const sb of subBranches) {
          if (containsStatusCheck(sb)) {
            statusSubBranches.push(sb);
          }
        }
      }
      if (statusSubBranches.length > 0) {
        const statusTautology = { hit: false };
        const statusMerged = simplifyOrConditions(
          statusSubBranches,
          statusTautology,
          factorBudget,
        );
        if (
          !(
            statusTautology.hit && statusMerged?.toExpression() === "always()"
          )
        ) {
          const preserved = simplifyOrConditions(
            [result, ...statusSubBranches.map((sb) => result.and(sb))],
            undefined,
            factorBudget,
          );
          return preserved != null
            ? mergeMatchingSubtreeSources(preserved, terms)
            : undefined;
        }
      }
    }
  }

  result = result.and(orPart);
  if (allWrapperSources.size > 0) {
    if (isAlwaysFalse(result) || isAlwaysTrue(result)) return undefined;
    const resultAndExprs = new Set(
      result[internal.flattenAnd]().map((c) => c.toExpression()),
    );
    for (const expr of common) {
      if (!resultAndExprs.has(expr)) return undefined;
    }
    for (const c of orPart[internal.flattenAnd]()) {
      if (!resultAndExprs.has(c.toExpression())) return undefined;
    }
    result = result[internal.withSources](allWrapperSources);
  }
  return mergeMatchingSubtreeSources(result, terms);
}

// --- topological sort ---

/**
 * Computes step priorities: each step gets the minimum leaf index of any leaf
 * step that transitively depends on it (directly or via condition sources).
 * This makes the topological sort respect the declared `steps` order.
 */
function computePriorities(
  graph: Map<Step<string>, GraphEntry>,
  leafSteps: Step<string>[],
): Map<Step<string>, number> {
  const allSteps = new Set(graph.keys());
  const priority = new Map<Step<string>, number>();
  const assignPriority = (s: Step<string>, p: number) => {
    const current = priority.get(s);
    if (current !== undefined && current <= p) return;
    priority.set(s, p);
    const entry = graph.get(s);
    if (!entry) return;
    for (const dep of entry.deps) {
      if (allSteps.has(dep)) {
        assignPriority(dep, p);
      }
    }
  };
  for (let i = 0; i < leafSteps.length; i++) {
    assignPriority(leafSteps[i], i);
  }
  return priority;
}

function topoSort(
  steps: Set<Step<string>>,
  priority: Map<Step<string>, number>,
  graph: Map<Step<string>, GraphEntry>,
): Step<string>[] {
  // build in-degree map (only counting unique predecessors within our set)
  const inDegree = new Map<Step<string>, number>();
  for (const s of steps) {
    const entry = graph.get(s)!;
    const predecessors = new Set<Step<string>>();
    for (const dep of entry.deps) {
      if (steps.has(dep)) {
        predecessors.add(dep);
      }
    }
    for (const dep of entry.afterDeps) {
      if (steps.has(dep)) {
        predecessors.add(dep);
      }
    }
    inDegree.set(s, predecessors.size);
  }

  // secondary tiebreaker: set iteration order (preserves DFS traversal order)
  const setOrder = new Map<Step<string>, number>();
  let idx = 0;
  for (const s of steps) {
    setOrder.set(s, idx++);
  }

  const cmp = (a: Step<string>, b: Step<string>): number => {
    const pa = priority.get(a) ?? Infinity;
    const pb = priority.get(b) ?? Infinity;
    if (pa !== pb) return pa - pb;
    return (setOrder.get(a) ?? 0) - (setOrder.get(b) ?? 0);
  };

  // kahn's algorithm — process in priority order to respect steps ordering
  const queue: Step<string>[] = [];
  for (const s of steps) {
    if ((inDegree.get(s) ?? 0) === 0) {
      queue.push(s);
    }
  }
  queue.sort(cmp);

  const allSteps = [...steps];
  const result: Step<string>[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    result.push(current);

    // for each step that depends on current, decrement in-degree
    const newlyFreed: Step<string>[] = [];
    for (const s of allSteps) {
      if (s === current) continue;
      const entry = graph.get(s)!;
      const isSuccessor = entry.deps.has(current) ||
        entry.afterDeps.has(current);
      if (isSuccessor) {
        const newDeg = (inDegree.get(s) ?? 0) - 1;
        inDegree.set(s, newDeg);
        if (newDeg === 0) {
          newlyFreed.push(s);
        }
      }
    }
    // insert newly freed steps into queue maintaining priority order
    for (const s of newlyFreed) {
      let insertAt = queue.length;
      for (let i = 0; i < queue.length; i++) {
        if (cmp(s, queue[i]) < 0) {
          insertAt = i;
          break;
        }
      }
      queue.splice(insertAt, 0, s);
    }
  }

  if (result.length !== steps.size) {
    // find and report the cycle path among remaining steps
    const remaining = new Set<Step<string>>();
    const resultSet = new Set(result);
    for (const s of steps) {
      if (!resultSet.has(s)) remaining.add(s);
    }

    const cyclePath = findCyclePath(remaining, graph);
    throw new Error(
      `Cycle detected in step ordering: ${
        cyclePath.map(stepLabel).join(" → ")
      }`,
    );
  }

  return result;
}

/** Names a step in error messages by whatever the user gave it. */
function stepLabel(s: Step<string>): string {
  return s.config.name ?? s.config.uses ?? s.id;
}

/** DFS on the remaining (unsorted) steps to find and return one cycle. */
function findCyclePath(
  remaining: Set<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
): Step<string>[] {
  // build successor map within remaining steps
  const successors = new Map<Step<string>, Step<string>[]>();
  for (const s of remaining) {
    successors.set(s, []);
  }
  for (const s of remaining) {
    const entry = graph.get(s)!;
    // deps: s depends on dep → dep is predecessor of s
    for (const dep of entry.deps) {
      if (remaining.has(dep)) {
        successors.get(dep)!.push(s);
      }
    }
    // afterDeps: s comesAfter dep → dep is predecessor of s
    for (const dep of entry.afterDeps) {
      if (remaining.has(dep)) {
        successors.get(dep)!.push(s);
      }
    }
  }

  // dfs to find cycle
  const visited = new Set<Step<string>>();
  const onStack = new Set<Step<string>>();
  const parent = new Map<Step<string>, Step<string>>();

  for (const start of remaining) {
    if (visited.has(start)) continue;
    const stack = [start];
    while (stack.length > 0) {
      const node = stack[stack.length - 1];
      if (!visited.has(node)) {
        visited.add(node);
        onStack.add(node);
      }
      let pushed = false;
      for (const succ of successors.get(node) ?? []) {
        if (!visited.has(succ)) {
          parent.set(succ, node);
          stack.push(succ);
          pushed = true;
          break;
        }
        if (onStack.has(succ)) {
          // found cycle — trace it back
          const cycle: Step<string>[] = [succ];
          let cur = node;
          while (cur !== succ) {
            cycle.push(cur);
            cur = parent.get(cur)!;
          }
          cycle.push(succ);
          cycle.reverse();
          return cycle;
        }
      }
      if (!pushed) {
        onStack.delete(node);
        stack.pop();
      }
    }
  }

  // fallback — shouldn't happen since we know there's a cycle
  return [...remaining];
}

// --- source collection helpers ---

function collectJobSources(value: unknown, out: Set<Job>): void {
  if (value instanceof Job) {
    out.add(value);
  } else if (value instanceof ExpressionValue) {
    for (const s of value[internal.allSources]) {
      if (s instanceof Job) out.add(s);
    }
  } else if (value instanceof Condition) {
    for (const source of value.sources) {
      if (source instanceof Job) {
        out.add(source);
      }
    }
  } else if (value instanceof Matrix) {
    // a Matrix keeps its definition private, so the expressions that may
    // reference other jobs are only reachable through matrixDefOf
    collectJobSources(matrixDefOf(value), out);
  } else if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) {
      collectJobSources(v, out);
    }
  }
}

function collectJobSourcesFromGraph(
  graph: Map<Step<string>, GraphEntry>,
  out: Set<Job>,
  stepOwners?: Map<Step<string>, Job[]>,
): void {
  for (const [step, entry] of graph) {
    const effective = effectiveConditionOf(step, entry);
    if (effective != null && isAlwaysFalse(effective)) continue;
    if (effective != null && !isAlwaysTrue(effective)) {
      collectJobSources(effective, out);
    }
    if (step.config.with) collectJobSources(step.config.with, out);
    if (step.config.env) collectJobSources(step.config.env, out);
    if (stepOwners) {
      for (const dep of crossJobDepsOf(step)) {
        const owners = stepOwners.get(dep);
        if (owners) {
          for (const j of owners) out.add(j);
        }
      }
    }
  }
}

function serializeRunsOn(runsOn: RunsOn): unknown {
  if (runsOn instanceof ExpressionValue) {
    return runsOn.toString();
  }
  if (Array.isArray(runsOn)) {
    return [...runsOn];
  }
  if (typeof runsOn === "object") {
    const obj = runsOn as {
      group?: string;
      labels?: string | readonly string[];
    };
    const result: Record<string, unknown> = {};
    if (obj.group != null) result.group = obj.group;
    if (obj.labels != null) result.labels = obj.labels;
    return result;
  }
  return runsOn;
}

function serializeService(svc: ServiceContainer): Record<string, unknown> {
  const result: Record<string, unknown> = { image: svc.image };
  if (svc.credentials != null) {
    result.credentials = {
      username: svc.credentials.username,
      password: svc.credentials.password instanceof ExpressionValue
        ? svc.credentials.password.toString()
        : svc.credentials.password,
    };
  }
  if (svc.env != null) {
    result.env = serializeConfigValues(svc.env);
  }
  if (svc.ports != null) {
    result.ports = svc.ports;
  }
  if (svc.volumes != null) {
    result.volumes = svc.volumes;
  }
  if (svc.options != null) {
    result.options = svc.options;
  }
  return result;
}

function serializeEnvironment(
  env:
    | { name: string | ExpressionValue; url?: string }
    | string
    | ExpressionValue,
): unknown {
  if (typeof env === "string") return env;
  if (env instanceof ExpressionValue) return env.toString();
  const result: Record<string, unknown> = {
    name: env.name instanceof ExpressionValue ? env.name.toString() : env.name,
  };
  if (env.url != null) result.url = env.url;
  return result;
}

/**
 * Serializes a `strategy.matrix`. A plain object matrix is run through `Matrix`
 * as well so that any `ExpressionValue`/`Condition` it contains becomes a
 * `${{ }}` string instead of being handed to the YAML serializer as-is.
 */
function serializeMatrix(matrix: unknown): unknown {
  if (matrix instanceof Matrix) return matrix[internal.toYaml]();
  return new Matrix(matrix as Record<string, unknown>, [])[internal.toYaml]();
}

/**
 * Serializes a `defaults` block, or returns undefined when it carries no
 * settings at all.
 */
export function serializeDefaults(
  defaults: JobDefaults,
): Record<string, unknown> | undefined {
  if (defaults.run == null) return undefined;
  const run: Record<string, unknown> = {};
  if (defaults.run.shell != null) {
    run.shell = defaults.run.shell;
  }
  if (defaults.run.workingDirectory != null) {
    run["working-directory"] = defaults.run.workingDirectory;
  }
  // an empty `defaults` block is meaningless — omit it rather than emit `{}`
  if (Object.keys(run).length === 0) return undefined;
  return { run };
}

// --- job ids ---

/** Converts a human readable name into a kebab-cased job id. */
export function toKebabCase(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolves a job definition's id, deriving it from a string `name` when no
 * explicit `id` was given.
 */
export function resolveJobId(def: JobDef): string {
  if (def.id != null) return def.id;
  if (def.name != null && typeof def.name === "string") {
    const derived = toKebabCase(def.name);
    if (!isValidJobId(derived)) {
      throw new Error(
        `Job name ${JSON.stringify(def.name)} derives the invalid job id ${
          JSON.stringify(derived)
        }. ${JOB_ID_REQUIREMENT} Provide an explicit \`id\` instead.`,
      );
    }
    return derived;
  }
  throw new Error(
    "Job definition must have either an `id` or a string `name` to derive an ID from",
  );
}

const JOB_ID_REQUIREMENT =
  "A job id must start with a letter or `_` and contain only letters, " +
  "numbers, `-`, and `_`.";

// mirrors GitHub's documented job_id rule
const VALID_JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function isValidJobId(id: string): boolean {
  return VALID_JOB_ID.test(id);
}

function assertValidJobId(id: string): void {
  if (!isValidJobId(id)) {
    throw new Error(
      `Invalid job id ${JSON.stringify(id)}. ${JOB_ID_REQUIREMENT}`,
    );
  }
}
