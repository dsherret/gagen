import { assertEquals, assertThrows } from "@std/assert";
import { parse } from "@std/yaml/parse";
import {
  artifact,
  concat,
  conditions,
  expr,
  fromJSON,
  job,
  literal,
  step,
  workflow,
} from "./mod.ts";
import { resolveJobId } from "./job.ts";
import { resetStepCounter } from "./step.ts";

// reset step counter between tests for deterministic ids
function setup() {
  resetStepCounter();
}

/** Creates a job exposing a single `value` output produced by a step in it. */
function producerJob(id: string) {
  const producer = step({
    id: `${id}-step`,
    run: "echo v",
    outputs: ["value"],
  });
  return {
    producer,
    job: job(id, {
      runsOn: "ubuntu-latest",
      steps: [producer],
      outputs: { value: producer.outputs.value },
    }),
  };
}

// --- job id validation ---

Deno.test("job() rejects an id with invalid GitHub characters", () => {
  setup();
  assertThrows(
    () =>
      job("my job!", { runsOn: "ubuntu-latest", steps: [step({ run: "x" })] }),
    Error,
    'Invalid job id "my job!"',
  );
});

Deno.test("job() rejects an id starting with a digit", () => {
  setup();
  assertThrows(
    () =>
      job("3build", { runsOn: "ubuntu-latest", steps: [step({ run: "x" })] }),
    Error,
    'Invalid job id "3build"',
  );
});

Deno.test("job() accepts letters, digits, underscores and hyphens", () => {
  setup();
  assertEquals(
    job("_build-2_x", { runsOn: "ubuntu-latest", steps: [step({ run: "x" })] })
      .id,
    "_build-2_x",
  );
});

Deno.test("resolveJobId rejects a name deriving a digit-leading id", () => {
  setup();
  assertThrows(
    () =>
      resolveJobId({ name: "3 Amigos", runsOn: "ubuntu-latest", steps: [] }),
    Error,
    'Job name "3 Amigos" derives the invalid job id "3-amigos"',
  );
});

Deno.test("resolveJobId rejects a name with nothing to derive an id from", () => {
  setup();
  assertThrows(
    () => resolveJobId({ name: "!!!", runsOn: "ubuntu-latest", steps: [] }),
    Error,
    'derives the invalid job id ""',
  );
});

Deno.test("names that kebab-case to the same id are rejected as duplicates", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {},
        jobs: [
          {
            name: "C++ Build",
            runsOn: "ubuntu-latest",
            steps: [step({ run: "a" })],
          },
          {
            name: "C# Build",
            runsOn: "ubuntu-latest",
            steps: [step({ run: "b" })],
          },
        ],
      }),
    Error,
    'Duplicate job id: "c-build"',
  );
});

Deno.test("job ids that differ only in casing are rejected as duplicates", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: ["push"],
        jobs: [
          { id: "Build", runsOn: "ubuntu-latest", steps: [step({ run: "a" })] },
          {
            name: "Build",
            runsOn: "ubuntu-latest",
            steps: [step({ run: "b" })],
          },
        ],
      }),
    Error,
    'Duplicate job id: "build" conflicts with "Build"',
  );

  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: ["push"],
        jobs: [
          job("Build", {
            runsOn: "ubuntu-latest",
            steps: [step({ run: "a" })],
          }),
          job("build", {
            runsOn: "ubuntu-latest",
            steps: [step({ run: "b" })],
          }),
        ],
      }),
    Error,
    'Duplicate job id: "build" conflicts with "Build"',
  );
});

// --- needs inference ---

