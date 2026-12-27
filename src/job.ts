import * as internal from "./internal.ts";
import {
  Condition,
  conditions,
  containsStatusCheck,
  type ExpressionSource,
  ExpressionValue,
  hasWrapperOnlySources,
  isAlwaysFalse,
  isAlwaysTrue,
  mergeDuplicateSources,
  mergeMatchingAndChildSources,
  propertyAccess,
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

interface GraphEntry {
  deps: Set<Step<string>>;
  /**
   * Relative StepRef conditions carried on each `dependsOn` target edge:
   * `null` means at least one unconditional edge to that dep exists;
   * an array records each conditional edge's relative condition.
   */
  depEdgeConditions: Map<Step<string>, ConditionLike[] | null>;
  afterDeps: Set<Step<string>>;
  /** individual context conditions from each encounter (OR'd together later) */
  contexts: ConditionLike[];
  hasUnconditionalContext?: boolean;
}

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
  if (existing === null) return;
  if (relativeCond == null) {
    entry.depEdgeConditions.set(dep, null);
    return;
  }
  if (existing) {
    existing.push(relativeCond);
  } else {
    entry.depEdgeConditions.set(dep, [relativeCond]);
  }
}

/**
 * Records a context condition for a graph entry. Contexts from multiple
 * encounters are collected and combined later (via combineContexts) to
 * properly factor out shared terms. An undefined context means
 * unconditional and dominates any condition.
 */
function applyContextCondition(
  entry: GraphEntry,
  context?: ConditionLike,
): void {
  if (entry.hasUnconditionalContext) return;
  if (context == null) {
    entry.contexts = [];
    entry.hasUnconditionalContext = true;
    return;
  }
  entry.contexts.push(context);
}

/**
 * Combines the collected context conditions for a graph entry into a single
 * condition. Factors out common AND-terms so that shared conditions (like
 * `!(matrix.skip)`) appear once rather than being duplicated in each OR branch.
 */
