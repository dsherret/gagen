import process from "node:process";
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { stringify } from "@std/yaml/stringify";
import {
  artifact,
  conditions,
  defineExprObj,
  defineMatrix,
  expr,
  job,
  type ReusableJobConfig,
  step,
  StepRef,
  workflow,
} from "./mod.ts";
import { resolveJobId, toKebabCase } from "./job.ts";
import { resetStepCounter } from "./step.ts";
import {
  collectActionVersions,
  isCommitHash,
  parseActionUses,
  parsePinComments,
  type PinEntry,
  pinYamlContent,
  pullVersionsInSource,
  unpinParsedYaml,
} from "./pin.ts";

const { status, isTag, isBranch, isEvent, isRunnerOs, isRunnerArch } =
  conditions;

// reset step counter between tests for deterministic ids
function setup() {
  resetStepCounter();
}

// --- writeOrLint ---

Deno.test("writeOrLint writes file when not linting", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Test", run: "echo hi" })],
      },
    ],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  try {
    wf.writeOrLint({ filePath });

    const written = Deno.readTextFileSync(filePath);
    assertEquals(written, wf.toYamlString());
  } finally {
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint lint passes when yaml matches", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Test", run: "echo hi" })],
      },
    ],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  // write the expected output
  Deno.writeTextFileSync(filePath, wf.toYamlString());

  const originalArgv = [...process.argv];
  process.argv.push("--lint");
  try {
    wf.writeOrLint({ filePath });
  } finally {
    process.argv.length = originalArgv.length;
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint lint passes with different formatting", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Test", run: "echo hi" })],
      },
    ],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  // write equivalent yaml with different formatting (re-stringify from parsed)
  const yamlObj = parse(wf.toYamlString());
  const reformatted = stringify(yamlObj as Record<string, unknown>, {
    lineWidth: 80,
  });
  Deno.writeTextFileSync(filePath, reformatted);

  const originalArgv = [...process.argv];
  process.argv.push("--lint");
  try {
    wf.writeOrLint({ filePath });
  } finally {
    process.argv.length = originalArgv.length;
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint lint passes when file has header comment", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Test", run: "echo hi" })],
      },
    ],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  // write yaml with a header comment — parse() strips comments
  Deno.writeTextFileSync(filePath, "# generated\n" + wf.toYamlString());

  const originalArgv = [...process.argv];
  process.argv.push("--lint");
  try {
    wf.writeOrLint({ filePath });
  } finally {
    process.argv.length = originalArgv.length;
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

// --- basic workflow ---

Deno.test("basic README example", () => {
  setup();
  const cloneRepo = step({
    name: "Clone repository",
    uses: "actions/checkout@v6",
  });

  const cargoBuild = step({
    name: "Cargo Build",
    run: "cargo build",
  }).dependsOn(cloneRepo);

  const cargoTest = step({
    name: "Cargo Test",
    run: "cargo test",
  }).dependsOn(cargoBuild);

  const wf = workflow({
    name: "ci",
    on: {
      push: { branches: ["main"] },
    },
    jobs: [
      {
        id: "build",
        name: "build",
        runsOn: "ubuntu-latest",
        steps: [cargoTest],
      },
      { id: "lint", runsOn: "ubuntu-latest", steps: [cargoBuild] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  push:
    branches:
      - main
jobs:
  build:
    name: build
    runs-on: ubuntu-latest
    steps:
      - name: Clone repository
        uses: actions/checkout@v6
      - name: Cargo Build
        run: cargo build
      - name: Cargo Test
        run: cargo test
  lint:
    runs-on: ubuntu-latest
    steps:
      - name: Clone repository
        uses: actions/checkout@v6
      - name: Cargo Build
        run: cargo build
`,
  );
});

Deno.test("on as string array", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: ["push", "pull_request"],
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Test", run: "echo test" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  - push
  - pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo test
`,
  );
});

// --- transitive dependency resolution ---

Deno.test("transitive deps are resolved", () => {
  setup();
  const a = step({ name: "A" });
  const b = step({ name: "B" }).dependsOn(a);
  const c = step({ name: "C" }).dependsOn(b);
  const d = step({ name: "D" }).dependsOn(c);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [d] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
      - name: B
      - name: C
      - name: D
`,
  );
});

// --- diamond dependency ---

Deno.test("diamond dependency - D appears once, before B and C", () => {
  setup();
  const d = step({ name: "D" });
  const b = step({ name: "B" }).dependsOn(d);
  const c = step({ name: "C" }).dependsOn(d);
  const a = step({ name: "A" }).dependsOn(b, c);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: D
      - name: B
      - name: C
      - name: A
`,
  );
});

// --- parallel steps ---

Deno.test("step.parallel emits a parallel block", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.parallel(a, b)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: echo a
          - name: B
            run: echo b
`,
  );
});

Deno.test("parallel members' shared dep is hoisted before the block", () => {
  setup();
  const checkout = step({ name: "Checkout" });
  const clippy = step.dependsOn(checkout)({
    name: "Clippy",
    run: "cargo clippy",
  });
  const fmt = step.dependsOn(checkout)({
    name: "Fmt",
    run: "cargo fmt --check",
  });
  const lint = step.parallel(clippy, fmt);
  const done = step.dependsOn(lint)({ name: "Done", run: "echo done" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [done] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
      - parallel:
          - name: Clippy
            run: cargo clippy
          - name: Fmt
            run: cargo fmt --check
      - name: Done
        run: echo done
`,
  );
});

Deno.test("step.dependsOn(...).parallel(...).if(...) propagates to members and deps", () => {
  setup();
  const checkout = step({ name: "Checkout" });
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.dependsOn(checkout).parallel(a, b).if(isBranch("main")),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        if: github.ref == 'refs/heads/main'
      - parallel:
          - name: A
            if: github.ref == 'refs/heads/main'
            run: echo a
          - name: B
            if: github.ref == 'refs/heads/main'
            run: echo b
`,
  );
});

Deno.test("a parallel member filtered out by its condition collapses the block", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  // always-false condition removes B, leaving a single concurrent step
  const b = step({ name: "B", run: "echo b", if: conditions.isFalse() });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.parallel(a, b)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: echo a
`,
  );
});

Deno.test("steps in a parallel group cannot depend on each other", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step.dependsOn(a)({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.parallel(a, b)] },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "Steps in a parallel group cannot depend on each other: A → B",
  );
});

Deno.test("steps in a parallel group cannot be ordered after each other", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step.comesAfter(a)({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.parallel(a, b)] },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "Steps in a parallel group cannot be ordered after each other: A → B",
  );
});

Deno.test("parallel groups cannot be nested", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });
  const c = step({ name: "C", run: "echo c" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step.parallel(a, step.parallel(b, c))],
      },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "Parallel groups cannot be nested.",
  );
});

Deno.test("a parallel group member cannot be a sequential group of steps", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });
  const c = step({ name: "C", run: "echo c" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step.parallel(a, step(b, c))],
      },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "A parallel group member cannot itself be a group of steps",
  );
});

Deno.test("a parallel group nested inside a sequential composite is allowed", () => {
  setup();
  const setup_ = step({ name: "Setup", run: "echo setup" });
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step(setup_, step.parallel(a, b))],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        run: echo setup
      - parallel:
          - name: A
            run: echo a
          - name: B
            run: echo b
`,
  );
});

// --- parallel steps: coverage ---

Deno.test("step.parallel() with no args throws", () => {
  assertThrows(
    () => step.parallel(),
    Error,
    "step.parallel() requires at least one argument",
  );
});

Deno.test("step.parallel with a single member collapses to a plain step", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.parallel(a)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: echo a
`,
  );
});

Deno.test("Step.kind reflects sequential vs parallel composites", () => {
  setup();
  const a = step({ name: "A" });
  const b = step({ name: "B" });
  assertEquals(step.parallel(a, b).kind, "parallel");
  assertEquals(step(a, b).kind, "sequential");
  assertEquals(a.kind, "sequential");
});

Deno.test("step.parallel accepts config objects and mixed arg forms", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        // plain config object, Step, and StepRef in one call
        steps: [
          step.parallel(
            { name: "Cfg", run: "echo cfg" },
            a,
            step.if(isBranch("main"))({ name: "Ref", run: "echo ref" }),
          ),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: Cfg
            run: echo cfg
          - name: A
            run: echo a
          - name: Ref
            if: github.ref == 'refs/heads/main'
            run: echo ref
`,
  );
});

Deno.test("step.if(...).parallel(...) propagates the condition to members", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step.if(isBranch("main")).parallel(a, b)],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            if: github.ref == 'refs/heads/main'
            run: echo a
          - name: B
            if: github.ref == 'refs/heads/main'
            run: echo b
`,
  );
});

Deno.test("step.comesAfter(...).parallel(...) orders the block after the target", () => {
  setup();
  const x = step({ name: "X", run: "echo x" });
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [x, step.comesAfter(x).parallel(a, b)],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: X
        run: echo x
      - parallel:
          - name: A
            run: echo a
          - name: B
            run: echo b
`,
  );
});

Deno.test(".if() on a step.parallel(...) result propagates to members", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step.parallel(a, b).if(isBranch("main"))],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            if: github.ref == 'refs/heads/main'
            run: echo a
          - name: B
            if: github.ref == 'refs/heads/main'
            run: echo b
`,
  );
});

Deno.test("members with different conditions OR onto a shared dep (member deps)", () => {
  setup();
  const checkout = step({ name: "Checkout" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.parallel(
            step.dependsOn(checkout).if(isBranch("main"))({
              name: "A",
              run: "echo a",
            }),
            step.dependsOn(checkout).if(isTag())({ name: "B", run: "echo b" }),
          ),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        if: 'github.ref == ''refs/heads/main'' || startsWith(github.ref, ''refs/tags/'')'
      - parallel:
          - name: A
            if: github.ref == 'refs/heads/main'
            run: echo a
          - name: B
            if: 'startsWith(github.ref, ''refs/tags/'')'
            run: echo b
`,
  );
});

Deno.test("group-level dep gets OR of members' differing conditions", () => {
  setup();
  const checkout = step({ name: "Checkout" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.dependsOn(checkout).parallel(
            step({ name: "A", run: "echo a", if: isBranch("main") }),
            step({ name: "B", run: "echo b", if: isTag() }),
          ),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        if: 'github.ref == ''refs/heads/main'' || startsWith(github.ref, ''refs/tags/'')'
      - parallel:
          - name: A
            if: github.ref == 'refs/heads/main'
            run: echo a
          - name: B
            if: 'startsWith(github.ref, ''refs/tags/'')'
            run: echo b
`,
  );
});

Deno.test("a parallel block whose members are all filtered out is omitted", () => {
  setup();

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.parallel(
            step({ name: "A", run: "echo a", if: conditions.isFalse() }),
            step({ name: "B", run: "echo b", if: conditions.isFalse() }),
          ),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps: []
`,
  );
});

Deno.test("multiple parallel groups in one job emit separate blocks", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });
  const c = step({ name: "C", run: "echo c" });
  const d = step({ name: "D", run: "echo d" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step.parallel(a, b), step.parallel(c, d)],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: echo a
          - name: B
            run: echo b
      - parallel:
          - name: C
            run: echo c
          - name: D
            run: echo d
`,
  );
});

Deno.test("a member's full config serializes correctly inside the block", () => {
  setup();
  const b = step({ name: "B", run: "echo b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.parallel(
            step({
              id: "m",
              uses: "actions/foo@v1",
              with: { x: 1 },
              env: { E: "e" },
              continueOnError: true,
              timeoutMinutes: 5,
              workingDirectory: "sub",
              shell: "bash",
              run: "echo hi",
            }),
            b,
          ),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - id: m
            uses: actions/foo@v1
            shell: bash
            working-directory: sub
            env:
              E: e
            continue-on-error: true
            timeout-minutes: 5
            with:
              x: 1
            run: echo hi
          - name: B
            run: echo b
`,
  );
});

Deno.test("a later step can gate on a parallel member's output", () => {
  setup();
  const gen = step({
    id: "gen",
    run: "echo x=1 >> $GITHUB_OUTPUT",
    outputs: ["x"],
  });
  const b = step({ name: "B", run: "echo b" });
  const group = step.parallel(gen, b);
  const done = step.dependsOn(group)({
    name: "Done",
    run: "echo done",
    if: gen.outputs.x.equals("1"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [done] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - id: gen
            run: echo x=1 >> $GITHUB_OUTPUT
          - name: B
            run: echo b
      - name: Done
        if: steps.gen.outputs.x == '1'
        run: echo done
`,
  );
});