Deno.test("needs inferred from a plain object matrix referencing a job output", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("test", {
        runsOn: "ubuntu-latest",
        strategy: { matrix: { version: fromJSON(setupJob.outputs.value) } },
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  setup:
    runs-on: ubuntu-latest
    outputs:
      value: '\${{ steps.setup-step.outputs.value }}'
    steps:
      - id: setup-step
        run: echo v
  test:
    needs:
      - setup
    runs-on: ubuntu-latest
    strategy:
      matrix:
        version: '\${{ fromJSON(needs.setup.outputs.value) }}'
    steps:
      - run: echo
`,
  );
});

Deno.test("needs inferred from a job.defineMatrix() referencing a job output", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const matrix = job.defineMatrix({
    version: fromJSON(setupJob.outputs.value),
  });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("test", {
        runsOn: matrix.version,
        strategy: { matrix },
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { test: { needs: string[]; strategy: { matrix: unknown } } };
  };
  assertEquals(parsed.jobs.test.needs, ["setup"]);
  assertEquals(parsed.jobs.test.strategy.matrix, {
    version: "${{ fromJSON(needs.setup.outputs.value) }}",
  });
});

Deno.test("needs inferred from a service container's env", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("test", {
        runsOn: "ubuntu-latest",
        services: {
          db: { image: "postgres", env: { TAG: setupJob.outputs.value } },
        },
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { test: { needs: string[] } };
  };
  assertEquals(parsed.jobs.test.needs, ["setup"]);
});

Deno.test("needs inferred from container credentials", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("test", {
        runsOn: "ubuntu-latest",
        container: {
          image: "node",
          credentials: { username: "u", password: setupJob.outputs.value },
        },
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { test: { needs: string[] } };
  };
  assertEquals(parsed.jobs.test.needs, ["setup"]);
});

Deno.test("needs inferred from a job output forwarding another job's output", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("forward", {
        runsOn: "ubuntu-latest",
        steps: [step({ run: "echo" })],
        outputs: { value: setupJob.outputs.value },
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { forward: { needs: string[]; outputs: Record<string, string> } };
  };
  assertEquals(parsed.jobs.forward.needs, ["setup"]);
  assertEquals(parsed.jobs.forward.outputs, {
    value: "${{ needs.setup.outputs.value }}",
  });
});

Deno.test("needs inferred from an expression in the job name", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("test", {
        runsOn: "ubuntu-latest",
        name: concat("Test ", setupJob.outputs.value),
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { test: { name: string; needs: string[] } };
  };
  assertEquals(parsed.jobs.test.name, "Test ${{ needs.setup.outputs.value }}");
  assertEquals(parsed.jobs.test.needs, ["setup"]);
});

Deno.test("needs inferred from a reusable workflow job's `with` values", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("call", {
        uses: "./.github/workflows/reusable.yml",
        with: { version: setupJob.outputs.value },
        secrets: "inherit",
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  setup:
    runs-on: ubuntu-latest
    outputs:
      value: '\${{ steps.setup-step.outputs.value }}'
    steps:
      - id: setup-step
        run: echo v
  call:
    needs:
      - setup
    uses: ./.github/workflows/reusable.yml
    with:
      version: '\${{ needs.setup.outputs.value }}'
    secrets: inherit
`,
  );
});

