import * as internal from "./internal.ts";
import { stringify } from "@std/yaml/stringify";
import {
  Job,
  job as jobFn,
  type JobDef,
  type JobDefaults,
  resolveJobId,
  serializeDefaults,
} from "./job.ts";
import { type Permissions, serializePermissions } from "./permissions.ts";
import { type ConfigValue, serializeConfigValues, type Step } from "./step.ts";
import { type WriteOrLintOptions, writeOrLintYaml } from "./write.ts";
import { ActionInputs } from "./action.ts";
import {
  defineWorkflowCallInputs,
  defineWorkflowDispatchInputs,
  type WithInputExprs,
  type WorkflowCallInput,
  WorkflowCallInputs,
  type WorkflowDispatchInput,
  WorkflowDispatchInputs,
} from "./inputs.ts";
import fs from "node:fs";

/** An output declared by a `workflow_call` trigger. */
export interface WorkflowCallOutput {
  description?: string;
  value: string;
}

/** A secret declared by a `workflow_call` trigger. */
export interface WorkflowCallSecret {
  description?: string;
  required?: boolean;
}

/** The `workflow_dispatch` trigger, which lets a workflow be run manually. */
export interface WorkflowDispatchTrigger {
  /**
   * The inputs, either from `workflow.defineDispatchInputs` or as a plain
   * object of input definitions.
   */
  inputs?:
    | WorkflowDispatchInputs<string>
    | Record<string, WorkflowDispatchInput>;
}

/** The `workflow_call` trigger, which makes a workflow reusable. */
export interface WorkflowCallTrigger {
  /**
   * The inputs, either from `workflow.defineCallInputs` or as a plain object
   * of input definitions.
   */
  inputs?: WorkflowCallInputs<string> | Record<string, WorkflowCallInput>;
  outputs?: Record<string, WorkflowCallOutput>;
  secrets?: Record<string, WorkflowCallSecret>;
}

/**
 * The events a workflow runs on. Unknown events are passed through as-is, with
 * camelCased keys converted to their kebab-cased YAML form.
 */
export interface WorkflowTriggers {
  push?: {
    branches?: string[];
    branchesIgnore?: string[];
    tags?: string[];
    tagsIgnore?: string[];
    paths?: string[];
    pathsIgnore?: string[];
  };
  pull_request?: {
    branches?: string[];
    branchesIgnore?: string[];
    types?: string[];
    paths?: string[];
    pathsIgnore?: string[];
  };
  workflow_dispatch?: WorkflowDispatchTrigger;
  workflow_call?: WorkflowCallTrigger;
  schedule?: { cron: string }[];
  [key: string]: unknown;
}

/** A workflow definition. */
export interface WorkflowConfig {
  name: string;
  runName?: string;
  on: WorkflowTriggers | string[];
  permissions?: Permissions;
  concurrency?: { group: string; cancelInProgress?: boolean | string };
  env?: Record<string, ConfigValue>;
  defaults?: JobDefaults;
  jobs?: (JobDef | Job)[];
}

/**
 * A resolved workflow. Prefer the `workflow()` free function over constructing
 * this directly.
 */
export class Workflow {
  readonly #config: WorkflowConfig;
  readonly #jobs: Map<string, Job> = new Map<string, Job>();

  constructor(config: WorkflowConfig) {
    this.#config = config;
    if (config.jobs != null) {
      const seenLower = new Map<string, string>();
      for (const jobOrDef of config.jobs) {
        let id: string;
        let resolved: Job;
        if (jobOrDef instanceof Job) {
          id = jobOrDef.id;
          resolved = jobOrDef;
        } else {
          id = resolveJobId(jobOrDef);
          resolved = jobFn(id, jobOrDef);
        }
        const lower = id.toLowerCase();
        const existingId = seenLower.get(lower);
        if (existingId != null) {
          throw new Error(
            existingId === id
              ? `Duplicate job id: "${id}"`
              : `Duplicate job id: "${id}" conflicts with "${existingId}" (job ids are case-insensitive in GitHub Actions)`,
          );
        }
        seenLower.set(lower, id);
        this.#jobs.set(id, resolved);
      }
    }
  }