Deno.test("depending on a group and gating on a member's output via .if() works", () => {
  setup();
  const gen = step({
    id: "gen",
    name: "Gen",
    run: "echo x=1 >> $GITHUB_OUTPUT",
    outputs: ["x"],
  });
  const b = step({ name: "B", run: "echo b" });
  const group = step.parallel(gen, b);
  // builder .if() referencing a member's output — must not cycle
  const done = step.dependsOn(group).if(gen.outputs.x.equals("1"))({
    name: "Done",
    run: "echo done",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [done] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: Gen
            id: gen
            run: echo x=1 >> $GITHUB_OUTPUT
          - name: B
            run: echo b
      - name: Done
        if: steps.gen.outputs.x == '1'
        run: echo done
`,
  );
});

Deno.test("a cross-job artifact download as a parallel member still infers needs", () => {
  setup();
  const buildOutput = artifact("build-output");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        steps: [buildOutput.upload({ path: "dist/" })],
      },
      {
        id: "deploy",
        runsOn: "ubuntu-latest",
        steps: [
          step.parallel(
            buildOutput.download({ dirPath: "dist/" }),
            step({ name: "Other", run: "echo o" }),
          ),
        ],
      },
    ],
  });

  assertStringIncludes(
    wf.toYamlString(),
    "deploy:\n    needs:\n      - build",
  );
});

Deno.test("the same parallel group reused across jobs emits in each", () => {
  setup();
  const a = step({ name: "A", run: "echo a" });
  const b = step({ name: "B", run: "echo b" });
  const shared = step.parallel(a, b);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j1", runsOn: "ubuntu-latest", steps: [shared] },
      { id: "j2", runsOn: "ubuntu-latest", steps: [shared] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j1:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: echo a
          - name: B
            run: echo b
  j2:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: echo a
          - name: B
            run: echo b
`,
  );
});

Deno.test("pin/unpin round-trips a uses nested in a parallel block", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.parallel(
            step({ uses: "actions/checkout@v6" }),
            step({ uses: "actions/setup-node@v4" }),
          ),
        ],
      },
    ],
  });

  const original = wf.toYamlString();
  const { content: pinned } = pinYamlContent(original, () => "a".repeat(40));
  // mirrors the --lint comparison: unpin the stored file and compare to source
  const unpinned = unpinParsedYaml(parse(pinned), parsePinComments(pinned));
  assertEquals(JSON.stringify(unpinned), JSON.stringify(parse(original)));
});

// --- background steps ---

Deno.test("background step and step.waitFor wait on it by id", () => {
  setup();
  const server = step({
    id: "server",
    name: "Start server",
    run: "npm start",
    background: true,
  });
  const tests = step.comesAfter(server)({ name: "Run tests", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [server, tests, step.waitFor(server)],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Start server
        id: server
        run: npm start
        background: true
      - name: Run tests
        run: npm test
      - wait: server
`,
  );
});

Deno.test("step.waitFor on multiple steps serializes a list", () => {
  setup();
  const bf = step({
    id: "build-frontend",
    run: "npm run build:frontend",
    background: true,
  });
  const bb = step({
    id: "build-backend",
    run: "npm run build:backend",
    background: true,
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [bf, bb, step.waitFor(bf, bb)],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: build-frontend
        run: 'npm run build:frontend'
        background: true
      - id: build-backend
        run: 'npm run build:backend'
        background: true
      - wait:
          - build-frontend
          - build-backend
`,
  );
});

Deno.test("step.waitForAll serializes wait-all", () => {
  setup();
  const db = step({
    id: "db",
    run: "docker run -d postgres",
    background: true,
  });
  const it = step({ name: "IT", run: "npm run it" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [db, it, step.waitForAll()],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: db
        run: docker run -d postgres
        background: true
      - name: IT
        run: npm run it
      - wait-all: null
`,
  );
});

Deno.test("step.cancel terminates a background step by id", () => {
  setup();
  const monitor = step({
    id: "monitor",
    run: "./monitor.sh",
    background: true,
  });
  const main = step({ name: "Main", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [monitor, main, step.cancel(monitor)],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: monitor
        run: ./monitor.sh
        background: true
      - name: Main
        run: npm test
      - cancel: monitor
`,
  );
});

Deno.test("step.waitFor pulls in the referenced step when not listed", () => {
  setup();
  const server = step({ id: "server", run: "npm start", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.waitFor(server)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: npm start
        background: true
      - wait: server
`,
  );
});

Deno.test("step.waitFor() with no args throws", () => {
  assertThrows(
    () => step.waitFor(),
    Error,
    "step.waitFor() requires at least one step",
  );
});

Deno.test("step.waitFor requires the referenced step to have an id", () => {
  assertThrows(
    () => step.waitFor(step({ name: "x", run: "x", background: true })),
    Error,
    "step.waitFor() requires each referenced step to have an explicit id",
  );
});

Deno.test("step.cancel requires the referenced step to have an id", () => {
  assertThrows(
    () => step.cancel(step({ name: "x", run: "x", background: true })),
    Error,
    "step.cancel() requires the referenced step to have an explicit id",
  );
});

Deno.test("a wait config referencing a step without an id throws at serialization", () => {
  setup();
  const noId = step({ name: "No id", run: "x", background: true });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [noId, step({ name: "Wait", wait: noId })],
      },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "a step referenced by `wait` or `cancel` must have an explicit id",
  );
});

// --- background steps: review coverage ---

Deno.test("step.waitFor pulls in the target's transitive deps", () => {
  setup();
  const setup_ = step({ name: "Setup", run: "setup" });
  const server = step.dependsOn(setup_)({
    id: "server",
    run: "npm start",
    background: true,
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [step.waitFor(server)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        run: setup
      - id: server
        run: npm start
        background: true
      - wait: server
`,
  );
});

Deno.test("step.waitFor deduplicates repeated targets", () => {
  setup();
  const a = step({ id: "a", run: "x", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, step.waitFor(a, a)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: a
        run: x
        background: true
      - wait: a
`,
  );
});

Deno.test("a wait step can carry a condition", () => {
  setup();
  const server = step({ id: "server", run: "npm start", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [server, step.waitFor(server).if(isBranch("main"))],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: npm start
        background: true
      - if: github.ref == 'refs/heads/main'
        wait: server
`,
  );
});

Deno.test("a background step without an id serializes fine", () => {
  setup();

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step({ name: "Telemetry", run: "./telemetry.sh", background: true }),
          step({ name: "Pack", run: "pack" }),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Telemetry
        run: ./telemetry.sh
        background: true
      - name: Pack
        run: pack
`,
  );
});

Deno.test("background works on a uses step", () => {
  setup();
  const svc = step({
    id: "svc",
    uses: "actions/foo@v1",
    with: { port: 8080 },
    background: true,
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [svc, step.waitFor(svc)] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: svc
        uses: actions/foo@v1
        with:
          port: 8080
        background: true
      - wait: svc
`,
  );
});

Deno.test("config-form wait / waitAll / cancel serialize", () => {
  setup();
  const a = step({ id: "a", run: "a", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          a,
          step({ name: "W", wait: a }),
          step({ name: "WA", waitAll: true }),
          step({ name: "C", cancel: a }),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: a
        run: a
        background: true
      - name: W
        wait: a
      - name: WA
        wait-all: null
      - name: C
        cancel: a
`,
  );
});

Deno.test("a single-element wait list collapses to a scalar", () => {
  setup();
  const a = step({ id: "a", run: "a", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [a, step({ name: "W", wait: [a] })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: a
        run: a
        background: true
      - name: W
        wait: a
`,
  );
});

Deno.test("modifiers apply to waitFor/cancel/waitForAll results", () => {
  setup();
  const mon = step({ id: "mon", run: "m", background: true });
  const main = step({ name: "Main", run: "main" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          mon,
          main,
          step.cancel(mon).comesAfter(main),
          step.waitForAll().if(isBranch("main")),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: mon
        run: m
        background: true
      - name: Main
        run: main
      - cancel: mon
      - if: github.ref == 'refs/heads/main'
        wait-all: null
`,
  );
});

Deno.test("a step can depend on a waitFor step", () => {
  setup();
  const server = step({ id: "server", run: "s", background: true });
  const waited = step.waitFor(server);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          server,
          step.dependsOn(waited)({ name: "After", run: "after" }),
        ],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: s
        background: true
      - wait: server
      - name: After
        run: after
`,
  );
});

Deno.test("a background step cannot be a parallel group member", () => {
  setup();
  const server = step({ id: "server", run: "s", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step.parallel(server, step({ name: "X", run: "x" }))],
      },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "A parallel group member cannot be a background, wait, wait-all, or cancel step",
  );
});

Deno.test("a wait step cannot be a parallel group member", () => {
  setup();
  const server = step({ id: "server", run: "s", background: true });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step.parallel(step.waitFor(server), step({ name: "X", run: "x" })),
        ],
      },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "A parallel group member cannot be a background, wait, wait-all, or cancel step",
  );
});

Deno.test("a step cannot combine wait, wait-all, or cancel", () => {
  setup();
  const a = step({ id: "a", run: "a", background: true });
  assertThrows(
    () => step({ wait: a, cancel: a }),
    Error,
    "wait, wait-all, and cancel are mutually exclusive",
  );
});

Deno.test("a wait/cancel step cannot also do work", () => {
  setup();
  const a = step({ id: "a", run: "a", background: true });
  assertThrows(
    () => step({ name: "Bad", run: "echo", wait: a }),
    Error,
    "A wait step cannot also have run",
  );
});

Deno.test("step.waitFor requires the target to be a background step", () => {
  setup();
  const a = step({ id: "a", run: "x" });
  assertThrows(
    () => step.waitFor(a),
    Error,
    "step.waitFor() can only target a background step",
  );
});

Deno.test("step.cancel requires the target to be a background step", () => {
  setup();
  const a = step({ id: "a", run: "x" });
  assertThrows(
    () => step.cancel(a),
    Error,
    "step.cancel() can only target a background step",
  );
});

Deno.test("a cancel config referencing a step without an id throws", () => {
  setup();
  const noId = step({ name: "No id", run: "x", background: true });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [noId, step({ name: "C", cancel: noId })],
      },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "a step referenced by `wait` or `cancel` must have an explicit id",
  );
});

Deno.test("a background step with a pinned uses round-trips", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [
          step({ id: "svc", uses: "actions/service@v1", background: true }),
          step({ name: "Test", run: "npm test" }),
        ],
      },
    ],
  });

  const original = wf.toYamlString();
  const { content: pinned } = pinYamlContent(original, () => "a".repeat(40));
  const unpinned = unpinParsedYaml(parse(pinned), parsePinComments(pinned));
  assertEquals(JSON.stringify(unpinned), JSON.stringify(parse(original)));
});

// --- step with if condition ---

Deno.test("step with if condition appears in YAML", () => {
  setup();
  const s = step({
    name: "Conditional step",
    run: "echo hi",
    if: expr("matrix.os").equals("linux"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Conditional step
        if: matrix.os == 'linux'
        run: echo hi
`,
  );
});

Deno.test("step with string if condition", () => {
  setup();
  const s = step({
    name: "Conditional",
    run: "echo hi",
    if: "always()",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Conditional
        if: always()
        run: echo hi
`,
  );
});

// --- job needs inference ---

Deno.test("job needs inferred from job output reference in if", () => {
  setup();
  const checkStep = step({
    id: "check",
    name: "Check",
    run: "echo 'skip=true' >> $GITHUB_OUTPUT",
    outputs: ["skip"],
  });

  const preBuild = job("pre_build", {
    runsOn: "ubuntu-latest",
    steps: [checkStep],
    outputs: { skip: checkStep.outputs.skip },
  });

  const buildStep = step({ name: "Build", run: "cargo build" });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      preBuild,
      {
        id: "build",
        runsOn: "ubuntu-latest",
        if: preBuild.outputs.skip.notEquals("true"),
        steps: [buildStep],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  pre_build:
    runs-on: ubuntu-latest
    outputs:
      skip: '\${{ steps.check.outputs.skip }}'
    steps:
      - name: Check
        id: check
        run: echo 'skip=true' >> $GITHUB_OUTPUT
  build:
    needs:
      - pre_build
    if: needs.pre_build.outputs.skip != 'true'
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: cargo build
`,
  );
});

// --- explicit needs ---

Deno.test("explicit needs appear in YAML", () => {
  setup();
  const jobA = job("a", {
    runsOn: "ubuntu-latest",
    steps: [step({ name: "A", run: "echo a" })],
  });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      jobA,
      {
        id: "b",
        runsOn: "ubuntu-latest",
        needs: [jobA],
        steps: [step({ name: "B", run: "echo b" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: echo a
  b:
    needs:
      - a
    runs-on: ubuntu-latest
    steps:
      - name: B
        run: echo b
`,
  );
});

// --- step outputs and job outputs ---

Deno.test("step outputs create job outputs in YAML", () => {
  setup();
  const checkStep = step({
    id: "check",
    name: "Check",
    run: "echo 'result=ok' >> $GITHUB_OUTPUT",
    outputs: ["result"],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "check_job",
        runsOn: "ubuntu-latest",
        steps: [checkStep],
        outputs: { result: checkStep.outputs.result },
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  check_job:
    runs-on: ubuntu-latest
    outputs:
      result: '\${{ steps.check.outputs.result }}'
    steps:
      - name: Check
        id: check
        run: echo 'result=ok' >> $GITHUB_OUTPUT
`,
  );
});

// --- cycle detection ---

Deno.test("cycle detection throws with cycle path", () => {
  setup();
  const a = step({ name: "A" });
  const b = step({ name: "B" });
  // create cycle: a depends on b, b depends on a
  const bRef = b.dependsOn(a);
  const aRef = a.dependsOn(bRef);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [aRef] },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "Cycle detected in step ordering: A → B → A",
  );
});

// --- step with outputs requires id ---

Deno.test("step with outputs but no id throws", () => {
  setup();
  assertThrows(
    () => step({ run: "echo hi", outputs: ["result"] }),
    Error,
    "explicit id",
  );
});

// --- step run array joined ---

Deno.test("step run array is joined with newlines", () => {
  setup();
  const s = step({
    name: "Multi-line",
    run: ["echo a", "echo b", "echo c"],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Multi-line
        run: |-
          echo a
          echo b
          echo c
`,
  );
});

// --- step with/env serialization ---

Deno.test("step with ExpressionValue in with field", () => {
  setup();
  const ev = expr("secrets.GITHUB_TOKEN");
  const s = step({
    name: "Deploy",
    uses: "actions/deploy@v1",
    with: { token: ev },
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        uses: actions/deploy@v1
        with:
          token: '\${{ secrets.GITHUB_TOKEN }}'
`,
  );
});

// --- job with defaults ---

Deno.test("job defaults serialized correctly", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        defaults: { run: { shell: "bash" } },
        steps: [step({ name: "S", run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: bash
    steps:
      - name: S
        run: echo hi
`,
  );
});

// --- job timeout ---

Deno.test("job timeout-minutes serialized", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        timeoutMinutes: 60,
        steps: [step({ name: "S", run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - name: S
        run: echo hi
`,
  );
});

// --- workflow permissions and concurrency ---

Deno.test("workflow permissions and concurrency", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: { push: { branches: ["main"] } },
    permissions: { contents: "write" },
    concurrency: {
      group: "ci-${{ github.ref }}",
      cancelInProgress: true,
    },
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "S", run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  push:
    branches:
      - main
permissions:
  contents: write
concurrency:
  group: 'ci-\${{ github.ref }}'
  cancel-in-progress: true
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: S
        run: echo hi
`,
  );
});

// --- condition propagation ---

Deno.test("condition propagates from leaf to dependencies", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const build = step({ name: "Build", run: "cargo build" }).dependsOn(checkout);
  const test = step({
    name: "Test",
    run: "cargo test",
    if: expr("matrix.job").equals("test"),
  }).dependsOn(build);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: matrix.job == 'test'
      - name: Build
        if: matrix.job == 'test'
        run: cargo build
      - name: Test
        if: matrix.job == 'test'
        run: cargo test
`,
  );
});

Deno.test("conditions OR'd when multiple dependents", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const test = step({
    name: "Test",
    run: "cargo test",
    if: expr("matrix.job").equals("test"),
  }).dependsOn(checkout);
  const bench = step({
    name: "Bench",
    run: "cargo bench",
    if: expr("matrix.job").equals("bench"),
  }).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test, bench] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: matrix.job == 'test' || matrix.job == 'bench'
      - name: Test
        if: matrix.job == 'test'
        run: cargo test
      - name: Bench
        if: matrix.job == 'bench'
        run: cargo bench
`,
  );
});

Deno.test("no propagation when a dependent has no condition", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const test = step({
    name: "Test",
    run: "cargo test",
    if: expr("matrix.job").equals("test"),
  }).dependsOn(checkout);
  const lint = step({
    name: "Lint",
    run: "cargo clippy",
  }).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test, lint] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - name: Test
        if: matrix.job == 'test'
        run: cargo test
      - name: Lint
        run: cargo clippy
`,
  );
});

Deno.test("condition with step output does not propagate past source", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const build = step({
    id: "build",
    name: "Build",
    run: "echo 'status=ok' >> $GITHUB_OUTPUT",
    outputs: ["status"],
  }).dependsOn(checkout);
  const test = step({
    name: "Test",
    run: "cargo test",
    if: build.outputs.status.equals("ok"),
  }).dependsOn(build);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - name: Build
        id: build
        run: echo 'status=ok' >> $GITHUB_OUTPUT
      - name: Test
        if: steps.build.outputs.status == 'ok'
        run: cargo test
`,
  );
});