Deno.test("needs are deduplicated with explicit entries first", () => {
  setup();
  const { job: a } = producerJob("a");
  const { job: b } = producerJob("b");
  const { job: c } = producerJob("c");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      a,
      b,
      c,
      job("last", {
        runsOn: "ubuntu-latest",
        needs: [c, b, c],
        env: { A: a.outputs.value, B: b.outputs.value },
        steps: [step({ run: "echo", env: { C: c.outputs.value } })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { last: { needs: string[] } };
  };
  assertEquals(parsed.jobs.last.needs, ["c", "b", "a"]);
});

Deno.test("depending on a job outside the workflow throws", () => {
  setup();
  const outside = job("outside", {
    runsOn: "ubuntu-latest",
    steps: [step({ run: "a" })],
  });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("build", {
        runsOn: "ubuntu-latest",
        needs: [outside],
        steps: [step({ run: "b" })],
      }),
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    'Job "build" depends on job "outside", which is not part of this workflow.',
  );
});

Deno.test("a job rebuilt by a factory satisfies a need by id, not identity", () => {
  setup();
  // job factories are a normal way to share a definition across workflow files,
  // so the workflow's `setup` and the one referenced here are distinct instances
  const inWorkflow = producerJob("setup").job;
  const referenced = producerJob("setup").job;
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      inWorkflow,
      job("build", {
        runsOn: "ubuntu-latest",
        env: { V: referenced.outputs.value },
        steps: [step({ run: "b" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { build: { needs: string[]; env: Record<string, string> } };
  };
  assertEquals(parsed.jobs.build.needs, ["setup"]);
  assertEquals(parsed.jobs.build.env, {
    V: "${{ needs.setup.outputs.value }}",
  });
});

Deno.test("inferNeeds deduplicates factory-rebuilt jobs by id and excludes self by id", () => {
  setup();
  const inWorkflow = producerJob("setup").job;
  const referenced = producerJob("setup").job;
  const selfCopy = producerJob("build").job;
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      inWorkflow,
      job("build", {
        runsOn: "ubuntu-latest",
        needs: [inWorkflow, selfCopy],
        env: { V: referenced.outputs.value },
        steps: [step({ run: "b" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { build: { needs: string[] } };
  };
  assertEquals(parsed.jobs.build.needs, ["setup"]);
});

// --- job outputs ---

Deno.test("a job output referencing a step from another job throws", () => {
  setup();
  const { producer, job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("other", {
        runsOn: "ubuntu-latest",
        steps: [step({ run: "echo" })],
        outputs: { value: producer.outputs.value },
      }),
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    'Job "other" output "value" references step "setup-step", which is not one of the job\'s steps.',
  );
});

Deno.test("a job output referencing an always-false step throws", () => {
  setup();
  const dropped = step({
    id: "dropped",
    run: "echo",
    if: literal(false),
    outputs: ["value"],
  });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("a", {
        runsOn: "ubuntu-latest",
        steps: [dropped, step({ run: "other" })],
        outputs: { value: dropped.outputs.value },
      }),
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    'Job "a" output "value" references step "dropped", which is not one of the job\'s steps.',
  );
});

Deno.test("always-false steps do not infer cross-job needs or register as artifact owners", () => {
  setup();
  const { job: external } = producerJob("external");

  // dropped step referencing a job outside this workflow does not throw or emit needs
  const wf1 = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("build", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(conditions.isFalse())({
            name: "Use external",
            run: "echo $V",
            env: { V: external.outputs.value },
          }),
          step({ name: "Test", run: "echo test" }),
        ],
      }),
    ],
  });
  assertEquals(
    wf1.toYamlString(),
    `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo test
`,
  );

  // dropped upload does not register as an artifact owner, and dropped download does not infer needs
  const dist = artifact("dist");
  const wf2 = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("build_disabled", {
        runsOn: "ubuntu-latest",
        steps: [
          step({ name: "Build", run: "make" }),
          step.if(conditions.isFalse())(dist.upload({ path: "out" })),
        ],
      }),
      job("build_real", {
        runsOn: "ubuntu-latest",
        steps: [dist.upload({ path: "out" })],
      }),
      job("download_real", {
        runsOn: "ubuntu-latest",
        steps: [dist.download()],
      }),
      job("download_disabled", {
        runsOn: "ubuntu-latest",
        steps: [
          step({ name: "Other", run: "echo ok" }),
          step.if(conditions.isFalse())(dist.download()),
        ],
      }),
    ],
  });
  const parsed = parse(wf2.toYamlString()) as {
    jobs: Record<string, { needs?: string[] }>;
  };
  assertEquals(parsed.jobs.download_real.needs, ["build_real"]);
  assertEquals(parsed.jobs.download_disabled.needs, undefined);

  // visible step with an extra always-false context referencing an external job
  const shared = step({ name: "Shared", run: "echo shared" });
  const wf3 = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("build", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(conditions.isBranch("main"))(shared),
          step.if(
            conditions.isFalse().and(external.outputs.value.equals("1")),
          )(shared),
        ],
      }),
    ],
  });
  assertEquals(
    wf3.toYamlString(),
    `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main'
        run: echo shared
`,
  );

  // absorbed, complement-cancelled, and always-true/false job output conditions do not infer needs
  const wf4 = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("absorbed", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(conditions.isBranch("main"))(shared),
          step.if(
            conditions.isBranch("main").and(external.outputs.value.equals("1")),
          )(shared),
        ],
      }),
      job("tautology", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(external.outputs.value.equals("1"))(shared),
          step.if(external.outputs.value.notEquals("1"))(shared),
        ],
      }),
      job("always_true_job_if", {
        runsOn: "ubuntu-latest",
        if: external.outputs.value.equals("1").or(true),
        steps: [shared],
      }),
      job("always_false_job_if", {
        runsOn: "ubuntu-latest",
        if: external.outputs.value.equals("1").and(false),
        steps: [shared],
      }),
      job("step_always_true", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(external.outputs.value.equals("1").or(true))(shared),
        ],
      }),
      job("step_status_or_true", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(
            conditions.status.failure()
              .and(external.outputs.value.equals("1"))
              .or(true),
          )(shared),
        ],
      }),
      job("job_status_or_true", {
        runsOn: "ubuntu-latest",
        if: conditions.status.failure()
          .and(external.outputs.value.equals("1"))
          .or(true),
        steps: [shared],
      }),
      job("fail_fast_always_true", {
        runsOn: "ubuntu-latest",
        strategy: {
          matrix: { os: ["linux"] },
          failFast: external.outputs.value.equals("1").or(true),
        },
        steps: [shared],
      }),
    ],
  });
  const parsed4 = parse(wf4.toYamlString()) as {
    jobs: Record<string, { needs?: string[]; if?: string }>;
  };
  assertEquals(parsed4.jobs.absorbed.needs, undefined);
  assertEquals(parsed4.jobs.tautology.needs, undefined);
  assertEquals(parsed4.jobs.always_true_job_if.needs, undefined);
  assertEquals(parsed4.jobs.always_true_job_if.if, undefined);
  assertEquals(parsed4.jobs.always_false_job_if.needs, undefined);
  assertEquals(parsed4.jobs.always_false_job_if.if, "false");
  assertEquals(parsed4.jobs.step_always_true.needs, undefined);
  assertEquals(parsed4.jobs.step_status_or_true.needs, undefined);
  assertEquals(parsed4.jobs.job_status_or_true.needs, undefined);
  assertEquals(parsed4.jobs.job_status_or_true.if, "always()");
  assertEquals(parsed4.jobs.fail_fast_always_true.needs, undefined);
});