  /** Serializes the workflow to GitHub Actions YAML. */
  toYamlString(options?: { header?: string }): string {
    const obj: Record<string, unknown> = {};

    obj.name = this.#config.name;

    if (this.#config.runName != null) {
      obj["run-name"] = this.#config.runName;
    }

    obj.on = Array.isArray(this.#config.on)
      ? this.#config.on
      : serializeTriggers(this.#config.on);

    if (this.#config.permissions != null) {
      obj.permissions = serializePermissions(this.#config.permissions);
    }

    if (this.#config.concurrency != null) {
      const c: Record<string, unknown> = {
        group: this.#config.concurrency.group,
      };
      if (this.#config.concurrency.cancelInProgress != null) {
        c["cancel-in-progress"] = this.#config.concurrency.cancelInProgress;
      }
      obj.concurrency = c;
    }

    if (this.#config.env != null) {
      obj.env = serializeConfigValues(this.#config.env);
    }

    if (this.#config.defaults != null) {
      const defaults = serializeDefaults(this.#config.defaults);
      if (defaults != null) obj.defaults = defaults;
    }

    // pre-resolve all jobs and build step→job mapping for cross-job deps
    const stepOwners = new Map<Step<string>, Job[]>();
    for (const job of this.#jobs.values()) {
      for (const s of job[internal.resolveSteps]()) {
        let owners = stepOwners.get(s);
        if (!owners) {
          owners = [];
          stepOwners.set(s, owners);
        }
        owners.push(job);
      }
    }

    // jobs
    const jobs: Record<string, unknown> = Object.create(null);
    for (const [id, job] of this.#jobs) {
      this.#assertNeedsAreInWorkflow(id, job, stepOwners);
      jobs[id] = job[internal.toYaml](stepOwners);
    }
    obj.jobs = jobs;

    const yaml = stringify(obj, {
      useAnchors: false,
      lineWidth: 10_000,
      compatMode: false,
    });

    const header = options?.header;
    return header ? `${header}\n\n${yaml}` : yaml;
  }

  /** Writes the workflow's YAML to a file. */
  writeToFile(path: string | URL, options?: { header?: string }): void {
    fs.writeFileSync(path, this.toYamlString(options));
  }

  /**
   * Writes the workflow's YAML to `options.filePath`, or with `--lint` verifies
   * the file there is up to date. See {@link writeOrLintYaml}.
   */
  writeOrLint(options: WriteOrLintOptions): void {
    writeOrLintYaml(this.toYamlString(options), options);
  }

  /**
   * Rejects a job whose `needs` (explicit or inferred) names a job id that is
   * not in this workflow. GitHub rejects such a workflow outright, so it is
   * better to fail here with a message naming both jobs.
   *
   * Only the id is compared, not the instance: job factories that rebuild an
   * equivalent `Job` per workflow are a normal way to share definitions, and
   * the emitted `needs` entry is correct as long as some job claims the id.
   */
  #assertNeedsAreInWorkflow(
    id: string,
    job: Job,
    stepOwners: Map<Step<string>, Job[]>,
  ): void {
    for (const dep of job[internal.inferNeeds](stepOwners)) {
      if (!this.#jobs.has(dep.id)) {
        throw new Error(
          `Job "${id}" depends on job "${dep.id}", which is not part of this workflow.`,
        );
      }
    }
  }
}

/** Creates a workflow, with helpers for defining its parts. */
export interface WorkflowFunction {
  /** Creates a workflow from the given configuration. */
  (config: WorkflowConfig): Workflow;
  /**
   * Defines the inputs of a `workflow_dispatch` trigger, returning them with
   * a typed property per input holding that input's `inputs.<name>`
   * expression.
   */
  defineDispatchInputs<const T extends Record<string, WorkflowDispatchInput>>(
    defs: T,
  ): WithInputExprs<WorkflowDispatchInputs<keyof T & string>, keyof T & string>;
  /**
   * Defines the inputs of a `workflow_call` trigger, returning them with a
   * typed property per input holding that input's `inputs.<name>` expression.
   */
  defineCallInputs<const T extends Record<string, WorkflowCallInput>>(
    defs: T,
  ): WithInputExprs<WorkflowCallInputs<keyof T & string>, keyof T & string>;
}

/** Creates a workflow from the given configuration. */
export const workflow: WorkflowFunction = Object.assign(
  (config: WorkflowConfig): Workflow => new Workflow(config),
  {
    defineDispatchInputs: defineWorkflowDispatchInputs,
    defineCallInputs: defineWorkflowCallInputs,
  },
);

// --- trigger serialization ---

function serializeTriggers(
  triggers: WorkflowTriggers,
): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const [event, value] of Object.entries(triggers)) {
    if (value == null) continue;
    if (typeof value === "object" && !Array.isArray(value)) {
      result[event] = serializeTriggerObject(
        event,
        value as Record<string, unknown>,
      );
    } else {
      result[event] = omitUndefined(value);
    }
  }
  return result;
}

/**
 * Filter pairs GitHub rejects when both are present on the same event. Only one
 * of each pair may be used.
 */
const EXCLUSIVE_TRIGGER_FILTERS: readonly (readonly [string, string])[] = [
  ["branches", "branchesIgnore"],
  ["tags", "tagsIgnore"],
  ["paths", "pathsIgnore"],
];

function serializeTriggerObject(
  event: string,
  obj: Record<string, unknown>,
): Record<string, unknown> {
  for (const [filter, ignoreFilter] of EXCLUSIVE_TRIGGER_FILTERS) {
    const kebabIgnore = camelToKebab(ignoreFilter);
    const usedIgnore =
      Object.hasOwn(obj, ignoreFilter) && obj[ignoreFilter] != null
        ? ignoreFilter
        : Object.hasOwn(obj, kebabIgnore) && obj[kebabIgnore] != null
        ? kebabIgnore
        : undefined;
    if (
      Object.hasOwn(obj, filter) && obj[filter] != null && usedIgnore != null
    ) {
      throw new Error(
        `The "${event}" trigger cannot use both \`${filter}\` and ` +
          `\`${usedIgnore}\` — GitHub allows only one of them.`,
      );
    }
  }

  const result: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(obj)) {
    if (value == null) continue;
    const kebabKey = camelToKebab(key);
    if (kebabKey in result) {
      throw new Error(
        `The "${event}" trigger specifies duplicate key \`${kebabKey}\` (via \`${key}\`).`,
      );
    }
    result[kebabKey] = key === "inputs"
      ? serializeTriggerInputs(event, value)
      : omitUndefined(value);
  }
  return result;
}

/** The function that defines the inputs of each trigger that has them. */
const INPUTS_HELPERS: Record<string, string> = {
  workflow_dispatch: "workflow.defineDispatchInputs()",
  workflow_call: "workflow.defineCallInputs()",
};

/**
 * Serializes the inputs of a trigger, failing for inputs that were defined for
 * a different trigger or for a composite action.
 */
function serializeTriggerInputs(event: string, inputs: unknown): unknown {
  if (inputs instanceof WorkflowDispatchInputs) {
    if (event === "workflow_dispatch") return inputs[internal.toYaml]();
    throw wrongInputsError(event, "workflow_dispatch");
  } else if (inputs instanceof WorkflowCallInputs) {
    if (event === "workflow_call") return inputs[internal.toYaml]();
    throw wrongInputsError(event, "workflow_call");
  } else if (inputs instanceof ActionInputs) {
    throw wrongInputsError(event, "composite action");
  }
  return omitUndefined(inputs);
}

function omitUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefined);
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) result[k] = omitUndefined(v);
    }
    return result;
  }
  return value;
}

function wrongInputsError(event: string, definedFor: string): Error {
  const helper = Object.hasOwn(INPUTS_HELPERS, event)
    ? INPUTS_HELPERS[event]
    : undefined;
  return new Error(
    `on.${event}.inputs received ${definedFor} inputs. ` +
      (helper == null
        ? "Pass a plain input definition object."
        : `Use ${helper} or pass a plain input definition object.`),
  );
}

/** Converts a camelCased config key to its kebab-cased YAML form. */
function camelToKebab(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}