Deno.test("a builder .if() referencing a dependency's output does not cycle", () => {
  setup();
  const build = step({
    id: "build",
    name: "Build",
    run: "echo 'status=ok' >> $GITHUB_OUTPUT",
    outputs: ["status"],
  });
  // the condition is set via the builder .if() (not config.if) and references
  // build's own output. it must not propagate onto build as a self-dependency.
  const test = step.dependsOn(build).if(build.outputs.status.equals("ok"))({
    name: "Test",
    run: "cargo test",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        id: build
        run: echo 'status=ok' >> $GITHUB_OUTPUT
      - name: Test
        if: steps.build.outputs.status == 'ok'
        run: cargo test
`,
  );
});

Deno.test("propagated condition ANDed with own if", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const build = step({
    name: "Build",
    run: "cargo build",
    if: expr("matrix.profile").equals("release"),
  }).dependsOn(checkout);
  const test = step({
    name: "Test",
    run: "cargo test",
    if: expr("matrix.job").equals("test"),
  }).dependsOn(build);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: matrix.job == 'test' && matrix.profile == 'release'
      - name: Build
        if: matrix.job == 'test' && matrix.profile == 'release'
        run: cargo build
      - name: Test
        if: matrix.job == 'test'
        run: cargo test
`,
  );
});

Deno.test("unconditional leaf blocks propagation to shared deps", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const build = step({ name: "Build", run: "cargo build" }).dependsOn(checkout);
  const test = step({ name: "Test", run: "cargo test" }).dependsOn(build);
  const linuxOnly = step({
    name: "Linux only",
    run: "linux-specific",
    if: expr("matrix.os").equals("linux"),
  }).dependsOn(build, test);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [test, linuxOnly] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - name: Build
        run: cargo build
      - name: Test
        run: cargo test
      - name: Linux only
        if: matrix.os == 'linux'
        run: linux-specific
`,
  );
});

Deno.test("leaf steps passed to steps do not get propagation", () => {
  setup();
  const a = step({
    name: "A",
    if: expr("matrix.os").equals("linux"),
  });
  const b = step({
    name: "B",
    if: expr("matrix.job").equals("test"),
  }).dependsOn(a);

  // both are explicitly passed to steps
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, b] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        if: matrix.os == 'linux'
      - name: B
        if: matrix.job == 'test'
`,
  );
});

// --- typed matrix ---