Deno.test("a job output referencing a step shared between jobs is allowed", () => {
  setup();
  const shared = step({ id: "shared", run: "echo v", outputs: ["value"] });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("a", {
        runsOn: "ubuntu-latest",
        steps: [shared],
        outputs: { value: shared.outputs.value },
      }),
      job("b", {
        runsOn: "ubuntu-latest",
        steps: [shared],
        outputs: { value: shared.outputs.value },
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    outputs:
      value: '\${{ steps.shared.outputs.value }}'
    steps:
      - id: shared
        run: echo v
  b:
    runs-on: ubuntu-latest
    outputs:
      value: '\${{ steps.shared.outputs.value }}'
    steps:
      - id: shared
        run: echo v
`,
  );
});

// --- dependency gating ---

Deno.test("a group dep is gated by the OR of its members' StepRef conditions", () => {
  setup();
  const isTest = expr("matrix.job").equals("test");
  const isBench = expr("matrix.job").equals("bench");
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v4" });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("j", {
        runsOn: "ubuntu-latest",
        steps: [
          step.dependsOn(checkout).parallel(
            step.if(isTest)({ name: "Test", run: "test" }),
            step.if(isBench)({ name: "Bench", run: "bench" }),
          ),
        ],
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
        if: matrix.job == 'test' || matrix.job == 'bench'
      - parallel:
          - name: Test
            if: matrix.job == 'test'
            run: test
          - name: Bench
            if: matrix.job == 'bench'
            run: bench
`,
  );
});

Deno.test("a group dep stays ungated when a member is unconditional", () => {
  setup();
  const isTest = expr("matrix.job").equals("test");
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v4" });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("j", {
        runsOn: "ubuntu-latest",
        steps: [
          step.dependsOn(checkout).parallel(
            step.if(isTest)({ name: "Test", run: "test" }),
            { name: "Always", run: "always" },
          ),
        ],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { j: { steps: Record<string, unknown>[] } };
  };
  assertEquals(parsed.jobs.j.steps[0].name, "Checkout");
  assertEquals(parsed.jobs.j.steps[0].if, undefined);
});

// --- strategy ---

Deno.test("a plain object matrix serializes its expressions to \${{ }}", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("test", {
        runsOn: "ubuntu-latest",
        strategy: {
          matrix: {
            os: ["ubuntu-latest", "macos-latest"],
            include: [{ os: "ubuntu-latest", tag: conditions.isTag() }],
          },
        },
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os:
          - ubuntu-latest
          - macos-latest
        include:
          - os: ubuntu-latest
            tag: '\${{ startsWith(github.ref, ''refs/tags/'') }}'
    steps:
      - run: echo
`,
  );
});

Deno.test("an empty strategy is omitted rather than emitted as {}", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "a",
        runsOn: "ubuntu-latest",
        strategy: {},
        steps: [step({ run: "x" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: x
`,
  );
});