function combineContexts(entry: GraphEntry): Condition | undefined {
  if (entry.hasUnconditionalContext || entry.contexts.length === 0) {
    return undefined;
  }
  if (entry.contexts.length === 1) {
    return toCondition(entry.contexts[0]);
  }
  const conditions = entry.contexts.map((c) => toCondition(c));
  return simplifyOrConditions(conditions);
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

function collectWrapperOnlyNonStepSources(
  parent: Condition,
  op: "&&" | "||",
): Set<ExpressionSource> | "step" {
  const nonStepSources = new Set<ExpressionSource>();
  for (const source of wrapperSourcesOf(parent, op)) {
    if (source instanceof Step) return "step";
    nonStepSources.add(source);
  }
  return nonStepSources;
}

function hasStepSource(condition: Condition): boolean {
  for (const source of condition.sources) {
    if (source instanceof Step) return true;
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
  for (const child of normalized.children) {
    const condition = propagatableRunCondition(
      child,
      forcedDropped,
      contextCondition,
    );
    if (condition == null) return undefined;
    childConditions.push(toCondition(condition));
  }
  return simplifyOrConditions(childConditions);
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
      for (const dep of item.dependencies) {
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
        );
        for (const { step: s } of contributed) {
          const entry = graph.get(s)!;
          for (const { step: ds, relativeCond } of depSteps) {
            recordDepEdge(entry, ds, relativeCond);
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
    applyContextCondition(entry, effectiveCtx);
    // include step's config.if in the dep context. both the context and the
    // config.if are filtered so output-referencing conditions don't propagate
    // to dependencies (which would create a circular condition dependency).
    const depContext = combineAndConditions(
      propagatableCondition(effectiveCtx),
      propagatableConfigIf(step),
    );
    for (const dep of item.dependencies) {
      flattenDep(
        dep,
        entry,
        graph,
        deferredAfterDeps,
        membership,
        droppedSteps,
        depContext,
        forcedDropped,
      );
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
  applyContextCondition(entry, effectiveCtx);
  return [{ step: item, relativeCond: relativeCondition }];
}

/** Flattens a dependency target into the graph and records its dep edge(s). */
function flattenDep(
  dep: StepLike,
  ownerEntry: GraphEntry,
  graph: Map<Step<string>, GraphEntry>,
  deferredAfterDeps: DeferredAfterDep[],
  membership: Membership,
  droppedSteps: Set<Step<string>>,
  contextCondition?: ConditionLike,
  forcedDropped?: ReadonlySet<Step<string>>,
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
  );
  for (const { step, relativeCond } of contributions) {
    recordDepEdge(ownerEntry, step, relativeCond);
  }
}

interface StepEdge {
  from: Step<string>;
  to: Step<string>;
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
): void {
  const baseSnapshot = cloneGraph(graph);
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

  const maxPasses = Math.max(64, baseSnapshot.size * 16);
  let passes = 0;
  let fallbackCycleGraph: Map<Step<string>, GraphEntry> | undefined;

  while (stack.length > 0 && passes < maxPasses) {
    const currentPins = stack.pop()!;
    if (passes > 0) {
      restoreGraph(graph, baseSnapshot);
    }
    passes++;

    const {
      resurrected,
      unpinned,
      stalledSteps,
      droppedEdges,
      taintedSteps,
      baseCandidateAdj,
    } = runConditionSourceDeps(graph, initialDepsMap, currentPins);

    const stillLive = resurrected.filter(({ from, to }) => {
      const entry = graph.get(from);
      return entry != null && liveCondSources(from, entry).has(to);
    });
    if (stillLive.length === 0 && stalledSteps.length === 0) return;

    if (stillLive.length === 0) {
      fallbackCycleGraph ??= cloneGraph(graph);
      continue;
    }

    const excludedForHardCheck = new Map<Step<string>, Set<Step<string>>>();
    for (const [from, tos] of droppedEdges) {
      excludedForHardCheck.set(from, new Set(tos));
    }
    for (const edge of stillLive) {
      addPin(excludedForHardCheck, edge);
    }

    const nonCycleResurrected: StepEdge[] = [];
    const droppedCycleResurrected: StepEdge[] = [];
    const hardCycleResurrected: StepEdge[] = [];
    for (const edge of stillLive) {
      if (!canReachViaLiveDeps(edge.to, edge.from, graph, initialDepsMap)) {
        nonCycleResurrected.push(edge);
      } else if (
        !canReachViaLiveDeps(
          edge.to,
          edge.from,
          graph,
          initialDepsMap,
          excludedForHardCheck,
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
      flushLiveCondSourceDeps(graph);
      fallbackCycleGraph ??= cloneGraph(graph);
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
        flushLiveCondSourceDeps(graph);
        fallbackCycleGraph ??= cloneGraph(graph);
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
          canReachViaLiveDeps(other.to, edge.from, graph, initialDepsMap) &&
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
        flushLiveCondSourceDeps(graph);
        fallbackCycleGraph ??= cloneGraph(graph);
      }
    }
  }

  if (fallbackCycleGraph) {
    restoreGraph(graph, fallbackCycleGraph);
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
): {
  resurrected: StepEdge[];
  unpinned: StepEdge[];
  stalledSteps: Step<string>[];
  droppedEdges: Map<Step<string>, Set<Step<string>>>;
  taintedSteps: Set<Step<string>>;
  baseCandidateAdj: Map<Step<string>, Set<Step<string>>>;
} {
  const activePins = clonePinMap(pinnedEdges);
  const unpinned: StepEdge[] = [];
  const droppedEdges = new Map<Step<string>, Set<Step<string>>>();
  const candidateSteps = new Set<Step<string>>(graph.keys());
  const discoverQueue = [...graph.keys()];
  const candCondTargets = new Map<Step<string>, Set<Step<string>>>();
  const upstreamCount = new Map<Step<string>, number>();
  const resurrected: StepEdge[] = [];
  const firedCondEdges: StepEdge[] = [];
  const widenedAdj = new Map<Step<string>, Set<Step<string>>>();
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

  for (const s of candidateSteps) {
    upstreamCount.set(s, 0);
  }

  const ensureCandidate = (s: Step<string>) => {
    if (!candidateSteps.has(s)) {
      candidateSteps.add(s);
      upstreamCount.set(s, 0);
      discoverQueue.push(s);
    }
  };

  // collect Step sources from incoming depEdgeConditions so candidate
  // discovery finds any Step source that was absorbed during flattening
  // (e.g. dep target `step.if(x || check.ok)(a)` under `x`) but can become
  // live when widened later
  const incomingEdgeSources = new Map<Step<string>, Set<Step<string>>>();
  for (const entry of graph.values()) {
    for (const [dep, edgeConds] of entry.depEdgeConditions) {
      if (edgeConds == null) continue;
      for (const edgeCond of edgeConds) {
        const cond = toCondition(edgeCond);
        if (isAlwaysFalse(cond) || isAlwaysTrue(cond)) continue;
        for (const s of cond.sources) {
          if (!(s instanceof Step)) continue;
          let set = incomingEdgeSources.get(dep);
          if (!set) {
            set = new Set<Step<string>>();
            incomingEdgeSources.set(dep, set);
          }
          set.add(s as Step<string>);
        }
      }
    }
  }

  const baseCandidateAdj = new Map<Step<string>, Set<Step<string>>>();
  for (let i = 0; i < discoverQueue.length; i++) {
    const step = discoverQueue[i];
    const entry = graph.get(step);
    const condTargets = potentialCondSources(
      step,
      entry,
      incomingEdgeSources.get(step),
    );
    candCondTargets.set(step, condTargets);

    const allTargets = new Set<Step<string>>(condTargets);
    if (entry) {
      for (const dep of entry.deps) allTargets.add(dep);
    }
    if (allTargets.size > 0) baseCandidateAdj.set(step, allTargets);
    for (const target of allTargets) {
      ensureCandidate(target);
      upstreamCount.set(target, upstreamCount.get(target)! + 1);
    }
  }

  const ready: Step<string>[] = [];
  for (const s of candidateSteps) {
    if (upstreamCount.get(s) === 0) ready.push(s);
  }

  const processed = new Set<Step<string>>();
  const propagatedToNode = new Map<Step<string>, Condition[]>();

  const decrementUpstream = (target: Step<string>) => {
    const next = upstreamCount.get(target)! - 1;
    upstreamCount.set(target, next);
    if (next === 0 && !processed.has(target)) {
      ready.push(target);
    }
  };

  const applyToTarget = (target: Step<string>, cond: Condition) => {
    if (isDeadCondition(cond)) return;
    const targetEntry = ensureEntry(graph, target);
    if (targetEntry.hasUnconditionalContext) return;

    const branches = splitPropagatedOrBranches(cond);
    let extra = propagatedToNode.get(target);
    if (!extra) {
      extra = [];
      propagatedToNode.set(target, extra);
    }
    for (const branch of branches) {
      applyContextCondition(targetEntry, branch);
      extra.push(branch);
    }
  };

  const drainReady = () => {
    let head = 0;
    while (head < ready.length) {
      const step = ready[head++];
      if (processed.has(step)) continue;
      processed.add(step);

      const entry = graph.get(step);
      const initialDeps = entry ? [...entry.deps] : [];
      const liveSrcSet = new Set<Step<string>>();

      if (entry) {
        const effective = effectiveConditionOf(step, entry);
        if (
          effective != null &&
          !isAlwaysFalse(effective) &&
          !isAlwaysTrue(effective)
        ) {
          for (const source of effective.sources) {
            if (source instanceof Step) liveSrcSet.add(source as Step<string>);
          }
          if (liveSrcSet.size > 0) {
            const depContext = toCondition(propagatableCondition(effective)!);
            let adj = processedAdj.get(step);
            if (!adj) {
              adj = new Set<Step<string>>();
              processedAdj.set(step, adj);
            }
            for (const srcStep of liveSrcSet) {
              ensureEntry(graph, srcStep);
              entry.deps.add(srcStep);
              const isProcessed = processed.has(srcStep);
              if (isProcessed) {
                resurrected.push({ from: step, to: srcStep });
              }
              // skip widening an already-processed step that can already reach
              // this step via causal widening edges so cycle self-widening
              // cannot erase the return edge
              if (
                isProcessed &&
                reachableInAdjacency(srcStep, processedAdj).has(step)
              ) {
                continue;
              }
              if (!isProcessed) {
                // only unprocessed targets can propagate widening onward
                adj.add(srcStep);
                if (!initialDepsMap.get(step)?.has(srcStep)) {
                  firedCondEdges.push({ from: step, to: srcStep });
                }
                recordWidened(step, srcStep);
              }
              applyToTarget(srcStep, depContext);
            }
          }
        }

        // forward newly propagated contexts down existing dependsOn deps,
        // preserving any relative StepRef conditions attached to each target
        const extra = propagatedToNode.get(step);
        if (extra && extra.length > 0 && !isDeadCondition(step.config.if)) {
          const mergedExtra = simplifyOrConditions(extra)!;
          const branches = splitPropagatedOrBranches(mergedExtra);
          const cfgIf = propagatableConfigIf(step);
          for (const dep of initialDeps) {
            const edgeConds = entry.depEdgeConditions.get(dep);
            if (liveSrcSet.has(dep) && edgeConds == null) continue;
            for (const branch of branches) {
              const baseCtx = combineAndConditions(
                propagatableCondition(branch),
                cfgIf,
              );
              if (edgeConds == null) {
                if (baseCtx != null) {
                  const cond = toCondition(baseCtx);
                  if (!isDeadCondition(cond)) {
                    applyToTarget(dep, cond);
                    recordWidened(step, dep);
                  }
                }
              } else {
                for (const edgeCond of edgeConds) {
                  const childCtx = combineAndConditions(baseCtx, edgeCond);
                  if (childCtx != null) {
                    const cond = toCondition(childCtx);
                    if (!isDeadCondition(cond)) {
                      applyToTarget(dep, cond);
                      recordWidened(step, dep);
                    }
                  }
                }
              }
            }
          }
        }
      }

      const released = new Set<Step<string>>(initialDeps);
      const condTargets = candCondTargets.get(step);
      if (condTargets) {
        for (const t of condTargets) released.add(t);
      }
      for (const target of released) {
        decrementUpstream(target);
      }
    }
    ready.length = 0;
  };

  // if unprocessed steps remain, first prune any unreachable dead candidate
  // cycles (not in graph and unreachable from any unprocessed graph step), then
  // drop inactive candidate edges only from source SCCs of the unprocessed
  // subgraph so upstream cycles finish widening downstream steps first
  while (true) {
    drainReady();

    const liveUnprocessed = collectReachableUnprocessed(
      candidateSteps,
      graph,
      candCondTargets,
      processed,
    );
    let prunedDead = false;
    for (const step of candidateSteps) {
      if (processed.has(step) || liveUnprocessed.has(step)) continue;
      processed.add(step);
      const condTargets = candCondTargets.get(step);
      if (condTargets) {
        for (const dep of condTargets) {
          decrementUpstream(dep);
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
      if (!prevCondTargets || prevCondTargets.size === 0) continue;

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
        info.sim = simulateSccContexts(info.rev, graph, propagatedToNode);
      }
      const evalEntry = entry
        ? (info.sim.dependsOnEntries.get(step) ?? entry)
        : info.sim.unenteredEntries.get(step);
      if (!evalEntry) continue;
      const live = liveCondSources(step, evalEntry);

      const pinned = activePins.get(step);
      for (const dep of [...prevCondTargets]) {
        if (!live.has(dep) && info.rev.has(dep) && !pinned?.has(dep)) {
          prevCondTargets.delete(dep);
          addPin(droppedEdges, { from: step, to: dep });
          if (!entry?.deps.has(dep)) {
            decrementUpstream(dep);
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
        if (!prevCondTargets || prevCondTargets.size === 0) continue;
        const info = sccInfoByNode.get(step);
        if (!info?.isSourceScc) continue;

        const entry = graph.get(step);
        const evalEntry = entry
          ? (info.sim?.dependsOnEntries.get(step) ?? entry)
          : info.sim?.unenteredEntries.get(step);
        const live = evalEntry ? liveCondSources(step, evalEntry) : undefined;

        const fullEntries = simulateFullScc(
          liveUnprocessed,
          graph,
          propagatedToNode,
          step,
        );
        const fullEntry = fullEntries.get(step);
        const fullLive = fullEntry
          ? liveCondSources(step, fullEntry)
          : undefined;

        for (const dep of [...prevCondTargets]) {
          if (!pinned.has(dep) || !info.rev.has(dep)) continue;
          if (live?.has(dep) || fullLive?.has(dep)) continue;
          pinned.delete(dep);
          if (pinned.size === 0) activePins.delete(step);
          unpinned.push({ from: step, to: dep });
          prevCondTargets.delete(dep);
          addPin(droppedEdges, { from: step, to: dep });
          if (!entry?.deps.has(dep)) {
            decrementUpstream(dep);
          }
          droppedAny = true;
        }
      }
    }
    if (!droppedAny) break;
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
  for (let i = 0; i < cycleQueue.length; i++) {
    const step = cycleQueue[i];
    const entry = graph.get(step)!;
    const evalEntry = cycleForwarded?.get(step) ?? entry;
    const targets = new Set<Step<string>>(liveCondSources(step, evalEntry));
    const pinned = activePins.get(step);
    if (pinned) {
      for (const dep of pinned) targets.add(dep);
    }
    for (const srcStep of targets) {
      ensureEntry(graph, srcStep);
      entry.deps.add(srcStep);
      if (!processed.has(srcStep) && !cycleQueued.has(srcStep)) {
        cycleQueued.add(srcStep);
        cycleQueue.push(srcStep);
      }
    }
  }

  // steps widened along a condition-source edge that later became dead in this
  // pass carry stale widening, so any resurrection from them may be phantom
  const taintedSteps = new Set<Step<string>>();
  const taintQueue: Step<string>[] = [];
  for (const { from, to } of firedCondEdges) {
    const entry = graph.get(from);
    if (!entry || !liveCondSources(from, entry).has(to)) {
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
    taintedSteps,
    baseCandidateAdj,
  };
}

function potentialCondSources(
  step: Step<string>,
  entry?: GraphEntry,
  incomingEdgeSources?: ReadonlySet<Step<string>>,
): Set<Step<string>> {
  const result = new Set<Step<string>>();
  if (entry && !entry.hasUnconditionalContext) {
    // scan raw contexts rather than combineContexts(entry) because later OR
    // widening can resurrect a Step source that was initially absorbed
    for (const rawCtx of entry.contexts) {
      const ctx = toCondition(rawCtx);
      if (isAlwaysFalse(ctx) || isAlwaysTrue(ctx)) continue;
      for (const s of ctx.sources) {
        if (s instanceof Step) result.add(s as Step<string>);
      }
    }
    if (incomingEdgeSources) {
      for (const s of incomingEdgeSources) result.add(s);
    }
  }
  if (step.config.if != null) {
    const cfg = toCondition(step.config.if);
    if (!isAlwaysFalse(cfg) && !isAlwaysTrue(cfg)) {
      for (const s of cfg.sources) {
        if (s instanceof Step) result.add(s as Step<string>);
      }
    }
  }
  return result;
}

function liveCondSources(
  step: Step<string>,
  entry: GraphEntry,
): Set<Step<string>> {
  const result = new Set<Step<string>>();
  const effective = effectiveConditionOf(step, entry);
  if (
    effective == null || isAlwaysFalse(effective) || isAlwaysTrue(effective)
  ) {
    return result;
  }
  for (const s of effective.sources) {
    if (s instanceof Step) result.add(s as Step<string>);
  }
  return result;
}

function splitPropagatedOrBranches(cond: Condition): Condition[] {
  const branches = cond[internal.flattenOr]();
  if (branches.length > 1 && !hasWrapperOnlySources(cond, "||")) {
    return branches;
  }
  return [cond];
}

function collectReachableUnprocessed(
  candidateSteps: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  candCondTargets: Map<Step<string>, Set<Step<string>>>,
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
  }
  return reachable;
}

function buildUnprocessedAdjacency(
  nodes: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  candCondTargets: Map<Step<string>, Set<Step<string>>>,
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
   * Simulated entries for un-entered (`!graph.has(s)`) SCC members after full
   * SCC context propagation.
   */
  unenteredEntries: Map<Step<string>, GraphEntry>;
}

/**
 * Simulates context propagation across a source SCC without mutating `graph`.
 *
 * Phase 1 forwards only external pending `propagatedToNode` contexts
 * transitively down in-SCC `dependsOn` edges (`dependsOnEntries`), allowing
 * in-graph SCC members to detect back-edges absorbed by an already-processed
 * upstream consumer without self-widening in-graph condition-source cycles.
 *
 * Phase 2 (when un-entered steps exist in the SCC) propagates live
 * condition-source edges and resulting `dependsOn` forwarding across all SCC
 * members to compute `unenteredEntries`.
 */
function simulateSccContexts(
  scc: ReadonlySet<Step<string>>,
  graph: Map<Step<string>, GraphEntry>,
  propagatedToNode: ReadonlyMap<Step<string>, Condition[]>,
): SimulatedSccContexts {
  let hasUnentered = false;
  let hasPendingProp = false;
  for (const step of scc) {
    if (!graph.has(step)) {
      hasUnentered = true;
    } else if ((propagatedToNode.get(step)?.length ?? 0) > 0) {
      hasPendingProp = true;
    }
  }
  if (!hasUnentered && !hasPendingProp) {
    return { dependsOnEntries: new Map(), unenteredEntries: new Map() };
  }

  const sim = createDependsOnSim(scc, graph, propagatedToNode);
  sim.drainDependsOn();

  if (!hasUnentered) {
    return {
      dependsOnEntries: sim.simEntries,
      unenteredEntries: new Map(),
    };
  }

  // snapshot Phase 1 entries before Phase 2 simulates in-SCC condition-source edges
  const dependsOnEntries = new Map<Step<string>, GraphEntry>();
  for (const [step, entry] of sim.simEntries) {
    dependsOnEntries.set(step, {
      deps: entry.deps,
      depEdgeConditions: entry.depEdgeConditions,
      afterDeps: entry.afterDeps,
      contexts: [...entry.contexts],
      hasUnconditionalContext: entry.hasUnconditionalContext,
    });
  }

  // propagate live condition-source edges (and resulting dependsOn forwarding)
  // across SCC members up to the maximum simple-path depth
  runFullSccRounds(scc, sim);

  const unenteredEntries = new Map<Step<string>, GraphEntry>();
  for (const [step, entry] of sim.simEntries) {
    if (!graph.has(step)) unenteredEntries.set(step, entry);
  }
  return { dependsOnEntries, unenteredEntries };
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
): Map<Step<string>, GraphEntry> {
  const sim = createDependsOnSim(scope, graph, propagatedToNode, excludedStep);
  sim.drainDependsOn();
  runFullSccRounds(scope, sim, excludedStep);
  return sim.simEntries;
}

function runFullSccRounds(
  scope: ReadonlySet<Step<string>>,
  sim: {
    simEntries: Map<Step<string>, GraphEntry>;
    applyBranch: (target: Step<string>, cond: Condition) => boolean;
    drainDependsOn: () => boolean;
  },
  excludedStep?: Step<string>,
): void {
  for (let round = 0; round < scope.size; round++) {
    const toApply: { target: Step<string>; cond: Condition }[] = [];
    for (const [step, entry] of sim.simEntries) {
      if (step === excludedStep) continue;
      const effective = effectiveConditionOf(step, entry);
      if (
        effective == null || isAlwaysFalse(effective) || isAlwaysTrue(effective)
      ) {
        continue;
      }
      let depContext: Condition | undefined;
      for (const source of effective.sources) {
        if (!(source instanceof Step)) continue;
        const srcStep = source as Step<string>;
        if (!scope.has(srcStep)) continue;
        depContext ??= toCondition(propagatableCondition(effective)!);
        toApply.push({ target: srcStep, cond: depContext });
      }
    }

    let changed = false;
    for (const { target, cond } of toApply) {
      if (sim.applyBranch(target, cond)) {
        changed = true;
      }
    }

    if (sim.drainDependsOn()) changed = true;
    if (!changed) break;
  }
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
  excludedStep?: Step<string>,
): {
  simEntries: Map<Step<string>, GraphEntry>;
  applyBranch: (target: Step<string>, cond: Condition) => boolean;
  drainDependsOn: () => boolean;
} {
  const simEntries = new Map<Step<string>, GraphEntry>();
  const allPropagated = new Map<Step<string>, Condition[]>();
  const dirty = new Set<Step<string>>();
  const seenBranches = new Map<Step<string>, Map<string, Set<Step<string>>>>();

  for (const step of scope) {
    const entry = graph.get(step);
    if (!entry) continue;
    simEntries.set(step, {
      deps: new Set(entry.deps),
      depEdgeConditions: entry.depEdgeConditions,
      afterDeps: new Set(),
      contexts: [...entry.contexts],
      hasUnconditionalContext: entry.hasUnconditionalContext,
    });
    const extra = propagatedToNode.get(step);
    if (extra && extra.length > 0) {
      allPropagated.set(step, [...extra]);
      if (step !== excludedStep) dirty.add(step);
    }
  }

  const applyBranch = (target: Step<string>, cond: Condition): boolean => {
    if (!scope.has(target) || isDeadCondition(cond)) return false;
    let entry = simEntries.get(target);
    if (!entry) {
      entry = {
        deps: new Set(),
        depEdgeConditions: new Map(),
        afterDeps: new Set(),
        contexts: [],
      };
      simEntries.set(target, entry);
    }
    if (entry.hasUnconditionalContext) return false;

    let seen = seenBranches.get(target);
    if (!seen) {
      seen = new Map();
      seenBranches.set(target, seen);
    }
    let added = false;
    let targetExtra = allPropagated.get(target);
    for (const branch of splitPropagatedOrBranches(cond)) {
      const expr = branch.toExpression();
      let seenStepSources = seen.get(expr);
      let isNew = false;
      if (!seenStepSources) {
        seenStepSources = new Set<Step<string>>();
        seen.set(expr, seenStepSources);
        isNew = true;
      }
      for (const s of branch.sources) {
        if (s instanceof Step && !seenStepSources.has(s as Step<string>)) {
          seenStepSources.add(s as Step<string>);
          isNew = true;
        }
      }
      if (!isNew) continue;
      applyContextCondition(entry, branch);
      if (!targetExtra) {
        targetExtra = [];
        allPropagated.set(target, targetExtra);
      }
      targetExtra.push(branch);
      added = true;
    }
    if (added && target !== excludedStep) dirty.add(target);
    return added;
  };

  const forwardStep = (step: Step<string>): boolean => {
    const entry = simEntries.get(step);
    const extra = allPropagated.get(step);
    if (
      !entry || !extra || extra.length === 0 || entry.deps.size === 0 ||
      isDeadCondition(step.config.if)
    ) {
      return false;
    }
    const mergedExtra = simplifyOrConditions(extra)!;
    const branches = splitPropagatedOrBranches(mergedExtra);
    const cfgIf = propagatableConfigIf(step);
    let stepChanged = false;
    for (const dep of entry.deps) {
      if (!scope.has(dep)) continue;
      const edgeConds = entry.depEdgeConditions.get(dep);
      for (const branch of branches) {
        const baseCtx = combineAndConditions(
          propagatableCondition(branch),
          cfgIf,
        );
        if (edgeConds == null) {
          if (baseCtx != null && applyBranch(dep, toCondition(baseCtx))) {
            stepChanged = true;
          }
        } else {
          for (const edgeCond of edgeConds) {
            const childCtx = combineAndConditions(baseCtx, edgeCond);
            if (childCtx != null && applyBranch(dep, toCondition(childCtx))) {
              stepChanged = true;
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

  return { simEntries, applyBranch, drainDependsOn };
}

function cloneGraph(
  graph: Map<Step<string>, GraphEntry>,
): Map<Step<string>, GraphEntry> {
  const copy = new Map<Step<string>, GraphEntry>();
  for (const [step, entry] of graph) {
    const depEdgeConditions = new Map<Step<string>, ConditionLike[] | null>();
    for (const [dep, conds] of entry.depEdgeConditions) {
      depEdgeConditions.set(dep, conds === null ? null : [...conds]);
    }
    copy.set(step, {
      deps: new Set(entry.deps),
      depEdgeConditions,
      afterDeps: new Set(entry.afterDeps),
      contexts: [...entry.contexts],
      hasUnconditionalContext: entry.hasUnconditionalContext,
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

function canReachViaLiveDeps(
  start: Step<string>,
  target: Step<string>,
  graph: Map<Step<string>, GraphEntry>,
  initialDepsMap: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
  excludedCondEdges?: ReadonlyMap<Step<string>, ReadonlySet<Step<string>>>,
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
    const entry = graph.get(cur);
    if (entry) {
      const excluded = excludedCondEdges?.get(cur);
      for (const dep of liveCondSources(cur, entry)) {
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
): void {
  const queue = [...graph.keys()];
  const queued = new Set<Step<string>>(queue);
  for (let i = 0; i < queue.length; i++) {
    const step = queue[i];
    const entry = graph.get(step)!;
    for (const srcStep of liveCondSources(step, entry)) {
      ensureEntry(graph, srcStep);
      entry.deps.add(srcStep);
      if (!queued.has(srcStep)) {
        queued.add(srcStep);
        queue.push(srcStep);
      }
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

      addConditionSourceDeps(graph);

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
    if (source instanceof Step && !emittedSteps.has(source)) {
      throw new Error(
        `${owner} output "${name}" references step "${
          stepLabel(source)
        }", which is not one of the ${ownerNoun}'s steps.`,
      );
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
  const ctx = combineContexts(entry);
  const configIf = step.config.if != null
    ? toCondition(step.config.if)
    : undefined;
  if (ctx != null && configIf != null) {
    return deduplicateAndTerms(ctx.and(configIf));
  }
  return ctx ?? configIf;
}

function isDeadCondition(condition?: ConditionLike): boolean {
  return condition != null && isAlwaysFalse(toCondition(condition));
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
 * 5. Absorption: A || (A && B) → A
 * 6. Common factor extraction: (A && B) || (A && C) → A && (B || C)
 *
 * Note: OR-flattening is done inline during complement elimination (not upfront)
 * so that absorption can still match compound conditions against their parents.
 */
function simplifyOrConditions(
  input: Condition[],
): Condition | undefined {
  if (input.length === 0) return undefined;
  if (input.length === 1) return input[0];

  // 1. dedup by expression string and drop always-false branches when any
  // non-false branch exists
  let terms = deduplicateConditions([...input]);
  const liveTerms = terms.filter((t) => !isAlwaysFalse(t));
  if (liveTerms.length > 0) terms = liveTerms;
  if (terms.length <= 1) return terms[0];
  if (terms.some(isAlwaysTrue)) {
    return terms.some(containsStatusCheck)
      ? conditions.status.always()
      : conditions.isTrue();
  }

  // 2. dedup AND-terms within each condition
  terms = terms.map(deduplicateAndTerms);

  // 3. complement elimination (iterative, with inline OR-flattening)
  terms = complementEliminate(terms);
  if (terms.length <= 1) return terms[0];

  // 4. dedup again after complement merges
  terms = deduplicateConditions(terms);
  if (terms.length <= 1) return terms[0];

  // 5. absorption: if A's AND-terms ⊆ B's AND-terms, B is redundant
  terms = applyAbsorption(terms);
  if (terms.length <= 1) return terms[0];

  // 6. common factor extraction: (A && B) || (A && C) → A && (B || C)
  const factored = extractCommonFactors(terms);
  if (factored != null) return factored;

  // OR the remaining conditions
  let result = terms[0];
  for (let i = 1; i < terms.length; i++) {
    result = result.or(terms[i]);
  }
  return result;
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
function complementEliminate(terms: Condition[]): Condition[] {
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < terms.length; i++) {
      for (let j = i + 1; j < terms.length; j++) {
        const merged = tryComplementMerge(terms[i], terms[j]);
        if (merged === "tautology") {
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

  // wrapper-only sources cannot be attributed between the cancelled complement
  // and the surviving common terms, so skip merging to avoid losing or leaking them
  if (
    hasWrapperOnlySources(a, "&&") || hasWrapperOnlySources(b, "&&")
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

  const absorbed = new Set<number>();
  for (let i = 0; i < termSets.length; i++) {
    if (absorbed.has(i)) continue;
    for (let j = 0; j < termSets.length; j++) {
      if (i === j || absorbed.has(j)) continue;
      if (
        termSets[i].terms.size < termSets[j].terms.size &&
        isSubsetOf(termSets[i].terms, termSets[j].terms) &&
        !hasWrapperOnlySources(termSets[j].condition, "&&")
      ) {
        absorbed.add(j);
      }
    }
  }

  // carry sources of matching AND-children from strict-subset-absorbed branches
  // onto their non-absorbed covering branches before OR-cover checks
  // wrapper-only sources on those branches
  for (let j = 0; j < termSets.length; j++) {
    if (!absorbed.has(j)) continue;
    for (let i = 0; i < termSets.length; i++) {
      if (absorbed.has(i)) continue;
      if (
        termSets[i].terms.size < termSets[j].terms.size &&
        isSubsetOf(termSets[i].terms, termSets[j].terms)
      ) {
        termSets[i].condition = mergeMatchingAndChildSources(
          termSets[i].condition,
          termSets[j].condition,
        );
      }
    }
  }

  // OR-cover absorption: drop any branch whose disjunctive AND-child is
  // completely covered by other non-absorbed branches (e.g.
  // `outer && (A || B)` when `A` and `B` are both present)
  for (let j = 0; j < termSets.length; j++) {
    if (absorbed.has(j)) continue;
    const cover = findOrCover(j, termSets, absorbed);
    if (!cover) continue;
    absorbed.add(j);
    for (const { branch, coverIndices } of cover) {
      for (const i of coverIndices) {
        termSets[i].condition = mergeMatchingAndChildSources(
          mergeMatchingAndChildSources(
            termSets[i].condition,
            termSets[j].condition,
          ),
          branch,
        );
      }
    }
  }

  const survivingHasStatusCheck = termSets.some(
    ({ condition }, i) => !absorbed.has(i) && containsStatusCheck(condition),
  );
  const kept = termSets.map(
    ({ condition }, i) =>
      !absorbed.has(i) ||
      (!survivingHasStatusCheck && containsStatusCheck(condition)),
  );

  return termSets
    .filter((_, i) => kept[i])
    .map(({ condition }) => condition);
}

function findOrCover(
  j: number,
  termSets: readonly { condition: Condition; terms: Set<string> }[],
  absorbed: ReadonlySet<number>,
): { branch: Condition; coverIndices: number[] }[] | undefined {
  const jCond = termSets[j].condition;
  const jChildren = jCond[internal.flattenAnd]();
  if (hasWrapperOnlySources(jCond, "&&")) return undefined;

  for (const disjunct of jChildren) {
    const disjunctBranches = disjunct[internal.flattenOr]();
    if (disjunctBranches.length <= 1) continue;
    if (hasWrapperOnlySources(disjunct, "||")) continue;
    if (disjunctBranches.some((o) => hasWrapperOnlySources(o, "&&"))) {
      continue;
    }

    const disjunctExpr = disjunct.toExpression();
    const cover: { branch: Condition; coverIndices: number[] }[] = [];
    let allCovered = true;
    for (const branch of disjunctBranches) {
      const expanded = new Set<string>();
      for (const t of termSets[j].terms) {
        if (t !== disjunctExpr) expanded.add(t);
      }
      for (const t of branch[internal.getAndTerms]()) {
        expanded.add(t);
      }
      const coverIndices: number[] = [];
      for (let i = 0; i < termSets.length; i++) {
        if (i === j || absorbed.has(i)) continue;
        if (isSubsetOf(termSets[i].terms, expanded)) {
          coverIndices.push(i);
        }
      }
      if (coverIndices.length === 0) {
        allCovered = false;
        break;
      }
      cover.push({ branch, coverIndices });
    }
    if (allCovered) return cover;
  }
  return undefined;
}

function isSubsetOf(a: Set<string>, b: Set<string>): boolean {
  for (const term of a) {
    if (!b.has(term)) return false;
  }
  return true;
}

/**
 * Extracts AND-terms common to ALL OR branches (distributive law):
 * (A && B) || (A && C) → A && (B || C)
 */
function extractCommonFactors(terms: Condition[]): Condition | undefined {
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
        } else if (tWrapper.size > 0) {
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
      return result;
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

  let orPart = remainders[0];
  for (let i = 1; i < remainders.length; i++) {
    orPart = orPart.or(remainders[i]);
  }

  if (allWrapperSources.size > 0) {
    // if .or() absorbed or simplified away any remainder from a branch with
    // wrapper-only sources, skip factoring to avoid dropping or leaking sources
    if (isAlwaysTrue(orPart) || orPart.toExpression() === "always()") {
      return undefined;
    }
    const orPartExprs = new Set(
      orPart[internal.flattenOr]().map((c) => c.toExpression()),
    );
    for (let i = 0; i < remainders.length; i++) {
      if (!branchHasWrapper[i]) continue;
      for (const remChild of remainders[i][internal.flattenOr]()) {
        if (!orPartExprs.has(remChild.toExpression())) return undefined;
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
  return result;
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