Deno.test("job.defineMatrix with include serializes and provides typed expressions", () => {
  setup();
  const matrix = job.defineMatrix({
    include: [
      { os: "linux", runner: "ubuntu-latest" },
      { os: "macos", runner: "macos-latest" },
    ],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: matrix.runner,
        strategy: { matrix },
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: '\${{ matrix.runner }}'
    strategy:
      matrix:
        include:
          - os: linux
            runner: ubuntu-latest
          - os: macos
            runner: macos-latest
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("job.defineMatrix with key-value arrays", () => {
  setup();
  const matrix = job.defineMatrix({
    os: ["linux", "macos"],
    node: [18, 20],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        strategy: { matrix, failFast: false },
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os:
          - linux
          - macos
        node:
          - 18
          - 20
      fail-fast: false
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("matrix values with Condition/ExpressionValue auto-serialize to ${{ }}", () => {
  setup();
  const isDenoland = expr("github.repository").equals("denoland/deno");
  const isMainBranch = isBranch("main");
  const isMainOrTag = isMainBranch.or(isTag());

  const matrix = job.defineMatrix({
    include: [
      {
        os: "linux",
        runner: isDenoland.then("xl-runner").else("ubuntu-latest"),
        skip: isMainOrTag.not(),
      },
      {
        os: "macos",
        runner: "macos-latest",
        skip: false,
      },
    ],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "build",
      runsOn: matrix.runner,
      strategy: { matrix },
      steps: [step({ name: "Build", run: "make" })],
    }],
  });

  const yaml = wf.toYamlString();
  const parsed = parse(yaml) as Record<string, unknown>;
  const jobs = parsed.jobs as Record<
    string,
    { strategy: { matrix: { include: Record<string, unknown>[] } } }
  >;
  const include = jobs.build.strategy.matrix.include;

  // Condition and ExpressionValue should be auto-wrapped in ${{ }}
  assertEquals(
    include[0].runner,
    "${{ github.repository == 'denoland/deno' && 'xl-runner' || 'ubuntu-latest' }}",
  );
  assertEquals(
    include[0].skip,
    "${{ !(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/')) }}",
  );

  // plain values should be unchanged
  assertEquals(include[1].runner, "macos-latest");
  assertEquals(include[1].skip, false);
});

Deno.test("matrix expressions work in step conditions", () => {
  setup();
  const matrix = job.defineMatrix({
    os: ["linux", "macos"],
  });
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const linuxStep = step({
    name: "Linux only",
    run: "linux-specific",
    if: matrix.os.equals("linux"),
  }).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        strategy: { matrix },
        steps: [linuxStep],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os:
          - linux
          - macos
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: matrix.os == 'linux'
      - name: Linux only
        if: matrix.os == 'linux'
        run: linux-specific
`,
  );
});

// --- ternary expressions ---

Deno.test("simple ternary with .then().else()", () => {
  setup();
  const os = expr("matrix.os");
  const runner = os.equals("linux").then("ubuntu-latest").else("macos-latest");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: runner,
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: '\${{ matrix.os == ''linux'' && ''ubuntu-latest'' || ''macos-latest'' }}'
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("ternary with elseIf chain", () => {
  setup();
  const os = expr("matrix.os");
  const runner = os.equals("linux").then("ubuntu-latest")
    .elseIf(os.equals("macos")).then("macos-latest")
    .else("windows-latest");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: runner,
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: '\${{ matrix.os == ''linux'' && ''ubuntu-latest'' || matrix.os == ''macos'' && ''macos-latest'' || ''windows-latest'' }}'
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("ternary with ExpressionValue as value", () => {
  setup();
  const matrix = job.defineMatrix({
    include: [
      { os: "linux", runner: "ubuntu-latest" },
      { os: "macos", runner: "macos-latest" },
    ],
  });
  const result = matrix.os.equals("linux")
    .then(matrix.runner)
    .else("self-hosted");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: result,
        strategy: { matrix },
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: '\${{ matrix.os == ''linux'' && matrix.runner || ''self-hosted'' }}'
    strategy:
      matrix:
        include:
          - os: linux
            runner: ubuntu-latest
          - os: macos
            runner: macos-latest
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("ternary with || condition gets parenthesized", () => {
  setup();
  const os = expr("matrix.os");
  const runner = os.equals("linux").or(os.equals("macos"))
    .then("unix-runner")
    .else("windows-runner");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: runner,
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: '\${{ (matrix.os == ''linux'' || matrix.os == ''macos'') && ''unix-runner'' || ''windows-runner'' }}'
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("ternary with job output infers needs", () => {
  setup();
  const checkStep = step({
    id: "check",
    name: "Check",
    run: "echo 'env=prod' >> $GITHUB_OUTPUT",
    outputs: ["env"],
  });

  const preJob = job("pre", {
    runsOn: "ubuntu-latest",
    steps: [checkStep],
    outputs: { env: checkStep.outputs.env },
  });

  const runner = preJob.outputs.env.equals("prod")
    .then("prod-runner")
    .else("dev-runner");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      preJob,
      {
        id: "build",
        runsOn: runner,
        steps: [step({ name: "Build", run: "cargo build" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  pre:
    runs-on: ubuntu-latest
    outputs:
      env: '\${{ steps.check.outputs.env }}'
    steps:
      - name: Check
        id: check
        run: echo 'env=prod' >> $GITHUB_OUTPUT
  build:
    needs:
      - pre
    runs-on: '\${{ needs.pre.outputs.env == ''prod'' && ''prod-runner'' || ''dev-runner'' }}'
    steps:
      - name: Build
        run: cargo build
`,
  );
});

// --- status check functions ---

Deno.test("status.always() in step if", () => {
  setup();
  const build = step({ name: "Build", run: "cargo build" });
  const cleanup = step({
    name: "Cleanup",
    run: "rm -rf target",
    if: status.always(),
  }).dependsOn(build);

  // build passed as leaf to block propagation of always()
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [build, cleanup] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: cargo build
      - name: Cleanup
        if: always()
        run: rm -rf target
`,
  );
});

Deno.test("status.failure() composed with condition", () => {
  setup();
  const os = expr("matrix.os");
  const build = step({ name: "Build", run: "cargo build" });
  const notify = step({
    name: "Notify",
    run: "curl ...",
    if: status.failure().and(os.equals("linux")),
  }).dependsOn(build);

  // build passed as leaf to block propagation of failure()
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [build, notify] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: cargo build
      - name: Notify
        if: failure() && matrix.os == 'linux'
        run: curl ...
`,
  );
});

// --- common condition helpers ---

Deno.test("conditions.isTag() matches any tag", () => {
  setup();
  const s = step({
    name: "Publish",
    run: "cargo publish",
    if: isTag(),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Publish
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: cargo publish
`,
  );
});

Deno.test("conditions.isTag(name) matches specific tag", () => {
  setup();
  const s = step({
    name: "Release",
    run: "make release",
    if: isTag("v1.0.0"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Release
        if: github.ref == 'refs/tags/v1.0.0'
        run: make release
`,
  );
});

Deno.test("conditions.isBranch(name) matches specific branch", () => {
  setup();
  const s = step({
    name: "Deploy",
    run: "deploy.sh",
    if: isBranch("main"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        if: github.ref == 'refs/heads/main'
        run: deploy.sh
`,
  );
});

Deno.test("conditions.isEvent(name) matches event type", () => {
  setup();
  const s = step({
    name: "Comment",
    run: "echo PR",
    if: isEvent("pull_request"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Comment
        if: github.event_name == 'pull_request'
        run: echo PR
`,
  );
});

Deno.test("conditions compose with .and()", () => {
  setup();
  const s = step({
    name: "Deploy",
    run: "deploy.sh",
    if: isBranch("main").and(isEvent("push")),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        if: github.ref == 'refs/heads/main' && github.event_name == 'push'
        run: deploy.sh
`,
  );
});

Deno.test("not() on comparison parenthesizes correctly", () => {
  setup();
  const matrix = job.defineMatrix({
    include: [
      { cross: "true" },
      { cross: "false" },
    ],
  });
  const isCross = matrix.cross.equals("true");

  const s = step({
    name: "Build",
    run: "make",
    if: isCross.not(),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", strategy: { matrix }, steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - cross: 'true'
          - cross: 'false'
    steps:
      - name: Build
        if: matrix.cross != 'true'
        run: make
`,
  );
});

Deno.test("conditions.isRunnerOs() matches runner OS", () => {
  setup();
  const s = step({
    name: "Linux only",
    run: "echo hi",
    if: isRunnerOs("Linux"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Linux only
        if: runner.os == 'Linux'
        run: echo hi
`,
  );
});

Deno.test("conditions.isRunnerArch() matches runner architecture", () => {
  setup();
  const s = step({
    name: "ARM64 only",
    run: "echo hi",
    if: isRunnerArch("ARM64"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: ARM64 only
        if: runner.arch == 'ARM64'
        run: echo hi
`,
  );
});

Deno.test("conditions.isRunnerOs().not() negates correctly", () => {
  setup();
  const s = step({
    name: "Not Windows",
    run: "echo hi",
    if: isRunnerOs("Windows").not(),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Not Windows
        if: runner.os != 'Windows'
        run: echo hi
`,
  );
});

Deno.test("conditions.isRunnerOs() composes with .and()", () => {
  setup();
  const s = step({
    name: "Linux ARM64",
    run: "echo hi",
    if: isRunnerOs("Linux").and(isRunnerArch("ARM64")),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Linux ARM64
        if: runner.os == 'Linux' && runner.arch == 'ARM64'
        run: echo hi
`,
  );
});

// --- JobConfig.name with ExpressionValue ---

Deno.test("job name accepts ExpressionValue", () => {
  setup();
  const matrix = job.defineMatrix({
    include: [
      { target: "x86_64", runner: "ubuntu-latest" },
      { target: "aarch64", runner: "arm-runner" },
    ],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        name: matrix.target,
        runsOn: matrix.runner,
        strategy: { matrix },
        steps: [step({ name: "Build", run: "make" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    name: '\${{ matrix.target }}'
    runs-on: '\${{ matrix.runner }}'
    strategy:
      matrix:
        include:
          - target: x86_64
            runner: ubuntu-latest
          - target: aarch64
            runner: arm-runner
    steps:
      - name: Build
        run: make
`,
  );
});

// --- custom header comment ---

Deno.test("toYamlString with custom header", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Build", run: "make" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString({
      header: "# GENERATED BY ./ci.generate.ts -- DO NOT DIRECTLY EDIT",
    }),
    `# GENERATED BY ./ci.generate.ts -- DO NOT DIRECTLY EDIT

name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: make
`,
  );
});

Deno.test("toYamlString with no header by default", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "Build", run: "make" })],
      },
    ],
  });

  const yaml = wf.toYamlString();
  assertEquals(yaml.startsWith("name: test\n"), true);
});

// --- step().if() as global condition ---

Deno.test("step().if() applies condition to all steps", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const build = step({ name: "Build", run: "make" }).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build.if(isBranch("main"))],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        if: github.ref == 'refs/heads/main'
      - name: Build
        if: github.ref == 'refs/heads/main'
        run: make
`,
  );
});

Deno.test("step().if() ANDs with step condition", () => {
  setup();
  const os = expr("matrix.os");
  const s = step({
    name: "Linux deploy",
    run: "deploy.sh",
    if: os.equals("linux"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [s.if(isBranch("main"))],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Linux deploy
        if: github.ref == 'refs/heads/main' && matrix.os == 'linux'
        run: deploy.sh
`,
  );
});

// --- step() composite / grouping ---

Deno.test("step() groups steps and dependsOn applies to all", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const group = step(
    { uses: "dsherret/rust-toolchain-file@v1" },
    { uses: "Swatinem/rust-cache@v2" },
  ).dependsOn(checkout);

  const build = step({ name: "Build", run: "cargo build" }).dependsOn(group);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [build] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - uses: dsherret/rust-toolchain-file@v1
      - uses: Swatinem/rust-cache@v2
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("step() composite with existing Step instances", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const toolchain = step({ uses: "dsherret/rust-toolchain-file@v1" });
  const cache = step({ uses: "Swatinem/rust-cache@v2" });
  const group = step(toolchain, cache).dependsOn(checkout);

  const build = step({ name: "Build", run: "cargo build" }).dependsOn(group);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [build] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - uses: dsherret/rust-toolchain-file@v1
      - uses: Swatinem/rust-cache@v2
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("step() composite passed directly to steps", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const group = step(
    {
      name: "Setup musl",
      if: expr("matrix.target").equals("x86_64-musl"),
      run: "apt install musl",
    },
    {
      name: "Setup aarch64",
      if: expr("matrix.target").equals("aarch64"),
      run: "apt install gcc-aarch64",
    },
  ).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [group] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: matrix.target == 'x86_64-musl' || matrix.target == 'aarch64'
      - name: Setup musl
        if: matrix.target == 'x86_64-musl'
        run: apt install musl
      - name: Setup aarch64
        if: matrix.target == 'aarch64'
        run: apt install gcc-aarch64
`,
  );
});

Deno.test("step() single config behaves as leaf step", () => {
  setup();
  const s = step({ name: "Only", run: "echo hi" });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Only
        run: echo hi
`,
  );
});

Deno.test("step() with single Step instance returns it unchanged", () => {
  setup();
  const s = step({ name: "Build", run: "cargo build" });
  // wrapping an existing Step in step() should not blow up
  const wrapped = step(s);
  assertEquals(wrapped, s);
});

Deno.test("step.if() wrapping a step() composite works", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const build = step({ name: "Build", run: "cargo build" });
  const composite = step(checkout, build);
  // this previously crashed with "config.outputs is not iterable"
  const conditional = step.if("github.ref == 'refs/heads/main'")(composite);
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [conditional] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: github.ref == 'refs/heads/main'
      - name: Build
        if: github.ref == 'refs/heads/main'
        run: cargo build
`,
  );
});

// --- steps ordering ---

Deno.test("steps order is respected over creation order", () => {
  setup();
  // create steps in one order
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const setupDeno = step({ uses: "denoland/setup-deno@v2" });
  const build = step({ name: "Build", run: "cargo build" }).dependsOn(checkout);
  const lint = step({ name: "Lint", run: "deno lint" }).dependsOn(setupDeno);

  // pass build before lint — setupDeno should appear just before lint, not at the top
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [build, lint] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - name: Build
        run: cargo build
      - uses: denoland/setup-deno@v2
      - name: Lint
        run: deno lint
`,
  );
});

Deno.test("steps order with independent leaf steps", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });
  const c = step({ name: "C", run: "c" });

  // explicitly order: C, A, B
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [c, a, b] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: C
        run: c
      - name: A
        run: a
      - name: B
        run: b
`,
  );
});

// --- composite step .if() ---

Deno.test("composite step .if() applies condition to all steps", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const group = step(
    { name: "Build (Release)", run: "cargo build --release" },
    { name: "Build cross (Release)", run: "cross build --release" },
  ).if(conditions.isTag()).dependsOn(checkout);

  // pass checkout as leaf to prevent condition propagation
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [checkout, group] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - name: Build (Release)
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: cargo build --release
      - name: Build cross (Release)
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: cross build --release
`,
  );
});

Deno.test("composite step .if() ANDs with existing step conditions", () => {
  setup();
  const isCross = expr("matrix.cross").equals("true");
  const group = step(
    step({ name: "Build", if: isCross.not(), run: "cargo build" }),
    step({ name: "Build cross", if: isCross, run: "cross build" }),
  ).if(conditions.isTag());

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [group] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        if: 'startsWith(github.ref, ''refs/tags/'') && matrix.cross != ''true'''
        run: cargo build
      - name: Build cross
        if: 'startsWith(github.ref, ''refs/tags/'') && matrix.cross == ''true'''
        run: cross build
`,
  );
});

// --- condition simplification ---

Deno.test("propagation deduplicates identical conditions", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const isTag = conditions.isTag();
  // three leaf steps with the exact same condition
  const a = step({ name: "A", if: isTag, run: "a" }).dependsOn(checkout);
  const b = step({ name: "B", if: isTag, run: "b" }).dependsOn(checkout);
  const c = step({ name: "C", if: isTag, run: "c" }).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, b, c] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: 'startsWith(github.ref, ''refs/tags/'')'
      - name: A
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: a
      - name: B
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: b
      - name: C
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: c
`,
  );
});

Deno.test("propagation applies absorption: A || (A && B) → A", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const isLinux = expr("matrix.os").equals("linux");
  const isTag = conditions.isTag();
  // leaf A has isTag, leaf B has isTag && isLinux — B is absorbed
  const a = step({ name: "A", if: isTag, run: "a" }).dependsOn(checkout);
  const b = step({ name: "B", if: isTag.and(isLinux), run: "b" }).dependsOn(
    checkout,
  );

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, b] },
    ],
  });

  // checkout should get just isTag, not isTag || (isTag && isLinux)
  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: 'startsWith(github.ref, ''refs/tags/'')'
      - name: A
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: a
      - name: B
        if: 'startsWith(github.ref, ''refs/tags/'') && matrix.os == ''linux'''
        run: b
`,
  );
});

Deno.test("propagation simplifies complex dprint-like scenario", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const setup_ = step({ name: "Setup", run: "setup" }).dependsOn(checkout);

  const runTests = expr("matrix.run_tests").equals("true");
  const isTag = conditions.isTag();
  const isNotTag = isTag.not();
  const runDebugTests = runTests.and(isNotTag);
  const isLinuxGnu = expr("matrix.target").equals("x86_64-unknown-linux-gnu");

  // many leaf steps with overlapping conditions
  const clippy = step({
    name: "Clippy",
    if: isLinuxGnu.and(isNotTag),
    run: "clippy",
  }).dependsOn(setup_);
  const testDebug = step({
    name: "Test (Debug)",
    if: runDebugTests,
    run: "test-debug",
  }).dependsOn(setup_);
  const testIntegration = step({
    name: "Test integration",
    if: runDebugTests.and(isLinuxGnu),
    run: "test-integration",
  }).dependsOn(setup_);
  const testRelease = step({
    name: "Test (Release)",
    if: runTests.and(isTag),
    run: "test-release",
  }).dependsOn(setup_);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [clippy, testDebug, testIntegration, testRelease],
      },
    ],
  });

  const yaml = wf.toYamlString();
  // checkout and setup should get a simplified condition, not a huge OR
  // simplification: absorption removes (isLinuxGnu && isNotTag) || (runDebugTests && isLinuxGnu) → isLinuxGnu && isNotTag
  // complement elimination merges (runTests && !isTag) || (runTests && isTag) → runTests
  // so we get: (isLinuxGnu && isNotTag) || runTests
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: '(matrix.target == ''x86_64-unknown-linux-gnu'' && !startsWith(github.ref, ''refs/tags/'')) || matrix.run_tests == ''true'''
      - name: Setup
        if: '(matrix.target == ''x86_64-unknown-linux-gnu'' && !startsWith(github.ref, ''refs/tags/'')) || matrix.run_tests == ''true'''
        run: setup
      - name: Clippy
        if: 'matrix.target == ''x86_64-unknown-linux-gnu'' && !startsWith(github.ref, ''refs/tags/'')'
        run: clippy
      - name: Test (Debug)
        if: 'matrix.run_tests == ''true'' && !startsWith(github.ref, ''refs/tags/'')'
        run: test-debug
      - name: Test integration
        if: 'matrix.run_tests == ''true'' && !startsWith(github.ref, ''refs/tags/'') && matrix.target == ''x86_64-unknown-linux-gnu'''
        run: test-integration
      - name: Test (Release)
        if: 'matrix.run_tests == ''true'' && startsWith(github.ref, ''refs/tags/'')'
        run: test-release
`,
  );
});

Deno.test("common factor extraction: (A && C) || (B && C) → C && (A || B)", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const isTag = conditions.isTag();
  const isLinux = expr("matrix.os").equals("linux");
  const isMac = expr("matrix.os").equals("macos");

  // both leaves share isTag, differ on OS
  const a = step({ name: "A", if: isLinux.and(isTag), run: "a" }).dependsOn(
    checkout,
  );
  const b = step({ name: "B", if: isMac.and(isTag), run: "b" }).dependsOn(
    checkout,
  );

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, b] },
    ],
  });

  // checkout should get: isTag && (isLinux || isMac) — common factor extracted
  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: 'startsWith(github.ref, ''refs/tags/'') && (matrix.os == ''linux'' || matrix.os == ''macos'')'
      - name: A
        if: 'matrix.os == ''linux'' && startsWith(github.ref, ''refs/tags/'')'
        run: a
      - name: B
        if: 'matrix.os == ''macos'' && startsWith(github.ref, ''refs/tags/'')'
        run: b
`,
  );
});

Deno.test("common factor extraction: (A && B && C) || (A && D && C) → A && C && (B || D)", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const isTag = conditions.isTag();
  const runTests = expr("matrix.run_tests").equals("true");
  const target1 = expr("matrix.target").equals("x86_64");
  const target2 = expr("matrix.target").equals("aarch64");

  // both share isTag && runTests, differ on target
  const a = step({ name: "A", if: runTests.and(isTag).and(target1), run: "a" })
    .dependsOn(checkout);
  const b = step({ name: "B", if: runTests.and(isTag).and(target2), run: "b" })
    .dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, b] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: 'matrix.run_tests == ''true'' && startsWith(github.ref, ''refs/tags/'') && (matrix.target == ''x86_64'' || matrix.target == ''aarch64'')'
      - name: A
        if: 'matrix.run_tests == ''true'' && startsWith(github.ref, ''refs/tags/'') && matrix.target == ''x86_64'''
        run: a
      - name: B
        if: 'matrix.run_tests == ''true'' && startsWith(github.ref, ''refs/tags/'') && matrix.target == ''aarch64'''
        run: b
`,
  );
});

Deno.test("no common factor when not all branches share a term", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const isTag = conditions.isTag();
  const isLinux = expr("matrix.os").equals("linux");
  const isMac = expr("matrix.os").equals("macos");
  const isWindows = expr("matrix.os").equals("windows");

  // A and B share isTag, but C (isWindows) does not — no common factor
  const a = step({ name: "A", if: isLinux.and(isTag), run: "a" }).dependsOn(
    checkout,
  );
  const b = step({ name: "B", if: isMac.and(isTag), run: "b" }).dependsOn(
    checkout,
  );
  const c = step({ name: "C", if: isWindows, run: "c" }).dependsOn(checkout);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, b, c] },
    ],
  });

  // checkout should get the raw OR since no common factor across all three
  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        if: '(matrix.os == ''linux'' && startsWith(github.ref, ''refs/tags/'')) || (matrix.os == ''macos'' && startsWith(github.ref, ''refs/tags/'')) || matrix.os == ''windows'''
      - name: A
        if: 'matrix.os == ''linux'' && startsWith(github.ref, ''refs/tags/'')'
        run: a
      - name: B
        if: 'matrix.os == ''macos'' && startsWith(github.ref, ''refs/tags/'')'
        run: b
      - name: C
        if: matrix.os == 'windows'
        run: c
`,
  );
});

// --- reusable workflow support ---

Deno.test("workflow_call trigger with inputs, outputs, and secrets", () => {
  setup();
  const build = step({ name: "Build", run: "cargo build" });
  const wf = workflow({
    name: "Reusable Build",
    on: {
      workflow_call: {
        inputs: {
          environment: { type: "string", required: true },
          deploy: { type: "boolean", default: false },
        },
        outputs: {
          artifact_name: {
            description: "Name of the build artifact",
            value: "${{ jobs.build.outputs.artifact }}",
          },
        },
        secrets: {
          deploy_token: { required: true },
        },
      },
    },
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [build] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: Reusable Build
on:
  workflow_call:
    inputs:
      environment:
        type: string
        required: true
      deploy:
        type: boolean
        default: false
    outputs:
      artifact_name:
        description: Name of the build artifact
        value: '\${{ jobs.build.outputs.artifact }}'
    secrets:
      deploy_token:
        required: true
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("push trigger with branchesIgnore and tagsIgnore", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {
      push: {
        branchesIgnore: ["dependabot/**"],
        tagsIgnore: ["nightly*"],
      },
    },
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step({ name: "Test", run: "echo hi" })],
    }],
  });
  assertEquals(
    wf.toYamlString(),
    `name: test
on:
  push:
    branches-ignore:
      - dependabot/**
    tags-ignore:
      - nightly*
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("pull_request trigger with branchesIgnore", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {
      pull_request: {
        branchesIgnore: ["release/**"],
      },
    },
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step({ name: "Test", run: "echo hi" })],
    }],
  });
  assertEquals(
    wf.toYamlString(),
    `name: test
on:
  pull_request:
    branches-ignore:
      - release/**
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("reusable workflow job with uses and secrets inherit", () => {
  setup();
  const build = step({ name: "Build", run: "cargo build" });
  const wf = workflow({
    name: "CI",
    on: { push: { branches: ["main"] } },
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [build] },
      {
        id: "deploy",
        uses: "org/repo/.github/workflows/deploy.yml@main",
        with: { environment: "production" },
        secrets: "inherit",
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: CI
on:
  push:
    branches:
      - main
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: cargo build
  deploy:
    uses: org/repo/.github/workflows/deploy.yml@main
    with:
      environment: production
    secrets: inherit
`,
  );
});

Deno.test("reusable workflow job with object secrets", () => {
  setup();
  const wf = workflow({
    name: "CI",
    on: { push: { branches: ["main"] } },
    jobs: [
      {
        id: "deploy",
        uses: "org/repo/.github/workflows/deploy.yml@main",
        with: { environment: "production", version: 3 },
        secrets: {
          deploy_token: expr("secrets.DEPLOY_TOKEN"),
          api_key: expr("secrets.API_KEY"),
        },
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: CI
on:
  push:
    branches:
      - main
jobs:
  deploy:
    uses: org/repo/.github/workflows/deploy.yml@main
    with:
      environment: production
      version: 3
    secrets:
      deploy_token: '\${{ secrets.DEPLOY_TOKEN }}'
      api_key: '\${{ secrets.API_KEY }}'
`,
  );
});

Deno.test("reusable workflow job with needs and if", () => {
  setup();
  const buildStep = step({ name: "Build", run: "cargo build" });
  const buildJob = job("build", {
    runsOn: "ubuntu-latest",
    steps: [buildStep],
  });
  const wf = workflow({
    name: "CI",
    on: { push: { branches: ["main"] } },
    jobs: [
      buildJob,
      {
        id: "deploy",
        uses: "org/repo/.github/workflows/deploy.yml@main",
        needs: [buildJob],
        if: conditions.isTag(),
        secrets: "inherit",
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: CI
on:
  push:
    branches:
      - main
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: cargo build
  deploy:
    needs:
      - build
    if: 'startsWith(github.ref, ''refs/tags/'')'
    uses: org/repo/.github/workflows/deploy.yml@main
    secrets: inherit
`,
  );
});

// --- matrix exclude ---

Deno.test("matrix with exclude serializes correctly", () => {
  setup();
  const matrix = job.defineMatrix({
    os: ["linux", "macos", "windows"],
    node: [18, 20, 22],
    exclude: [
      { os: "macos", node: 18 },
    ],
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        strategy: { matrix },
        steps: [step({ name: "Build", run: "npm test" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os:
          - linux
          - macos
          - windows
        node:
          - 18
          - 20
          - 22
        exclude:
          - os: macos
            node: 18
    steps:
      - name: Build
        run: npm test
`,
  );
});

Deno.test("matrix exclude with include together", () => {
  setup();
  const matrix = job.defineMatrix({
    os: ["linux", "macos"],
    node: [18, 20],
    include: [
      { os: "linux", node: 22, experimental: true },
    ],
    exclude: [
      { os: "macos", node: 18 },
    ],
  });

  // include keys are available as expressions
  assertEquals(matrix.experimental.toString(), "${{ matrix.experimental }}");

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "build",
        runsOn: "ubuntu-latest",
        strategy: { matrix },
        steps: [step({ name: "Build", run: "npm test" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os:
          - linux
          - macos
        node:
          - 18
          - 20
        include:
          - os: linux
            node: 22
            experimental: true
        exclude:
          - os: macos
            node: 18
    steps:
      - name: Build
        run: npm test
`,
  );
});

Deno.test("exclude keys don't add new matrix expression keys", () => {
  setup();
  const matrix = job.defineMatrix({
    os: ["linux", "macos"],
    exclude: [
      { os: "macos" },
    ],
  });

  // os is available (from key-value array)
  assertEquals(matrix.os.toString(), "${{ matrix.os }}");

  // exclude doesn't create new expression keys — only "os" exists
  // (TypeScript also enforces this at compile time via ExtractMatrixKeys)
  const m = matrix as unknown as Record<string, unknown>;
  const keys = Object.keys(m).filter(
    (k) =>
      m[k] instanceof Object &&
      "expression" in (m[k] as Record<string, unknown>),
  );
  assertEquals(keys, ["os"]);
});

// --- type-safe permissions ---

Deno.test("object permissions serialize as map", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: { push: { branches: ["main"] } },
    permissions: {
      contents: "read",
      "pull-requests": "write",
      "id-token": "none",
    },
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "S", run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  push:
    branches:
      - main
permissions:
  contents: read
  pull-requests: write
  id-token: none
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: S
        run: echo hi
`,
  );
});

Deno.test("read-all permissions serialize as scalar string", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: { push: { branches: ["main"] } },
    permissions: "read-all",
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        steps: [step({ name: "S", run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  push:
    branches:
      - main
permissions: read-all
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: S
        run: echo hi
`,
  );
});

Deno.test("job-level permissions serialize correctly", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: { push: { branches: ["main"] } },
    jobs: [
      {
        id: "j",
        runsOn: "ubuntu-latest",
        permissions: { contents: "write", packages: "read" },
        steps: [step({ name: "S", run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  push:
    branches:
      - main
jobs:
  j:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      packages: read
    steps:
      - name: S
        run: echo hi
`,
  );
});

// --- artifact linking ---

Deno.test("upload step serializes correctly", () => {
  setup();
  const buildOutput = artifact("build-output");
  const upload = buildOutput.upload({ path: "dist/" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v7
        with:
          name: build-output
          path: dist/
`,
  );
});

Deno.test("upload step with custom retention days", () => {
  setup();
  const buildOutput = artifact("build-output");
  const upload = buildOutput.upload({ path: "dist/", retentionDays: 5 });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v7
        with:
          name: build-output
          path: dist/
          retention-days: 5
`,
  );
});

Deno.test("download in same job doesn't add needs", () => {
  setup();
  const buildOutput = artifact("build-output");
  const upload = buildOutput.upload({ path: "dist/" });
  const download = buildOutput.download({ dirPath: "dist/" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload, download] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v7
        with:
          name: build-output
          path: dist/
      - name: Download artifact build-output
        uses: actions/download-artifact@v8
        with:
          name: build-output
          path: dist/
`,
  );
});

Deno.test("download in different job auto-infers needs", () => {
  setup();
  const buildOutput = artifact("build-output");
  const upload = buildOutput.upload({ path: "dist/" });
  const download = buildOutput.download({ dirPath: "dist/" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload] },
      { id: "deploy", runsOn: "ubuntu-latest", steps: [download] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v7
        with:
          name: build-output
          path: dist/
  deploy:
    needs:
      - build
    runs-on: ubuntu-latest
    steps:
      - name: Download artifact build-output
        uses: actions/download-artifact@v8
        with:
          name: build-output
          path: dist/
`,
  );
});

Deno.test("artifact with custom version", () => {
  setup();
  const buildOutput = artifact("build-output", { version: "v3" });
  const upload = buildOutput.upload({ path: "dist/" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v3
        with:
          name: build-output
          path: dist/
`,
  );
});

Deno.test("upload retentionDays from ArtifactOptions", () => {
  setup();
  const buildOutput = artifact("build-output", { retentionDays: 7 });
  const upload = buildOutput.upload({ path: "dist/" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v7
        with:
          name: build-output
          path: dist/
          retention-days: 7
`,
  );
});

Deno.test("upload config retentionDays overrides ArtifactOptions", () => {
  setup();
  const buildOutput = artifact("build-output", { retentionDays: 7 });
  const upload = buildOutput.upload({ path: "dist/", retentionDays: 3 });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [upload] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact build-output
        uses: actions/upload-artifact@v7
        with:
          name: build-output
          path: dist/
          retention-days: 3
`,
  );
});

// --- services ---

Deno.test("single service serializes correctly", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        services: {
          postgres: {
            image: "postgres:15",
            env: { POSTGRES_PASSWORD: "test" },
            ports: ["5432:5432"],
            options: "--health-cmd pg_isready --health-interval 10s",
          },
        },
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: 'postgres:15'
        env:
          POSTGRES_PASSWORD: test
        ports:
          - '5432:5432'
        options: '--health-cmd pg_isready --health-interval 10s'
    steps:
      - name: Test
        run: npm test
`,
  );
});

Deno.test("multiple services", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        services: {
          postgres: {
            image: "postgres:15",
            ports: ["5432:5432"],
          },
          redis: {
            image: "redis:7",
            ports: ["6379:6379"],
          },
        },
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: 'postgres:15'
        ports:
          - '5432:5432'
      redis:
        image: 'redis:7'
        ports:
          - '6379:6379'
    steps:
      - name: Test
        run: npm test
`,
  );
});

Deno.test("service with credentials using ExpressionValue", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        services: {
          registry: {
            image: "ghcr.io/my-org/my-image:latest",
            credentials: {
              username: "bot",
              password: expr("secrets.GHCR_TOKEN"),
            },
          },
        },
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      registry:
        image: 'ghcr.io/my-org/my-image:latest'
        credentials:
          username: bot
          password: '\${{ secrets.GHCR_TOKEN }}'
    steps:
      - name: Test
        run: npm test
`,
  );
});

Deno.test("service env with ExpressionValue", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        services: {
          db: {
            image: "postgres:15",
            env: {
              POSTGRES_PASSWORD: expr("secrets.DB_PASSWORD"),
              POSTGRES_DB: "testdb",
            },
            volumes: ["data:/var/lib/postgresql/data"],
          },
        },
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      db:
        image: 'postgres:15'
        env:
          POSTGRES_PASSWORD: '\${{ secrets.DB_PASSWORD }}'
          POSTGRES_DB: testdb
        volumes:
          - 'data:/var/lib/postgresql/data'
    steps:
      - name: Test
        run: npm test
`,
  );
});

// --- container ---

Deno.test("container as string serializes correctly", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        container: "node:18",
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    container: 'node:18'
    steps:
      - name: Test
        run: npm test
`,
  );
});

Deno.test("container with full config serializes correctly", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        container: {
          image: "node:18",
          env: { NODE_ENV: "development" },
          ports: ["80"],
          volumes: ["my_docker_volume:/volume_mount"],
          options: "--cpus 1",
        },
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    container:
      image: 'node:18'
      env:
        NODE_ENV: development
      ports:
        - '80'
      volumes:
        - 'my_docker_volume:/volume_mount'
      options: '--cpus 1'
    steps:
      - name: Test
        run: npm test
`,
  );
});

Deno.test("container with credentials using ExpressionValue", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        container: {
          image: "ghcr.io/org/image:latest",
          credentials: {
            username: "user",
            password: expr("secrets.GITHUB_TOKEN"),
          },
        },
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    container:
      image: 'ghcr.io/org/image:latest'
      credentials:
        username: user
        password: '\${{ secrets.GITHUB_TOKEN }}'
    steps:
      - name: Test
        run: npm test
`,
  );
});

// --- workflow run-name ---

Deno.test("workflow run-name serializes correctly", () => {
  setup();
  const s = step({ name: "Deploy", run: "echo deploy" });

  const wf = workflow({
    name: "deploy",
    runName: "Deploy to ${{ github.event.inputs.environment }}",
    on: { workflow_dispatch: {} },
    jobs: [
      { id: "deploy", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: deploy
run-name: 'Deploy to \${{ github.event.inputs.environment }}'
on:
  workflow_dispatch: {}
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        run: echo deploy
`,
  );
});

// --- workflow-level defaults ---

Deno.test("workflow defaults serializes correctly", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    defaults: { run: { shell: "bash", workingDirectory: "./api" } },
    jobs: [
      { id: "test", runsOn: "ubuntu-latest", steps: [s] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
defaults:
  run:
    shell: bash
    working-directory: ./api
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: npm test
`,
  );
});

// --- job-level continue-on-error ---

Deno.test("steps job continue-on-error serializes correctly", () => {
  setup();
  const s = step({ name: "Test", run: "npm test" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "test",
        runsOn: "ubuntu-latest",
        continueOnError: true,
        steps: [s],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  test:
    runs-on: ubuntu-latest
    continue-on-error: true
    steps:
      - name: Test
        run: npm test
`,
  );
});

Deno.test("reusable job rejects continue-on-error at compile time and runtime", () => {
  setup();

  const _reusableConfig: ReusableJobConfig = {
    uses: "org/repo/.github/workflows/lint.yml@main",
    // @ts-expect-error GitHub Actions does not support continue-on-error on reusable workflow caller jobs
    continueOnError: true,
  };
  void _reusableConfig;

  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {},
        jobs: [
          {
            id: "lint",
            // @ts-expect-error reusable job in workflow({ jobs }) rejects continueOnError
            uses: "org/repo/.github/workflows/lint.yml@main",
            continueOnError: true,
          },
        ],
      }),
    Error,
    'Job "lint" calls a reusable workflow (`uses`), which does not support `continueOnError`.',
  );

  assertThrows(
    () =>
      job("lint", {
        // @ts-expect-error reusable job() rejects continueOnError
        uses: "org/repo/.github/workflows/lint.yml@main",
        continueOnError: true,
      }),
    Error,
    'Job "lint" calls a reusable workflow (`uses`), which does not support `continueOnError`.',
  );
});

// --- job() function and jobs config ---

Deno.test("jobs config with plain object", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const test = step({ name: "Test", run: "cargo test" }).dependsOn(checkout);

  const wf = workflow({
    name: "ci",
    on: { push: { branches: ["main"] } },
    jobs: [
      { id: "build", runsOn: "ubuntu-latest", steps: [test] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  push:
    branches:
      - main
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - name: Test
        run: cargo test
`,
  );
});

Deno.test("jobs config with job() instance", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const test = step({ name: "Test", run: "cargo test" }).dependsOn(checkout);

  const build = job("build", {
    runsOn: "ubuntu-latest",
    steps: [test],
  });

  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [build],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - name: Test
        run: cargo test
`,
  );
});

Deno.test("job() with outputs enables cross-job references", () => {
  setup();
  const checkStep = step({
    id: "check",
    name: "Check",
    run: "echo 'skip=true' >> $GITHUB_OUTPUT",
    outputs: ["skip"],
  });

  const preBuild = job("pre_build", {
    runsOn: "ubuntu-latest",
    steps: [checkStep],
    outputs: { skip: checkStep.outputs.skip },
  });

  const buildStep = step({ name: "Build", run: "make build" });

  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      preBuild,
      {
        id: "build",
        runsOn: "ubuntu-latest",
        if: preBuild.outputs.skip.notEquals("true"),
        steps: [buildStep],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  pre_build:
    runs-on: ubuntu-latest
    outputs:
      skip: '\${{ steps.check.outputs.skip }}'
    steps:
      - name: Check
        id: check
        run: echo 'skip=true' >> $GITHUB_OUTPUT
  build:
    needs:
      - pre_build
    if: needs.pre_build.outputs.skip != 'true'
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: make build
`,
  );
});

Deno.test("jobs config with reusable workflow", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "deploy",
        uses: "org/repo/.github/workflows/deploy.yml@main",
        with: { environment: "production" },
        secrets: "inherit",
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  deploy:
    uses: org/repo/.github/workflows/deploy.yml@main
    with:
      environment: production
    secrets: inherit
`,
  );
});

Deno.test("job() with step().if() condition", () => {
  setup();
  const s = step({ name: "Test", run: "echo hi" });

  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [s.if(conditions.isBranch("main"))],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        if: github.ref == 'refs/heads/main'
        run: echo hi
`,
  );
});

// --- array-based job ID resolution ---

Deno.test("toKebabCase converts name to kebab-case", () => {
  assertEquals(toKebabCase("Build & Test"), "build-test");
  assertEquals(toKebabCase("  Hello World  "), "hello-world");
  assertEquals(toKebabCase("CI/CD Pipeline"), "ci-cd-pipeline");
  assertEquals(toKebabCase("already-kebab"), "already-kebab");
  assertEquals(toKebabCase("UPPER CASE"), "upper-case");
});

Deno.test("job ID derived from name via kebab-case", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        name: "Build & Test",
        runsOn: "ubuntu-latest",
        steps: [step({ run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  build-test:
    name: Build & Test
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`,
  );
});

Deno.test("explicit id takes precedence over name", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [
      {
        id: "custom_id",
        name: "Build & Test",
        runsOn: "ubuntu-latest",
        steps: [step({ run: "echo hi" })],
      },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on: {}
jobs:
  custom_id:
    name: Build & Test
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`,
  );
});

Deno.test("resolveJobId throws when no id and no name", () => {
  assertThrows(
    () =>
      resolveJobId({
        runsOn: "ubuntu-latest",
        steps: [step({ run: "echo hi" })],
      }),
    Error,
    "must have either an `id` or a string `name`",
  );
});

Deno.test("duplicate job id in array throws", () => {
  setup();
  assertThrows(
    () =>
      workflow({
        name: "ci",
        on: {},
        jobs: [
          {
            id: "build",
            runsOn: "ubuntu-latest",
            steps: [step({ run: "echo a" })],
          },
          {
            id: "build",
            runsOn: "ubuntu-latest",
            steps: [step({ run: "echo b" })],
          },
        ],
      }),
    Error,
    'Duplicate job id: "build"',
  );
});

// --- comesAfter ---

Deno.test("comesAfter puts step after another", () => {
  setup();
  const setupDeno = step({
    uses: "denoland/setup-deno@v2",
    with: { "deno-version": "canary" },
  });
  const checkoutStep = step({ uses: "actions/checkout@v6" });
  const checkout = checkoutStep.comesAfter(setupDeno);
  const build = step({ name: "Build", run: "cargo build" }).dependsOn(checkout);
  const lint = step({ name: "Lint", run: "deno lint" }).dependsOn(
    setupDeno,
    checkout,
  );

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [build, lint] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: denoland/setup-deno@v2
        with:
          deno-version: canary
      - uses: actions/checkout@v6
      - name: Build
        run: cargo build
      - name: Lint
        run: deno lint
`,
  );
});

Deno.test("comesAfter between two independent steps", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });
  const c = step({ name: "C", run: "c" });

  // force A after C, despite passing order [a, b, c]
  const aRef = a.comesAfter(c);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [aRef, b, c] },
    ],
  });

  // B keeps its natural priority between A and C; A is forced after C
  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: B
        run: b
      - name: C
        run: c
      - name: A
        run: a
`,
  );
});

Deno.test("comesAfter does not pull in steps", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });

  // b.comesAfter(a) but only b is in the job — a should NOT be pulled in
  const bRef = b.comesAfter(a);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [bRef] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: B
        run: b
`,
  );
});

Deno.test("comesAfter conflict with dependsOn throws cycle error", () => {
  setup();
  const a = step({ name: "A" });
  const b = step({ name: "B" });

  // b depends on a (b after a), but a.comesAfter(b) means a must come after b
  const bRef = b.dependsOn(a);
  const aRef = a.comesAfter(bRef);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [aRef, bRef] },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "Cycle detected in step ordering: A → B → A",
  );
});

Deno.test("comesAfter mutual constraint throws cycle error", () => {
  setup();
  const a = step({ name: "A" });
  const b = step({ name: "B" });

  const aRef = a.comesAfter(b);
  const bRef = b.comesAfter(a);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [aRef, bRef] },
    ],
  });

  assertThrows(
    () => wf.toYamlString(),
    Error,
    "Cycle detected in step ordering: A → B → A",
  );
});

Deno.test("comesAfter does not affect condition propagation", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({
    name: "B",
    run: "b",
    if: expr("matrix.os").equals("linux"),
  });

  // b comes after a, but a should NOT inherit b's condition
  const bRef = b.comesAfter(a);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [a, bRef] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        if: matrix.os == 'linux'
        run: b
`,
  );
});

Deno.test("comesAfter compatible with dependsOn (same direction)", () => {
  setup();
  const a = step({ name: "A" });
  // redundant but compatible: b already comes after a via dependsOn
  const b = step({ name: "B" }).dependsOn(a).comesAfter(a);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [b] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
      - name: B
`,
  );
});

Deno.test("comesAfter on composite step applies to all children", () => {
  setup();
  const setup_ = step({ name: "Setup", run: "setup" });
  const group = step(
    { name: "Build A", run: "build-a" },
    { name: "Build B", run: "build-b" },
  ).comesAfter(setup_);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [setup_, group] },
    ],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        run: setup
      - name: Build A
        run: build-a
      - name: Build B
        run: build-b
`,
  );
});

Deno.test("same step with different .if() in different jobs stays independent", () => {
  setup();
  const shared = step({ name: "Shared", run: "shared" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      {
        id: "job1",
        runsOn: "ubuntu-latest",
        steps: [shared.if("github.ref == 'refs/heads/main'")],
      },
      {
        id: "job2",
        runsOn: "ubuntu-latest",
        steps: [shared.if("github.event_name == 'pull_request'")],
      },
    ],
  });

  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  job1:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main'
        run: shared
  job2:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.event_name == 'pull_request'
        run: shared
`,
  );
});

Deno.test("shared step in multiple conditional composites gets OR condition", () => {
  setup();
  const isTest = expr("matrix.job").equals("test");
  const isBench = expr("matrix.job").equals("bench");

  const cache = step({ name: "Cache", uses: "cache@v4" });
  const build = step({ name: "Build", run: "cargo build" }).dependsOn(cache);

  const testGroup = step(
    build,
    { name: "Run tests", run: "cargo test" },
  ).if(isTest);

  const benchGroup = step(
    build,
    { name: "Run bench", run: "cargo bench" },
  ).if(isBench);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [
      { id: "j", runsOn: "ubuntu-latest", steps: [testGroup, benchGroup] },
    ],
  });

  const yaml = wf.toYamlString();
  // build appears in both testGroup and benchGroup, so it should get the OR
  // of both conditions. cache is a dep of build, so it should also get OR.
  const parsed = parse(yaml) as Record<string, unknown>;
  const steps = (parsed as { jobs: { j: { steps: unknown[] } } }).jobs.j.steps;
  const cacheStep = (steps as Record<string, unknown>[]).find((s) =>
    s.name === "Cache"
  );
  const buildStep = (steps as Record<string, unknown>[]).find((s) =>
    s.name === "Build"
  );
  const testStep = (steps as Record<string, unknown>[]).find((s) =>
    s.name === "Run tests"
  );
  const benchStep = (steps as Record<string, unknown>[]).find((s) =>
    s.name === "Run bench"
  );

  // build and cache should have OR condition
  assertEquals(
    buildStep?.if,
    "matrix.job == 'test' || matrix.job == 'bench'",
  );
  assertEquals(
    cacheStep?.if,
    "matrix.job == 'test' || matrix.job == 'bench'",
  );
  // leaf steps keep their individual conditions
  assertEquals(testStep?.if, "matrix.job == 'test'");
  assertEquals(benchStep?.if, "matrix.job == 'bench'");
});

// --- step.dependsOn() / step.if() prefix builder API ---

Deno.test("step.dependsOn() puts dependency before step config", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const build = step.dependsOn(checkout)({
    name: "Build",
    run: "cargo build",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - name: Build
        run: cargo build
`,
  );
});

Deno.test("step.dependsOn() returns StepRef", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const build = step.dependsOn(checkout)({
    name: "Build",
    run: "cargo build",
  });
  assertEquals(build instanceof StepRef, true);
});

Deno.test("step.if() puts condition before step config", () => {
  setup();
  const s = step.if(isBranch("main"))({
    name: "Deploy",
    run: "deploy.sh",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [s],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        if: github.ref == 'refs/heads/main'
        run: deploy.sh
`,
  );
});

Deno.test("step.dependsOn().if() chains both before config", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const build = step.dependsOn(checkout).if(isBranch("main"))({
    name: "Build",
    run: "cargo build",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        if: github.ref == 'refs/heads/main'
      - name: Build
        if: github.ref == 'refs/heads/main'
        run: cargo build
`,
  );
});

Deno.test("step.if().dependsOn() order doesn't matter", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const build = step.if(isBranch("main")).dependsOn(checkout)({
    name: "Build",
    run: "cargo build",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        if: github.ref == 'refs/heads/main'
      - name: Build
        if: github.ref == 'refs/heads/main'
        run: cargo build
`,
  );
});

Deno.test("step.dependsOn() with composite steps", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const group = step.dependsOn(checkout)(
    { uses: "dsherret/rust-toolchain-file@v1" },
    { uses: "Swatinem/rust-cache@v2" },
  );

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [group],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v6
      - uses: dsherret/rust-toolchain-file@v1
      - uses: Swatinem/rust-cache@v2
`,
  );
});

Deno.test("step.dependsOn().if() with composite steps", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const group = step.dependsOn(checkout).if(conditions.isTag())(
    { name: "Build (Release)", run: "cargo build --release" },
    { name: "Build cross (Release)", run: "cross build --release" },
  );

  const build = step.dependsOn(group)({
    name: "Post-build",
    run: "echo done",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build],
    }],
  });

  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        if: 'startsWith(github.ref, ''refs/tags/'')'
      - name: Build (Release)
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: cargo build --release
      - name: Build cross (Release)
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: cross build --release
      - name: Post-build
        run: echo done
`,
  );
});

Deno.test("step.if() ANDs multiple conditions", () => {
  setup();
  const s = step.if(isBranch("main")).if(expr("matrix.os").equals("linux"))({
    name: "Deploy",
    run: "deploy.sh",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [s],
    }],
  });

  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        if: github.ref == 'refs/heads/main' && matrix.os == 'linux'
        run: deploy.sh
`,
  );
});

Deno.test("step.comesAfter() prefix form", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step.comesAfter(a)({ name: "B", run: "b" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [a, b],
    }],
  });

  const yaml = wf.toYamlString();
  // b should come after a
  const lines = yaml.split("\n");
  const aIdx = lines.findIndex((l) => l.includes("name: A"));
  const bIdx = lines.findIndex((l) => l.includes("name: B"));
  assertEquals(aIdx < bIdx, true);
});

Deno.test("step.dependsOn() with multiple deps", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });
  const c = step.dependsOn(a, b)({ name: "C", run: "c" });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [c],
    }],
  });

  const yaml = wf.toYamlString();
  // Both a and b should appear before c
  const lines = yaml.split("\n");
  const aIdx = lines.findIndex((l) => l.includes("name: A"));
  const bIdx = lines.findIndex((l) => l.includes("name: B"));
  const cIdx = lines.findIndex((l) => l.includes("name: C"));
  assertEquals(aIdx < cIdx, true);
  assertEquals(bIdx < cIdx, true);
});

Deno.test("prefix builder result can still chain .if() for per-usage condition", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const build = step.dependsOn(checkout)({
    name: "Build",
    run: "cargo build",
  });

  // Per-usage .if() on the StepRef returned by builder
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j1",
      runsOn: "ubuntu-latest",
      steps: [build.if(isBranch("main"))],
    }, {
      id: "j2",
      runsOn: "ubuntu-latest",
      steps: [build.if(conditions.isTag())],
    }],
  });

  const yaml = wf.toYamlString();
  // j1 should have branch condition, j2 should have tag condition
  const parsed = parse(yaml) as Record<string, unknown>;
  const jobs = parsed.jobs as Record<
    string,
    { steps: Array<Record<string, string>> }
  >;
  assertEquals(
    jobs.j1.steps[1].if,
    "github.ref == 'refs/heads/main'",
  );
  assertEquals(
    jobs.j2.steps[1].if,
    "startsWith(github.ref, 'refs/tags/')",
  );
});

Deno.test("prefix .if() ANDs with config.if instead of dropping it", () => {
  setup();
  const s = step.if(isBranch("main"))({
    name: "Deploy",
    run: "deploy.sh",
    if: expr("matrix.os").equals("linux"),
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [s],
    }],
  });

  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        if: github.ref == 'refs/heads/main' && matrix.os == 'linux'
        run: deploy.sh
`,
  );
});

Deno.test("prefix step.dependsOn() with config.if does not duplicate conditions on deps", () => {
  setup();
  const checkout = step({ uses: "actions/checkout@v6" });
  const conditional = step({
    name: "Setup",
    run: "setup.sh",
    if: "runner.os == 'Linux'",
  });
  // use prefix dependsOn where the step itself has a config.if
  const build = step.dependsOn(checkout, conditional)({
    name: "Build",
    run: "cargo build",
    if: "runner.os == 'Linux'",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build],
    }],
  });

  const yaml = wf.toYamlString();
  // the condition on dependencies should appear only once, not duplicated
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        if: runner.os == 'Linux'
      - name: Setup
        if: runner.os == 'Linux'
        run: setup.sh
      - name: Build
        if: runner.os == 'Linux'
        run: cargo build
`,
  );
});

// --- step builder wrapping single StepRef preserves condition/deps ---

Deno.test("step.if() wrapping a single StepRef preserves its condition", () => {
  setup();
  const checkout = step({ name: "Checkout", uses: "actions/checkout@v6" });
  const isNotTag = isTag().not();
  const isNotMain = isBranch("main").not();

  // create a composite with .if(), then wrap it in step.dependsOn()
  // the outer builder receives a single StepRef — its condition must not be lost
  const cacheSteps = step.if(isNotMain.and(isNotTag))(
    { name: "Restore cache", uses: "actions/cache/restore@v4" },
    { name: "Apply mtime", run: "mtime-cache" },
  );
  const build = step.dependsOn(checkout, cacheSteps)({
    name: "Build",
    run: "cargo build",
  });

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build],
    }],
  });

  const yaml = wf.toYamlString();
  // the cache steps should have the isNotMain && isNotTag condition
  const parsed = parse(yaml) as Record<string, unknown>;
  const steps = (parsed as { jobs: { j: { steps: unknown[] } } }).jobs.j.steps;
  const restoreCache = (steps as Record<string, string>[]).find(
    (s) => s.name === "Restore cache",
  );
  assertEquals(
    restoreCache?.if,
    "github.ref != 'refs/heads/main' && !startsWith(github.ref, 'refs/tags/')",
  );
});

Deno.test("step.dependsOn() wrapping a single StepRef preserves its dependencies", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" }).dependsOn(a);
  const c = step({ name: "C", run: "c" });

  // wrap b (which already depends on a) inside step.dependsOn(c)
  // b's dependency on a must be preserved
  const wrapped = step.dependsOn(c)(b);

  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [wrapped],
    }],
  });

  const yaml = wf.toYamlString();
  const lines = yaml.split("\n");
  const aIdx = lines.findIndex((l) => l.includes("name: A"));
  const bIdx = lines.findIndex((l) => l.includes("name: B"));
  const cIdx = lines.findIndex((l) => l.includes("name: C"));
  // a and c should both appear before b
  assertEquals(aIdx < bIdx, true);
  assertEquals(cIdx < bIdx, true);
});

// --- expr.defineObj ---

Deno.test("expr.defineObj: string values serialize inline in YAML", () => {
  setup();
  const m = expr.defineObj({ os: "linux" });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step({ name: "Test", run: "echo test", env: { OS: m.os } })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        env:
          OS: linux
        run: echo test
`,
  );
});

Deno.test("expr.defineObj: boolean condition usable in step.if()", () => {
  setup();
  const m = expr.defineObj({ skip: false });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step.if(m.skip.not())({ name: "Test", run: "echo test" })],
    }],
  });
  const yaml = wf.toYamlString();
  // !false simplifies to true → if line is omitted
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo test
`,
  );
});

Deno.test("expr.defineObj: mixed object end-to-end", () => {
  setup();
  const m = expr.defineObj({
    os: "linux",
    save_cache: true,
    runner: "ubuntu-latest",
  });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: m.runner.toString(),
      steps: [
        step.if(m.save_cache)({
          name: "Cache",
          run: "cache save",
          with: { os: m.os },
        }),
      ],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Cache
        with:
          os: linux
        run: cache save
`,
  );
});

// --- isAlwaysTrue omission tests ---

Deno.test("always-true condition (literal true) is omitted from step if", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step.if("true")({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("!false is omitted as always-true", () => {
  setup();
  const m = expr.defineObj({ skip: false });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step.if(m.skip.not())({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  // !false is always true, so if should be omitted
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("always() is NOT omitted even though semantically always-true", () => {
  setup();
  const build = step({ name: "Build", run: "cargo build" });
  const cleanup = step({
    name: "Cleanup",
    run: "rm -rf target",
    if: status.always(),
  }).dependsOn(build);
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [build, cleanup],
    }],
  });
  const yaml = wf.toYamlString();
  // always() must be serialized — it overrides the default success() check
  assertStringIncludes(yaml, "if: always()");
});

Deno.test("true && true is omitted as always-true", () => {
  setup();
  const m = expr.defineObj({ a: true, b: true });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [step.if(m.a.and(m.b))({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("step with always-false condition is omitted from output", () => {
  setup();
  const m = expr.defineObj({ os: "linux" });
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: "ubuntu-latest",
      steps: [
        step({ name: "Always", run: "echo always" }),
        step.if(m.os.equals("windows"))({
          name: "Windows only",
          run: "echo win",
        }),
        step({ name: "Also always", run: "echo also" }),
      ],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Always
        run: echo always
      - name: Also always
        run: echo also
`,
  );
});

// --- pin utilities ---

Deno.test("isCommitHash recognizes 40-char hex", () => {
  assertEquals(isCommitHash("a".repeat(40)), true);
  assertEquals(isCommitHash("abc123"), false);
  assertEquals(isCommitHash("v6"), false);
  assertEquals(isCommitHash("g".repeat(40)), false);
});

Deno.test("parseActionUses parses owner/repo@ref", () => {
  const result = parseActionUses("actions/checkout@v6");
  assertEquals(result, {
    owner: "actions",
    repo: "checkout",
    path: "",
    ref: "v6",
  });
});

Deno.test("parseActionUses parses owner/repo/path@ref", () => {
  const result = parseActionUses("actions/aws/cli@v1");
  assertEquals(result, {
    owner: "actions",
    repo: "aws",
    path: "cli",
    ref: "v1",
  });
});

Deno.test("parseActionUses returns undefined for local actions", () => {
  assertEquals(parseActionUses("./my-action"), undefined);
});

Deno.test("parseActionUses returns undefined for docker actions", () => {
  assertEquals(parseActionUses("docker://alpine:3"), undefined);
});

Deno.test("parseActionUses returns undefined when no @", () => {
  assertEquals(parseActionUses("actions/checkout"), undefined);
});

Deno.test("parsePinComments reads inline uses comments", () => {
  const hash = "a".repeat(40);
  const content = `jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${hash} # v6
      - uses: denoland/setup-deno@${"b".repeat(40)} # v2
`;
  assertEquals(parsePinComments(content), [
    { original: "actions/checkout@v6", pinned: hash },
    { original: "denoland/setup-deno@v2", pinned: "b".repeat(40) },
  ]);
});

Deno.test("parsePinComments reads legacy footer comments for back-compat", () => {
  const hash = "a".repeat(40);
  const content = `# this is a header
name: ci
# gagen:pin actions/checkout@v6 = ${hash}
# some other comment
`;
  assertEquals(parsePinComments(content), [
    { original: "actions/checkout@v6", pinned: hash },
  ]);
});

Deno.test("parsePinComments deduplicates inline and footer entries", () => {
  const hash = "a".repeat(40);
  const content = `jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${hash} # v6
# gagen:pin actions/checkout@v6 = ${hash}
`;
  assertEquals(parsePinComments(content), [
    { original: "actions/checkout@v6", pinned: hash },
  ]);
});

Deno.test("pinYamlContent resolves uses refs with mock resolver", () => {
  const yaml = `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - name: Setup
        uses: denoland/setup-deno@v2
      - run: echo hi
`;
  const fakeHash = "f".repeat(40);
  const resolve = () => fakeHash;
  const { content, pins } = pinYamlContent(yaml, resolve);

  assertStringIncludes(content, `uses: actions/checkout@${fakeHash} # v6`);
  assertStringIncludes(content, `uses: denoland/setup-deno@${fakeHash} # v2`);
  assertEquals(pins.length, 2);
  assertEquals(pins[0].original, "actions/checkout@v6");
  assertEquals(pins[0].pinned, fakeHash);
  assertEquals(pins[1].original, "denoland/setup-deno@v2");
});

Deno.test("pinYamlContent skips already-pinned SHA refs", () => {
  const existingHash = "a".repeat(40);
  const yaml = `jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${existingHash}
`;
  const resolve = () => {
    throw new Error("should not be called");
  };
  const { content, pins } = pinYamlContent(yaml, resolve);
  assertEquals(pins.length, 0);
  assertStringIncludes(content, `uses: actions/checkout@${existingHash}`);
});

Deno.test("writeOrLint migrates legacy footer pins to inline without resolving", () => {
  setup();
  const hash = "a".repeat(40);
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);
  const legacyContent = `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${hash}

# gagen:pin actions/checkout@v6 = ${hash}
`;
  Deno.writeTextFileSync(filePath, legacyContent);

  try {
    wf.writeOrLint({
      filePath,
      pinDeps: {
        resolve: () => {
          throw new Error("should not be called");
        },
      },
    });
    const migrated = Deno.readTextFileSync(filePath);
    assertStringIncludes(migrated, `uses: actions/checkout@${hash} # v6\n`);
    assertEquals(migrated.includes("# gagen:pin"), false);
  } finally {
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("pinYamlContent preserves pins on second run via inline comment", () => {
  const hash = "a".repeat(40);
  // simulate a file already written in the inline convention — no cache
  // needed, the ref is recovered from the inline comment
  const yaml = `jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${hash} # v6
`;
  const resolve = () => {
    throw new Error("should not be called");
  };
  const { content, pins } = pinYamlContent(yaml, resolve);
  assertEquals(pins, [{ original: "actions/checkout@v6", pinned: hash }]);
  assertStringIncludes(content, `uses: actions/checkout@${hash} # v6`);
});

Deno.test("pinYamlContent uses cache and still emits pins", () => {
  const hash = "b".repeat(40);
  const yaml = `jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
`;
  const cache: PinEntry[] = [{ original: "actions/checkout@v6", pinned: hash }];
  const resolve = () => {
    throw new Error("should not be called — cache should be used");
  };
  const { content, pins } = pinYamlContent(yaml, resolve, cache);
  assertStringIncludes(content, `uses: actions/checkout@${hash}`);
  assertEquals(pins.length, 1);
  assertEquals(pins[0].original, "actions/checkout@v6");
  assertEquals(pins[0].pinned, hash);
});

Deno.test("pinYamlContent deduplicates same action used twice", () => {
  const yaml = `jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
  b:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
`;
  let callCount = 0;
  const fakeHash = "c".repeat(40);
  const resolve = () => {
    callCount++;
    return fakeHash;
  };
  const { pins } = pinYamlContent(yaml, resolve);
  assertEquals(callCount, 1);
  assertEquals(pins.length, 1);
});

Deno.test("collectActionVersions groups unique versions across yaml files", () => {
  const yaml1 = `jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${"a".repeat(40)} # v6
      - uses: denoland/setup-deno@${"b".repeat(40)} # v2
`;
  const yaml2 = `jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${"a".repeat(40)} # v6
`;
  const { versions, conflicts } = collectActionVersions([yaml1, yaml2]);
  assertEquals(versions.get("actions/checkout"), "v6");
  assertEquals(versions.get("denoland/setup-deno"), "v2");
  assertEquals(conflicts.size, 0);
});

Deno.test("collectActionVersions reports conflicts when versions disagree", () => {
  const yaml1 = `jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${"a".repeat(40)} # v6
`;
  const yaml2 = `jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${"c".repeat(40)} # v7
`;
  const { versions, conflicts } = collectActionVersions([yaml1, yaml2]);
  assertEquals(versions.has("actions/checkout"), false);
  assertEquals(conflicts.get("actions/checkout")?.sort(), ["v6", "v7"]);
});

Deno.test("collectActionVersions handles actions/repo/path form", () => {
  const yaml = `jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/aws/cli@${"a".repeat(40)} # v1
`;
  const { versions } = collectActionVersions([yaml]);
  assertEquals(versions.get("actions/aws/cli"), "v1");
});

Deno.test("pullVersionsInSource rewrites double-quoted uses literals", () => {
  const source = `const checkout = step({ uses: "actions/checkout@v6" });
const deno = step({ uses: "denoland/setup-deno@v2" });`;
  const versions = new Map([
    ["actions/checkout", "v7"],
    ["denoland/setup-deno", "v2"],
  ]);
  const { content, changes } = pullVersionsInSource(source, versions);
  assertStringIncludes(content, `"actions/checkout@v7"`);
  assertStringIncludes(content, `"denoland/setup-deno@v2"`);
  assertEquals(changes, [{
    action: "actions/checkout",
    from: "v6",
    to: "v7",
  }]);
});

Deno.test("pullVersionsInSource rewrites single-quoted uses literals", () => {
  const source = `step({ uses: 'actions/checkout@v6' });`;
  const versions = new Map([["actions/checkout", "v7"]]);
  const { content, changes } = pullVersionsInSource(source, versions);
  assertStringIncludes(content, `'actions/checkout@v7'`);
  assertEquals(changes.length, 1);
});

Deno.test("pullVersionsInSource skips actions not in version map", () => {
  const source = `step({ uses: "actions/checkout@v6" });
step({ uses: "unlisted/action@v1" });`;
  const versions = new Map([["actions/checkout", "v7"]]);
  const { content, changes } = pullVersionsInSource(source, versions);
  assertStringIncludes(content, `"actions/checkout@v7"`);
  assertStringIncludes(content, `"unlisted/action@v1"`);
  assertEquals(changes.length, 1);
});

Deno.test("pullVersionsInSource is a no-op when versions already match", () => {
  const source = `step({ uses: "actions/checkout@v6" });`;
  const versions = new Map([["actions/checkout", "v6"]]);
  const { content, changes } = pullVersionsInSource(source, versions);
  assertEquals(content, source);
  assertEquals(changes.length, 0);
});

Deno.test("pullVersionsInSource leaves non-string uses references alone", () => {
  // template literals with substitutions and variable-based uses strings
  // aren't matched by the regex — documented limitation
  const source =
    "const ref = getRef(); step({ uses: `actions/checkout@${ref}` });";
  const versions = new Map([["actions/checkout", "v7"]]);
  const { content, changes } = pullVersionsInSource(source, versions);
  assertEquals(content, source);
  assertEquals(changes.length, 0);
});

Deno.test("unpinParsedYaml replaces hashes with original tags", () => {
  const hash = "d".repeat(40);
  const obj = {
    jobs: {
      build: {
        "runs-on": "ubuntu-latest",
        steps: [
          { uses: `actions/checkout@${hash}` },
          { run: "echo hi" },
        ],
      },
    },
  };
  const pins: PinEntry[] = [{ original: "actions/checkout@v6", pinned: hash }];
  unpinParsedYaml(obj, pins);
  assertEquals(
    (obj.jobs.build.steps[0] as Record<string, unknown>).uses,
    "actions/checkout@v6",
  );
});

Deno.test("unpinParsedYaml handles reusable workflow uses", () => {
  const hash = "e".repeat(40);
  const obj = {
    jobs: {
      deploy: {
        uses: `org/repo/.github/workflows/deploy.yml@${hash}`,
      },
    },
  };
  const pins: PinEntry[] = [{
    original: "org/repo/.github/workflows/deploy.yml@main",
    pinned: hash,
  }];
  unpinParsedYaml(obj, pins);
  assertEquals(
    (obj.jobs.deploy as Record<string, unknown>).uses,
    "org/repo/.github/workflows/deploy.yml@main",
  );
});

Deno.test("unpinParsedYaml restores uses nested inside a parallel block", () => {
  const hashA = "a".repeat(40);
  const hashB = "b".repeat(40);
  const obj = {
    jobs: {
      build: {
        "runs-on": "ubuntu-latest",
        steps: [
          {
            parallel: [
              { uses: `actions/checkout@${hashA}` },
              { uses: `actions/setup-node@${hashB}` },
            ],
          },
          { run: "npm test" },
        ],
      },
    },
  };
  const pins: PinEntry[] = [
    { original: "actions/checkout@v6", pinned: hashA },
    { original: "actions/setup-node@v4", pinned: hashB },
  ];
  unpinParsedYaml(obj, pins);
  const block = obj.jobs.build.steps[0] as {
    parallel: Record<string, unknown>[];
  };
  assertEquals(block.parallel[0].uses, "actions/checkout@v6");
  assertEquals(block.parallel[1].uses, "actions/setup-node@v4");
});

Deno.test("runsOn supports string array", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: ["self-hosted", "linux"],
      steps: [step({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on:
      - self-hosted
      - linux
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("runsOn supports object with group and labels", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: { group: "my-group", labels: ["self-hosted", "linux"] },
      steps: [step({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on:
      group: my-group
      labels:
        - self-hosted
        - linux
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("runsOn supports object with only group", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: { group: "my-group" },
      steps: [step({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on:
      group: my-group
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("runsOn supports object with string labels", () => {
  setup();
  const wf = workflow({
    name: "test",
    on: {},
    jobs: [{
      id: "j",
      runsOn: { labels: "self-hosted" },
      steps: [step({ name: "Test", run: "echo hi" })],
    }],
  });
  const yaml = wf.toYamlString();
  assertEquals(
    yaml,
    `name: test
on: {}
jobs:
  j:
    runs-on:
      labels: self-hosted
    steps:
      - name: Test
        run: echo hi
`,
  );
});

Deno.test("writeOrLint pins deps by default", () => {
  setup();
  const fakeHash = "f".repeat(40);
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  try {
    // write with explicit resolver, then lint without specifying pinDeps at all.
    // if pinDeps weren't the default, lint would fail because the file has
    // hashes while the generated yaml has tags.
    wf.writeOrLint({ filePath, pinDeps: { resolve: () => fakeHash } });

    const originalArgv = [...process.argv];
    process.argv.push("--lint");
    try {
      wf.writeOrLint({ filePath });
    } finally {
      process.argv.length = originalArgv.length;
    }
  } finally {
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint reuses cached pins on subsequent writes", () => {
  setup();
  const fakeHash = "c".repeat(40);
  let resolveCount = 0;
  const resolve = () => {
    resolveCount++;
    return fakeHash;
  };
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  try {
    // first write resolves
    wf.writeOrLint({ filePath, pinDeps: { resolve } });
    assertEquals(resolveCount, 1);

    // second write should reuse the cached pin — no new resolve call
    wf.writeOrLint({ filePath, pinDeps: { resolve } });
    assertEquals(resolveCount, 1);
  } finally {
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint --update-pins bypasses cache and re-resolves", () => {
  setup();
  const hash1 = "a".repeat(40);
  const hash2 = "b".repeat(40);
  let callCount = 0;
  const resolve = () => {
    callCount++;
    return callCount === 1 ? hash1 : hash2;
  };
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  try {
    // first write resolves to hash1
    wf.writeOrLint({ filePath, pinDeps: { resolve } });
    assertEquals(callCount, 1);
    assertStringIncludes(Deno.readTextFileSync(filePath), hash1);

    // second write with --update-pins should re-resolve to hash2
    process.argv.push("--update-pins");
    try {
      wf.writeOrLint({ filePath, pinDeps: { resolve } });
    } finally {
      process.argv.pop();
    }
    assertEquals(callCount, 2);
    const written = Deno.readTextFileSync(filePath);
    assertStringIncludes(written, hash2);
    assertEquals(written.includes(hash1), false);
  } finally {
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint pinDeps writes pinned output", () => {
  setup();
  const fakeHash = "a".repeat(40);
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  try {
    wf.writeOrLint({
      filePath,
      pinDeps: { resolve: () => fakeHash },
    });

    const written = Deno.readTextFileSync(filePath);
    assertStringIncludes(
      written,
      `uses: actions/checkout@${fakeHash} # v6`,
    );
    // should NOT contain the original tag in the uses ref position
    const lines = written.split("\n");
    const usesLine = lines.find((l) =>
      l.trimStart().startsWith("uses:") || l.includes("- uses:")
    );
    assertEquals(usesLine?.includes("@v6"), false);
  } finally {
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint pinDeps lint passes when tags match", () => {
  setup();
  const fakeHash = "b".repeat(40);
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  // write the pinned file
  wf.writeOrLint({
    filePath,
    pinDeps: { resolve: () => fakeHash },
  });

  const originalArgv = [...process.argv];
  process.argv.push("--lint");
  try {
    // lint should pass — the original tag (v6) matches
    wf.writeOrLint({ filePath, pinDeps: true });
  } finally {
    process.argv.length = originalArgv.length;
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint pinDeps lint passes even when hash differs", () => {
  setup();
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  // write with one hash
  wf.writeOrLint({
    filePath,
    pinDeps: { resolve: () => "a".repeat(40) },
  });

  // now the "real" resolution returns a different hash (tag was updated),
  // but lint doesn't re-resolve — it compares original tags, so it should pass
  const originalArgv = [...process.argv];
  process.argv.push("--lint");
  try {
    wf.writeOrLint({ filePath, pinDeps: true });
  } finally {
    process.argv.length = originalArgv.length;
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("writeOrLint pinDeps lint passes on legacy footer format", () => {
  setup();
  const hash = "a".repeat(40);
  const wf = workflow({
    name: "ci",
    on: {},
    jobs: [{
      id: "build",
      runsOn: "ubuntu-latest",
      steps: [step({ uses: "actions/checkout@v6" })],
    }],
  });

  const tmpDir = Deno.makeTempDirSync();
  const filePath = new URL(`file://${tmpDir}/ci.yml`);

  // hand-write a file in the legacy footer format (pre-inline-comment
  // convention). lint must still accept it so existing generated files
  // don't break until their next regeneration.
  const legacyContent = `name: ci
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${hash}

# gagen:pin actions/checkout@v6 = ${hash}
`;
  Deno.writeTextFileSync(filePath, legacyContent);

  const originalArgv = [...process.argv];
  process.argv.push("--lint");
  try {
    wf.writeOrLint({ filePath, pinDeps: true });
  } finally {
    process.argv.length = originalArgv.length;
    Deno.removeSync(tmpDir, { recursive: true });
  }
});

Deno.test("deprecated defineMatrix and defineExprObj still work", () => {
  const matrix = defineMatrix({ os: ["linux", "mac"] });
  assertEquals(matrix.os.expression, "matrix.os");
  const obj = defineExprObj({ name: "x", enabled: true });
  assertEquals(obj.name.toString(), "x");
  assertEquals(obj.enabled.toExpression(), "true");
});