Deno.test("fail-fast false and max-parallel serialize without a matrix", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "a",
        runsOn: "ubuntu-latest",
        strategy: { failFast: false, maxParallel: 3 },
        steps: [step({ run: "x" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      max-parallel: 3
    steps:
      - run: x
`,
  );
});

Deno.test("fail-fast accepts a condition", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "a",
        runsOn: "ubuntu-latest",
        strategy: {
          matrix: job.defineMatrix({ os: ["ubuntu-latest"] }),
          failFast: conditions.isBranch("main"),
        },
        steps: [step({ run: "x" })],
      },
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { a: { strategy: { "fail-fast": string } } };
  };
  assertEquals(
    parsed.jobs.a.strategy["fail-fast"],
    "${{ github.ref == 'refs/heads/main' }}",
  );
});

// --- defaults ---

Deno.test("an empty defaults block is omitted at job and workflow level", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    defaults: {},
    jobs: [
      {
        id: "a",
        runsOn: "ubuntu-latest",
        defaults: { run: {} },
        steps: [step({ run: "x" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: x
`,
  );
});

Deno.test("defaults with only a working directory serializes it alone", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    defaults: { run: { workingDirectory: "./sub" } },
    jobs: [{ id: "a", runsOn: "ubuntu-latest", steps: [step({ run: "x" })] }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
defaults:
  run:
    working-directory: ./sub
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: x
`,
  );
});

// --- triggers ---

Deno.test("push with both branches and branchesIgnore throws", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: { push: { branches: ["main"], branchesIgnore: ["dev"] } },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "push" trigger cannot use both `branches` and `branchesIgnore`',
  );
});

Deno.test("push with both tags and tagsIgnore throws", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: { push: { tags: ["v*"], tagsIgnore: ["v0*"] } },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "push" trigger cannot use both `tags` and `tagsIgnore`',
  );
});

Deno.test("pull_request with both paths and pathsIgnore throws", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: { pull_request: { paths: ["src/**"], pathsIgnore: ["docs/**"] } },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "pull_request" trigger cannot use both `paths` and `pathsIgnore`',
  );
});

Deno.test("triggers reject mutually exclusive kebab-case ignore filters and duplicate camel/kebab keys", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {
          pull_request_target: {
            branches: ["main"],
            "branches-ignore": ["dev"],
          },
        },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "pull_request_target" trigger cannot use both `branches` and `branches-ignore`',
  );

  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {
          pull_request_target: {
            paths: ["src/**"],
            "paths-ignore": ["docs/**"],
          },
        },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "pull_request_target" trigger cannot use both `paths` and `paths-ignore`',
  );

  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {
          custom_event: {
            tags: ["v*"],
            "tags-ignore": ["v0*"],
          },
        },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "custom_event" trigger cannot use both `tags` and `tags-ignore`',
  );

  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {
          pull_request_target: {
            branchesIgnore: ["dev"],
            "branches-ignore": ["wip"],
          },
        },
        jobs: [{
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step({ run: "x" })],
        }],
      }).toYamlString(),
    Error,
    'The "pull_request_target" trigger specifies duplicate key `branches-ignore`',
  );
});

Deno.test("schedule, workflow_dispatch and unknown events serialize", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {
      schedule: [{ cron: "0 0 * * *" }],
      workflow_dispatch: {
        inputs: { level: { type: "string", default: "info" } },
      },
      pull_request_target: { branchesIgnore: ["gh-pages"] },
    },
    jobs: [{ id: "a", runsOn: "ubuntu-latest", steps: [step({ run: "x" })] }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  schedule:
    - cron: 0 0 * * *
  workflow_dispatch:
    inputs:
      level:
        type: string
        default: info
  pull_request_target:
    branches-ignore:
      - gh-pages
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: x
`,
  );
});

Deno.test("emitted yaml re-parses unchanged, so writeOrLint --lint round-trips", () => {
  setup();
  const yaml = workflow({
    name: "ci",
    on: { push: { branches: ["main"] } },
    env: { FLAG: "yes", MODE: "off" },
    jobs: [{ id: "a", runsOn: "ubuntu-latest", steps: [step({ run: "x" })] }],
  }).toYamlString();

  // `on` must survive as a key rather than collapsing to a YAML 1.1 boolean,
  // and so must string values that look like booleans
  const parsed = parse(yaml) as Record<string, unknown>;
  assertEquals(Object.keys(parsed), ["name", "on", "env", "jobs"]);
  assertEquals(parsed.on, { push: { branches: ["main"] } });
  assertEquals(parsed.env, { FLAG: "yes", MODE: "off" });
});

// --- runsOn ---

Deno.test("runsOn accepts an expression and infers needs from it", () => {
  setup();
  const { job: setupJob } = producerJob("setup");
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      setupJob,
      job("test", {
        runsOn: setupJob.outputs.value,
        steps: [step({ run: "echo" })],
      }),
    ],
  });

  const parsed = parse(wf.toYamlString()) as {
    jobs: { test: { needs: string[]; "runs-on": string } };
  };
  assertEquals(parsed.jobs.test.needs, ["setup"]);
  assertEquals(parsed.jobs.test["runs-on"], "${{ needs.setup.outputs.value }}");
});

// --- key ordering ---

Deno.test("job outputs are emitted before steps", () => {
  setup();
  const producer = step({ id: "s", run: "x", outputs: ["o"] });
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("a", {
        runsOn: "ubuntu-latest",
        steps: [producer],
        outputs: { o: producer.outputs.o },
      }),
    ],
  });

  const keys = Object.keys(
    (parse(wf.toYamlString()) as { jobs: { a: Record<string, unknown> } })
      .jobs.a,
  );
  assertEquals(keys.indexOf("outputs") < keys.indexOf("steps"), true);
});

Deno.test("an empty outputs record is omitted", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("a", {
        runsOn: "ubuntu-latest",
        steps: [step({ run: "x" })],
        outputs: {},
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: x
`,
  );
});

Deno.test("reusable job keys serialize in a stable order", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      job("a", {
        name: "A",
        uses: "./.github/workflows/r.yml",
        if: conditions.isBranch("main"),
        permissions: "read-all",
        concurrency: { group: "g" },
        with: { v: "1" },
        secrets: { TOKEN: "x" },
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    name: A
    if: github.ref == 'refs/heads/main'
    permissions: read-all
    concurrency:
      group: g
    uses: ./.github/workflows/r.yml
    with:
      v: '1'
    secrets:
      TOKEN: x
`,
  );
});

Deno.test("permissions and strategy.matrix omit explicitly undefined properties", () => {
  setup();
  const matrix = job.defineMatrix({
    os: ["ubuntu-latest", "macos-latest"],
    exclude: undefined,
    include: [{ os: "ubuntu-latest", extra: undefined, tag: "linux" }],
  });
  const wf = workflow({
    name: "ci",
    on: ["push"],
    permissions: { contents: "read", "id-token": undefined },
    jobs: [
      job("build", {
        runsOn: matrix.os,
        permissions: { packages: "write", checks: undefined },
        strategy: { matrix },
        steps: [step({ run: "echo hi" })],
      }),
      job("plain_matrix", {
        runsOn: "ubuntu-latest",
        permissions: { contents: undefined },
        strategy: {
          matrix: {
            node: [20, 22],
            include: undefined,
          },
        },
        steps: [step({ run: "echo ok" })],
      }),
      job("reusable", {
        uses: "./.github/workflows/r.yml",
        permissions: { contents: "read", actions: undefined },
      }),
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  - push
permissions:
  contents: read
jobs:
  build:
    runs-on: '\${{ matrix.os }}'
    permissions:
      packages: write
    strategy:
      matrix:
        os:
          - ubuntu-latest
          - macos-latest
        include:
          - os: ubuntu-latest
            tag: linux
    steps:
      - run: echo hi
  plain_matrix:
    runs-on: ubuntu-latest
    permissions: {}
    strategy:
      matrix:
        node:
          - 20
          - 22
    steps:
      - run: echo ok
  reusable:
    permissions:
      contents: read
    uses: ./.github/workflows/r.yml
`,
  );
});

Deno.test("job if: expr('true') omits if consistently with step if", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "a",
      if: expr("true"),
      runsOn: "ubuntu-latest",
      steps: [step({ if: expr("true"), run: "echo hi" })],
    }],
  });
  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`,
  );
});

Deno.test("job outputs handle __proto__ keys for serialization, access, validation, and needs", () => {
  setup();
  const s = step({
    id: "s",
    run: "echo a=1 >> $GITHUB_OUTPUT",
    outputs: ["a"] as const,
  });
  const first = job("first", {
    runsOn: "ubuntu-latest",
    steps: [s],
    outputs: { ["__proto__"]: s.outputs.a },
  });
  assertEquals(Object.hasOwn(first.outputs, "__proto__"), true);
  assertEquals(
    first.outputs["__proto__"].expression,
    "needs.first.outputs.__proto__",
  );

  const second = job("second", {
    runsOn: "ubuntu-latest",
    steps: [step({ run: "echo ok" })],
    outputs: { ["__proto__"]: first.outputs["__proto__"] },
  });
  assertEquals(
    workflow({ name: "ci", on: {}, jobs: [first, second] }).toYamlString(),
    `name: ci
on: {}
jobs:
  first:
    runs-on: ubuntu-latest
    outputs:
      __proto__: '\${{ steps.s.outputs.a }}'
    steps:
      - id: s
        run: echo a=1 >> $GITHUB_OUTPUT
  second:
    needs:
      - first
    runs-on: ubuntu-latest
    outputs:
      __proto__: '\${{ needs.first.outputs.__proto__ }}'
    steps:
      - run: echo ok
`,
  );

  const missing = step({
    id: "missing",
    run: "echo m=1 >> $GITHUB_OUTPUT",
    outputs: ["m"] as const,
  });
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {},
        jobs: [
          job("bad", {
            runsOn: "ubuntu-latest",
            steps: [step({ run: "echo hi" })],
            outputs: { ["__proto__"]: missing.outputs.m },
          }),
        ],
      }).toYamlString(),
    Error,
    'Job "bad" output "__proto__" references step "missing", which is not one of the job\'s steps.',
  );
});

Deno.test("workflow, triggers, env, services, and matrix serialize __proto__ keys safely", () => {
  setup();
  const matrix = job.defineMatrix({
    include: [{
      os: "ubuntu-latest",
      meta: { ["__proto__"]: { tag: "nested" } },
    }],
  });
  const protoJob = job("__proto__", {
    runsOn: "ubuntu-latest",
    permissions: { ["__proto__"]: "read" } as unknown as Record<string, "read">,
    env: { ["__proto__"]: "job-env" },
    services: { ["__proto__"]: { image: "redis:7" } },
    strategy: { matrix },
    steps: [step({ run: "echo first", env: { ["__proto__"]: "step-env" } })],
  });
  const plainMatrixJob = job("plain_matrix", {
    runsOn: "ubuntu-latest",
    strategy: { matrix: { ["__proto__"]: ["a"] } },
    steps: [step({ run: "echo plain" })],
  });
  const after = job("after", {
    runsOn: "ubuntu-latest",
    needs: [protoJob],
    steps: [step({ run: "echo after" })],
  });

  const yaml = workflow({
    name: "ci",
    env: { ["__proto__"]: "wf-env", OTHER: "2" },
    on: {
      workflow_dispatch: {
        inputs: { ["__proto__"]: { type: "string", default: "x" } },
      },
      workflow_call: {
        inputs: { ["__proto__"]: { type: "string" } },
        outputs: { ["__proto__"]: { value: "${{ jobs.after.outputs.x }}" } },
        secrets: { ["__proto__"]: { required: true } },
      },
      ["__proto__"]: { ["__proto__"]: "custom" },
    },
    jobs: [protoJob, plainMatrixJob, after],
  }).toYamlString();

  assertEquals(
    yaml,
    `name: ci
on:
  workflow_dispatch:
    inputs:
      __proto__:
        type: string
        default: x
  workflow_call:
    inputs:
      __proto__:
        type: string
    outputs:
      __proto__:
        value: '\${{ jobs.after.outputs.x }}'
    secrets:
      __proto__:
        required: true
  __proto__:
    __proto__: custom
env:
  __proto__: wf-env
  OTHER: '2'
jobs:
  __proto__:
    runs-on: ubuntu-latest
    permissions:
      __proto__: read
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            meta:
              __proto__:
                tag: nested
    env:
      __proto__: job-env
    services:
      __proto__:
        image: 'redis:7'
    steps:
      - env:
          __proto__: step-env
        run: echo first
  plain_matrix:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        __proto__:
          - a
    steps:
      - run: echo plain
  after:
    needs:
      - __proto__
    runs-on: ubuntu-latest
    steps:
      - run: echo after
`,
  );
});
