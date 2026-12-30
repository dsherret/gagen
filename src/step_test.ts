import * as internal from "./internal.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  action,
  artifact,
  conditions,
  expr,
  ExpressionValue,
  job,
  Step,
  step,
  type StepLike,
  StepRef,
  workflow,
} from "./mod.ts";
import { type Condition, fromJSON } from "./expression.ts";
import { matrixDefOf } from "./matrix.ts";
import { crossJobDepsOf, resetStepCounter, toCondition } from "./step.ts";

const { isBranch, isTag } = conditions;

// reset step counter between tests for deterministic ids
function setup() {
  resetStepCounter();
}

/** Builds a single-job workflow around the given steps and serializes it. */
function stepsYaml(steps: StepLike[]): string {
  return workflow({
    name: "test",
    on: {},
    jobs: [{ id: "j", runsOn: "ubuntu-latest", steps }],
  }).toYamlString();
}

// --- plain config objects keep their identity ---

Deno.test("a config object reused as a dependency is not duplicated", () => {
  setup();
  const checkout = { name: "Checkout", run: "checkout" };

  assertEquals(
    stepsYaml([checkout, step.dependsOn(checkout)({ name: "B", run: "b" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        run: checkout
      - name: B
        run: b
`,
  );
});

Deno.test("comesAfter targeting a config object adds the ordering edge", () => {
  setup();
  const first = { name: "First", run: "first" };

  assertEquals(
    stepsYaml([
      step.comesAfter(first)({ name: "Second", run: "second" }),
      first,
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: First
        run: first
      - name: Second
        run: second
`,
  );
});

Deno.test("a config object shared by two conditional groups gets the OR condition", () => {
  setup();
  const shared = { name: "Shared", run: "shared" };

  assertEquals(
    stepsYaml([
      step.if(isBranch("main"))(shared, { name: "A", run: "a" }),
      step.if(isBranch("dev"))(shared, { name: "B", run: "b" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main' || github.ref == 'refs/heads/dev'
        run: shared
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref == 'refs/heads/dev'
        run: b
`,
  );
});

Deno.test("step() returns the same Step for the same config object", () => {
  setup();
  const config = { name: "A", run: "a" };
  assertEquals(step(config), step(config));
  // distinct objects with equal contents stay distinct steps
  assertEquals(
    step({ name: "A", run: "a" }) === step({ name: "A", run: "a" }),
    false,
  );
});

Deno.test("a config object wrapped by step() is the same step listed in steps", () => {
  setup();
  const server = { id: "server", run: "serve", background: true };

  // step(server) must resolve to the step already contributed by `server`
  // itself, otherwise the background step is emitted twice
  assertEquals(
    stepsYaml([server, step.waitFor(step(server))]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: serve
        background: true
      - wait: server
`,
  );
});

Deno.test("a step built with new Step() claims its config object", () => {
  setup();
  const checkout = { name: "Checkout", run: "checkout" };
  const built = new Step(checkout);

  // the public constructor must populate the same memo table as step(), or
  // referring to the config elsewhere creates a second, duplicate step
  assertEquals(step(checkout), built);
  assertEquals(
    stepsYaml([built, step.dependsOn(checkout)({ name: "B", run: "b" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        run: checkout
      - name: B
        run: b
`,
  );
});

// --- dependency graph resolution ---

Deno.test("a transitive chain is ordered from the deepest dependency", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step.dependsOn(a)({ name: "B", run: "b" });
  const c = step.dependsOn(b)({ name: "C", run: "c" });
  const d = step.dependsOn(c)({ name: "D", run: "d" });

  assertEquals(
    stepsYaml([d]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
      - name: C
        run: c
      - name: D
        run: d
`,
  );
});

Deno.test("a two-level diamond emits each shared dependency once", () => {
  setup();
  const root = step({ name: "Root", run: "root" });
  const left = step.dependsOn(root)({ name: "Left", run: "left" });
  const right = step.dependsOn(root)({ name: "Right", run: "right" });
  const mid = step.dependsOn(left, right)({ name: "Mid", run: "mid" });
  const topLeft = step.dependsOn(mid)({ name: "TopLeft", run: "tl" });
  const topRight = step.dependsOn(mid)({ name: "TopRight", run: "tr" });

  assertEquals(
    stepsYaml([step.dependsOn(topLeft, topRight)({ name: "End", run: "end" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Root
        run: root
      - name: Left
        run: left
      - name: Right
        run: right
      - name: Mid
        run: mid
      - name: TopLeft
        run: tl
      - name: TopRight
        run: tr
      - name: End
        run: end
`,
  );
});

Deno.test("a three-step cycle reports the full path", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });
  const c = step({ name: "C", run: "c" });

  const error = assertThrows(
    () =>
      stepsYaml([
        step.dependsOn(c)(a),
        step.dependsOn(a)(b),
        step.dependsOn(b)(c),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  // every member of the cycle is named, and the path is closed
  for (const name of ["A", "B", "C"]) {
    assertStringIncludes(error.message, name);
  }
  const path = error.message.split(": ")[1].split(" → ");
  assertEquals(path[0], path[path.length - 1]);
});

Deno.test("dependsOn is order independent for independent branches", () => {
  setup();
  const shared = step({ name: "Shared", run: "s" });
  const a = step.dependsOn(shared)({ name: "A", run: "a" });
  const b = step.dependsOn(shared)({ name: "B", run: "b" });

  // listing B first puts B (and the shared dep) before A
  assertEquals(
    stepsYaml([b, a]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: s
      - name: B
        run: b
      - name: A
        run: a
`,
  );
});

// --- condition propagation ---

Deno.test("three differing dependents OR onto a shared dependency", () => {
  setup();
  const shared = step({ name: "Shared", run: "s" });

  assertEquals(
    stepsYaml([
      step.dependsOn(shared).if(isBranch("a"))({ name: "A", run: "a" }),
      step.dependsOn(shared).if(isBranch("b"))({ name: "B", run: "b" }),
      step.dependsOn(shared).if(isBranch("c"))({ name: "C", run: "c" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/a' || github.ref == 'refs/heads/b' || github.ref == 'refs/heads/c'
        run: s
      - name: A
        if: github.ref == 'refs/heads/a'
        run: a
      - name: B
        if: github.ref == 'refs/heads/b'
        run: b
      - name: C
        if: github.ref == 'refs/heads/c'
        run: c
`,
  );
});

Deno.test("an unconditional dependent leaves the shared dep unconditional either way", () => {
  // an unconditional dependent dominates, whichever order the dependents are
  // encountered in — the shared step must run for it regardless of the branch
  const buildYaml = (unconditionalFirst: boolean) => {
    setup();
    const shared = step({ name: "Shared", run: "s" });
    const conditional = step.dependsOn(shared).if(isBranch("main"))({
      name: "A",
      run: "a",
    });
    const unconditional = step.dependsOn(shared)({ name: "B", run: "b" });
    return stepsYaml(
      unconditionalFirst
        ? [unconditional, conditional]
        : [conditional, unconditional],
    );
  };

  assertEquals(
    buildYaml(false),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: s
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        run: b
`,
  );
  assertEquals(
    buildYaml(true),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: s
      - name: B
        run: b
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
`,
  );
});

Deno.test("a condition propagates through a transitive dependency chain", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step.dependsOn(a)({ name: "B", run: "b" });

  assertEquals(
    stepsYaml([
      step.dependsOn(b).if(isBranch("main"))({ name: "C", run: "c" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref == 'refs/heads/main'
        run: b
      - name: C
        if: github.ref == 'refs/heads/main'
        run: c
`,
  );
});

Deno.test("complementary dependent conditions cancel out on the shared dep", () => {
  setup();
  const shared = step({ name: "Shared", run: "s" });

  assertEquals(
    stepsYaml([
      step.dependsOn(shared).if(isBranch("main"))({ name: "A", run: "a" }),
      step.dependsOn(shared).if(isBranch("main").not())({
        name: "B",
        run: "b",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: s
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref != 'refs/heads/main'
        run: b
`,
  );
});

Deno.test("non-complementary compound conditions are not collapsed to unconditional", () => {
  setup();
  const os = expr("matrix.os");
  const arch = expr("matrix.arch");
  const skip = expr("matrix.skip");
  const msg = expr("matrix.msg");

  // negated ORs differing in one nested comparison are both false when skip == 'true'
  const shared1 = step({ name: "Shared1", run: "s1" });
  assertEquals(
    stepsYaml([
      step.dependsOn(shared1).if(
        os.equals("linux").or(skip.equals("true")).not(),
      )({
        name: "A",
        run: "a",
      }),
      step.dependsOn(shared1).if(
        os.notEquals("linux").or(skip.equals("true")).not(),
      )({ name: "B", run: "b" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared1
        if: '!(matrix.os == ''linux'' || matrix.skip == ''true'') || !(matrix.os != ''linux'' || matrix.skip == ''true'')'
        run: s1
      - name: A
        if: '!(matrix.os == ''linux'' || matrix.skip == ''true'')'
        run: a
      - name: B
        if: '!(matrix.os != ''linux'' || matrix.skip == ''true'')'
        run: b
`,
  );

  // ORs of ANDs differing in one nested comparison are both false when arch != 'x64' && skip != 'true'
  const shared2 = step({ name: "Shared2", run: "s2" });
  assertEquals(
    stepsYaml([
      step.dependsOn(shared2).if(
        os.equals("linux").and(arch.equals("x64")).or(skip.equals("true")),
      )({ name: "A", run: "a" }),
      step.dependsOn(shared2).if(
        os.notEquals("linux").and(arch.equals("x64")).or(skip.equals("true")),
      )({ name: "B", run: "b" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared2
        if: matrix.arch == 'x64' || matrix.skip == 'true'
        run: s2
      - name: A
        if: (matrix.os == 'linux' && matrix.arch == 'x64') || matrix.skip == 'true'
        run: a
      - name: B
        if: (matrix.os != 'linux' && matrix.arch == 'x64') || matrix.skip == 'true'
        run: b
`,
  );

  // string literals containing " == " vs " != " are not complements
  const shared3 = step({ name: "Shared3", run: "s3" });
  assertEquals(
    stepsYaml([
      step.dependsOn(shared3).if(msg.contains("a == b"))({
        name: "A",
        run: "a",
      }),
      step.dependsOn(shared3).if(msg.contains("a != b"))({
        name: "B",
        run: "b",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared3
        if: 'contains(matrix.msg, ''a == b'') || contains(matrix.msg, ''a != b'')'
        run: s3
      - name: A
        if: 'contains(matrix.msg, ''a == b'')'
        run: a
      - name: B
        if: 'contains(matrix.msg, ''a != b'')'
        run: b
`,
  );

  // raw "!a && b" vs "a && b" are not complements (! binds tighter than &&)
  const shared4 = step({ name: "Shared4", run: "s4" });
  assertEquals(
    stepsYaml([
      step.dependsOn(shared4).if("!matrix.a && matrix.b")({
        name: "A",
        run: "a",
      }),
      step.dependsOn(shared4).if("matrix.a && matrix.b")({
        name: "B",
        run: "b",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared4
        if: (!matrix.a && matrix.b) || (matrix.a && matrix.b)
        run: s4
      - name: A
        if: '!matrix.a && matrix.b'
        run: a
      - name: B
        if: matrix.a && matrix.b
        run: b
`,
  );
});

Deno.test("shared dependency preserves status check functions across simplification", () => {
  setup();
  const shared = step({ name: "Shared", run: "s" });
  const shared2 = step({ name: "Shared2", run: "s2" });
  const shared3 = step({ name: "Shared3", run: "s3" });

  assertEquals(
    stepsYaml([
      step.dependsOn(shared).if(conditions.status.failure())({
        name: "OnFail",
        run: "f",
      }),
      step.dependsOn(shared).if(conditions.status.failure().not())({
        name: "OnNotFail",
        run: "nf",
      }),
      step.dependsOn(shared2).if(
        conditions.status.failure().and(isBranch("main")),
      )({ name: "FailMain", run: "fm" }),
      step.dependsOn(shared2).if(
        conditions.status.failure().not().and(isBranch("main")),
      )({ name: "NotFailMain", run: "nfm" }),
      step.dependsOn(shared3).if(isBranch("main"))({
        name: "Main",
        run: "m",
      }),
      step.dependsOn(shared3).if(
        conditions.status.always().and(isBranch("main")),
      )({ name: "AlwaysMain", run: "am" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: always()
        run: s
      - name: OnFail
        if: failure()
        run: f
      - name: OnNotFail
        if: '!failure()'
        run: nf
      - name: Shared2
        if: always() && github.ref == 'refs/heads/main'
        run: s2
      - name: FailMain
        if: failure() && github.ref == 'refs/heads/main'
        run: fm
      - name: NotFailMain
        if: '!failure() && github.ref == ''refs/heads/main'''
        run: nfm
      - name: Shared3
        if: always() && github.ref == 'refs/heads/main'
        run: s3
      - name: Main
        if: github.ref == 'refs/heads/main'
        run: m
      - name: AlwaysMain
        if: always() && github.ref == 'refs/heads/main'
        run: am
`,
  );
});

Deno.test("ExpressionValue in if pulls in and orders its source step", () => {
  setup();
  const check = step({
    id: "check",
    name: "Check",
    run: "echo run=true >> $GITHUB_OUTPUT",
    outputs: ["run"],
  });
  const deploy = step({
    name: "Deploy",
    if: fromJSON(check.outputs.run),
    run: "echo deploy",
  });

  // pulled in automatically when unlisted
  assertEquals(
    stepsYaml([deploy]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: Deploy
        if: fromJSON(steps.check.outputs.run)
        run: echo deploy
`,
  );

  // ordered before consumer even when listed after it, including StepRef context
  const refDeploy = step.if(check.outputs.run)({
    name: "RefDeploy",
    run: "echo ref",
  });
  assertEquals(
    stepsYaml([refDeploy, check]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: RefDeploy
        if: steps.check.outputs.run
        run: echo ref
`,
  );

  // rejected inside a parallel block
  assertThrows(
    () => stepsYaml([step.parallel(check, deploy)]),
    Error,
    "Steps in a parallel group cannot depend on each other: Check → Deploy",
  );
});

Deno.test("complement elimination preserves always() when a third term has a status check", () => {
  setup();
  const shared = step({ name: "Shared", run: "s" });

  assertEquals(
    stepsYaml([
      step.dependsOn(shared).if(isBranch("main"))({ name: "A", run: "a" }),
      step.dependsOn(shared).if(isBranch("main").not())({
        name: "B",
        run: "b",
      }),
      step.dependsOn(shared).if(conditions.status.failure())({
        name: "C",
        run: "c",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: success() || failure()
        run: s
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref != 'refs/heads/main'
        run: b
      - name: C
        if: failure()
        run: c
`,
  );
});

Deno.test("step-output condition with status check propagates always() to dependencies", () => {
  setup();
  const check = step({
    id: "check",
    name: "Check",
    run: "echo run=true >> $GITHUB_OUTPUT",
    outputs: ["run"],
  });
  const prep = step({ name: "Prep", run: "prep" });
  const cleanup = step.dependsOn(prep).if(
    conditions.status.always().and(check.outputs.run.equals("true")),
  )({ name: "Cleanup", run: "cleanup" });

  assertEquals(
    stepsYaml([check, cleanup]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: Prep
        if: always()
        run: prep
      - name: Cleanup
        if: always() && steps.check.outputs.run == 'true'
        run: cleanup
`,
  );

  // a sibling dependent gated on a non-status step output does not erase always()
  // (regardless of declaration order)
  const deploy = step.dependsOn(prep).if(check.outputs.run.equals("true"))({
    name: "Deploy",
    run: "deploy",
  });
  assertEquals(
    stepsYaml([check, cleanup, deploy]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: Prep
        if: always()
        run: prep
      - name: Cleanup
        if: always() && steps.check.outputs.run == 'true'
        run: cleanup
      - name: Deploy
        if: steps.check.outputs.run == 'true'
        run: deploy
`,
  );
  assertEquals(
    stepsYaml([check, deploy, cleanup]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: Prep
        if: always()
        run: prep
      - name: Deploy
        if: steps.check.outputs.run == 'true'
        run: deploy
      - name: Cleanup
        if: always() && steps.check.outputs.run == 'true'
        run: cleanup
`,
  );

  // composite grouping a step-output dependent and status-check dependent also keeps always()
  const grouped = step.dependsOn(prep)(
    step.if(conditions.status.always().and(check.outputs.run.equals("true")))({
      name: "Cleanup",
      run: "cleanup",
    }),
    step.if(check.outputs.run.equals("true"))({
      name: "Deploy",
      run: "deploy",
    }),
  );
  assertEquals(
    stepsYaml([check, grouped]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: Prep
        if: always()
        run: prep
      - name: Cleanup
        if: always() && steps.check.outputs.run == 'true'
        run: cleanup
      - name: Deploy
        if: steps.check.outputs.run == 'true'
        run: deploy
`,
  );

  // conditional composite with an unconditional member alongside a status-check member
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(check.outputs.run.equals("true"))(
        { name: "A", run: "a" },
        step.if(conditions.status.failure())({ name: "B", run: "b" }),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo run=true >> $GITHUB_OUTPUT
      - name: Prep
        if: success() || failure()
        run: prep
      - name: A
        if: steps.check.outputs.run == 'true'
        run: a
      - name: B
        if: steps.check.outputs.run == 'true' && failure()
        run: b
`,
  );
});

Deno.test("step-output condition propagation preserves non-step AND terms and exact status checks", () => {
  setup();
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const prep = step({ name: "Prep", run: "prep" });

  // outer step.if(isTag()) guard survives on dependency alongside step-output condition
  const publish = step.dependsOn(prep).if(check.outputs.ok.equals("true"))({
    name: "Publish",
    run: "publish",
  });
  assertEquals(
    stepsYaml([step.if(isTag())(check, publish)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: prep
      - name: Publish
        if: 'startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'''
        run: publish
`,
  );

  // status.success() ANDed with a step output stays success() instead of widening to always()
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        conditions.status.success().and(check.outputs.ok.equals("true")),
      )({ name: "Deploy", run: "deploy" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        if: success()
        run: prep
      - name: Deploy
        if: success() && steps.check.outputs.ok == 'true'
        run: deploy
`,
  );

  // status.failure() && isTag() && step output keeps failure() && isTag()
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        conditions.status.failure().and(isTag()).and(
          check.outputs.ok.equals("true"),
        ),
      )({ name: "Rollback", run: "rollback" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        if: 'failure() && startsWith(github.ref, ''refs/tags/'')'
        run: prep
      - name: Rollback
        if: 'failure() && startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'''
        run: rollback
`,
  );

  // status check inside an OR with a step output ANDed with isTag() widens the
  // OR term to always() while keeping isTag()
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        isTag().and(
          conditions.status.failure().or(check.outputs.ok.equals("true")),
        ),
      )({ name: "Notify", run: "notify" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        if: 'always() && startsWith(github.ref, ''refs/tags/'')'
        run: prep
      - name: Notify
        if: 'startsWith(github.ref, ''refs/tags/'') && (failure() || steps.check.outputs.ok == ''true'')'
        run: notify
`,
  );

  // negated compound with step output is not split — stays ungated on Prep
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        isTag().and(check.outputs.ok.equals("true")).not(),
      )({ name: "Fallback", run: "fallback" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        run: prep
      - name: Fallback
        if: '!(startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'')'
        run: fallback
`,
  );

  // when a surviving term already carries a status check, dropping a status-check
  // step-output term does not needlessly prepend always()
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        conditions.status.failure().and(
          conditions.status.always().or(check.outputs.ok.equals("true")),
        ),
      )({ name: "OnFail", run: "onfail" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        if: failure()
        run: prep
      - name: OnFail
        if: failure() && (always() || steps.check.outputs.ok == 'true')
        run: onfail
`,
  );

  // composite under outer isTag() && step output keeps isTag() and member status check
  assertEquals(
    stepsYaml([
      check,
      step.dependsOn(prep).if(isTag().and(check.outputs.ok.equals("true")))(
        { name: "A", run: "a" },
        step.if(conditions.status.failure())({ name: "B", run: "b" }),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Prep
        if: 'startsWith(github.ref, ''refs/tags/'') && (success() || failure())'
        run: prep
      - name: A
        if: 'startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'''
        run: a
      - name: B
        if: 'startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'' && failure()'
        run: b
`,
  );

  // wrapper-only Step source alongside another child Step source falls back to
  // widening instead of leaking the unattributed step-output term onto Prep
  const other = step({
    id: "other",
    name: "Other",
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const untypedStep = isTag().and(
    expr("steps.check.outputs.ok").equals("true"),
  );
  const rawNegatedStep = new ExpressionValue(untypedStep.toExpression(), check)
    .not();
  const wrapperStep = untypedStep.not().and(rawNegatedStep).not();
  assertEquals(
    stepsYaml([
      check,
      other,
      step.dependsOn(prep).if(wrapperStep.and(other.outputs.v.equals("1")))({
        name: "UseBoth",
        run: "useboth",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Other
        id: other
        run: echo v=1 >> $GITHUB_OUTPUT
      - name: Prep
        run: prep
      - name: UseBoth
        if: 'startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'' && steps.other.outputs.v == ''1'''
        run: useboth
`,
  );

  // wrapper-only Job source survives when a sibling child Step term is stripped
  const producer = job("build", {
    runsOn: "ubuntu-latest",
    steps: [
      step({
        id: "out",
        run: "echo ok=true >> $GITHUB_OUTPUT",
        outputs: ["ok"],
      }),
    ],
    outputs: { ok: expr("steps.out.outputs.ok") },
  });
  const untypedJob = isTag().and(expr("needs.build.outputs.ok").equals("true"));
  const rawNegatedJob = new ExpressionValue(
    untypedJob.toExpression(),
    producer,
  ).not();
  const wrapperJob = untypedJob.not().and(rawNegatedJob).not();
  const consumer = step({ name: "Consumer", run: "consume" });
  const wfWithWrapperJob = workflow({
    name: "test",
    on: {},
    jobs: [
      producer,
      job("deploy", {
        runsOn: "ubuntu-latest",
        steps: [
          other,
          step.dependsOn(prep).if(wrapperJob.and(other.outputs.v.equals("1")))(
            consumer,
          ),
          // unconditional encounter clears consumer's own if, so deploy's needs
          // depends solely on prep retaining the wrapper-only Job source
          consumer,
        ],
      }),
    ],
  });
  assertStringIncludes(
    wfWithWrapperJob.toYamlString(),
    "needs:\n      - build",
  );
});

Deno.test("condition-source dependencies inherit consumer conditions and status checks", () => {
  setup();
  const os = expr("matrix.os");
  const setupStep = step({ name: "Setup", run: "echo setup" });
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });

  // shared step pulled conditionally via dependsOn and also referenced via output
  // widens both the source step and its transitive deps regardless of list order
  const macOnly = step.dependsOn(check.dependsOn(setupStep)).if(
    os.equals("macos"),
  )({
    name: "Mac task",
    run: "echo mac",
  });
  const linuxChecked = step.if(os.equals("linux"))({
    name: "Linux checked",
    if: check.outputs.ok.equals("true"),
    run: "echo linux",
  });
  assertEquals(
    stepsYaml([macOnly, linuxChecked]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        if: matrix.os == 'macos' || matrix.os == 'linux'
        run: echo setup
      - name: Check
        id: check
        if: matrix.os == 'macos' || matrix.os == 'linux'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Mac task
        if: matrix.os == 'macos'
        run: echo mac
      - name: Linux checked
        if: matrix.os == 'linux' && steps.check.outputs.ok == 'true'
        run: echo linux
`,
  );
  assertEquals(
    stepsYaml([linuxChecked, macOnly]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        if: matrix.os == 'macos' || matrix.os == 'linux'
        run: echo setup
      - name: Check
        id: check
        if: matrix.os == 'macos' || matrix.os == 'linux'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Linux checked
        if: matrix.os == 'linux' && steps.check.outputs.ok == 'true'
        run: echo linux
      - name: Mac task
        if: matrix.os == 'macos'
        run: echo mac
`,
  );

  // status check propagates to an automatically pulled-in condition source
  const cleanup = step({
    name: "Cleanup",
    if: conditions.status.always().and(check.outputs.ok.equals("true")),
    run: "echo cleanup",
  });
  assertEquals(
    stepsYaml([cleanup]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: always()
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Cleanup
        if: always() && steps.check.outputs.ok == 'true'
        run: echo cleanup
`,
  );

  // sibling consumer without a status check does not erase always() in either order
  const deploy = step({
    name: "Deploy",
    if: check.outputs.ok.equals("true"),
    run: "echo deploy",
  });
  assertEquals(
    stepsYaml([cleanup, deploy]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: always()
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Cleanup
        if: always() && steps.check.outputs.ok == 'true'
        run: echo cleanup
      - name: Deploy
        if: steps.check.outputs.ok == 'true'
        run: echo deploy
`,
  );
  assertEquals(
    stepsYaml([deploy, cleanup]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: always()
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Deploy
        if: steps.check.outputs.ok == 'true'
        run: echo deploy
      - name: Cleanup
        if: always() && steps.check.outputs.ok == 'true'
        run: echo cleanup
`,
  );

  // transitive propagation carries config.if guards down source step's deps
  const arch = expr("matrix.arch");
  const guardedCheck = step({
    id: "gcheck",
    name: "Guarded check",
    if: arch.equals("x64"),
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const macGuarded = step.dependsOn(guardedCheck.dependsOn(setupStep)).if(
    os.equals("macos"),
  )({ name: "Mac guarded", run: "echo mac" });
  const linuxGuarded = step.if(os.equals("linux"))({
    name: "Linux guarded",
    if: guardedCheck.outputs.ok.equals("true"),
    run: "echo linux",
  });
  assertEquals(
    stepsYaml([macGuarded, linuxGuarded]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        if: matrix.arch == 'x64' && (matrix.os == 'macos' || matrix.os == 'linux')
        run: echo setup
      - name: Guarded check
        id: gcheck
        if: (matrix.os == 'macos' || matrix.os == 'linux') && matrix.arch == 'x64'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Mac guarded
        if: matrix.os == 'macos'
        run: echo mac
      - name: Linux guarded
        if: matrix.os == 'linux' && steps.gcheck.outputs.ok == 'true'
        run: echo linux
`,
  );

  // transitive condition-source propagation is order-independent
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("2");
  const a = step({
    id: "a",
    name: "A",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const b = step({
    id: "b",
    name: "B",
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const bRef = step.if(x).if(a.outputs.ok.equals("true"))(b);
  const c = step.if(y)({
    name: "C",
    if: b.outputs.v.equals("1"),
    run: "echo c",
  });
  assertEquals(
    stepsYaml([bRef, c]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        id: a
        if: matrix.x == '1' || matrix.y == '2'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: B
        id: b
        if: (matrix.x == '1' && steps.a.outputs.ok == 'true') || matrix.y == '2'
        run: echo v=1 >> $GITHUB_OUTPUT
      - name: C
        if: matrix.y == '2' && steps.b.outputs.v == '1'
        run: echo c
`,
  );
  assertEquals(
    stepsYaml([c, bRef]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        id: a
        if: matrix.x == '1' || matrix.y == '2'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: B
        id: b
        if: (matrix.x == '1' && steps.a.outputs.ok == 'true') || matrix.y == '2'
        run: echo v=1 >> $GITHUB_OUTPUT
      - name: C
        if: matrix.y == '2' && steps.b.outputs.v == '1'
        run: echo c
`,
  );

  // when an outer consumer widens B to unconditional, B's simplified-away
  // condition source A is not emitted regardless of list order
  const bGated = step.if(a.outputs.ok.equals("true"))(b);
  const cUncond = step({
    name: "C",
    if: b.outputs.v.equals("1"),
    run: "echo c",
  });
  const expectedNoGhostA = `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: B
        id: b
        run: echo v=1 >> $GITHUB_OUTPUT
      - name: C
        if: steps.b.outputs.v == '1'
        run: echo c
`;
  assertEquals(stepsYaml([bGated, cUncond]), expectedNoGhostA);
  assertEquals(stepsYaml([cUncond, bGated]), expectedNoGhostA);

  // mixed explicit dependsOn on one encounter and condition-source dep on another
  const target = step({ name: "Target", run: "echo target" });
  assertEquals(
    stepsYaml([
      step.dependsOn(check).if(x)(target),
      step.if(y).if(check.outputs.ok.equals("true"))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: matrix.x == '1' || matrix.y == '2'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: matrix.x == '1' || (matrix.y == '2' && steps.check.outputs.ok == 'true')
        run: echo target
`,
  );

  // failure() propagates to an automatically pulled-in condition source
  const onFail = step({
    name: "OnFail",
    if: conditions.status.failure().and(check.outputs.ok.equals("true")),
    run: "echo fail",
  });
  assertEquals(
    stepsYaml([onFail]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: failure()
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: OnFail
        if: failure() && steps.check.outputs.ok == 'true'
        run: echo fail
`,
  );

  // transitive auto-pulled chain (neither A nor B listed explicitly)
  const autoA = step({
    id: "auto_a",
    name: "AutoA",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const autoB = step({
    id: "auto_b",
    name: "AutoB",
    if: autoA.outputs.ok.equals("true"),
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const autoC = step.if(x)({
    name: "AutoC",
    if: autoB.outputs.v.equals("1"),
    run: "echo c",
  });
  assertEquals(
    stepsYaml([autoC]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: AutoA
        id: auto_a
        if: matrix.x == '1'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: AutoB
        id: auto_b
        if: matrix.x == '1' && steps.auto_a.outputs.ok == 'true'
        run: echo v=1 >> $GITHUB_OUTPUT
      - name: AutoC
        if: matrix.x == '1' && steps.auto_b.outputs.v == '1'
        run: echo c
`,
  );

  // multi-level chained simplification leaves no ghost steps in either order
  const linux = os.equals("linux");
  const chainA = step({
    id: "ca",
    name: "CA",
    run: "echo a",
    outputs: ["ok"],
  });
  const chainX = step({
    id: "cx",
    name: "CX",
    run: "echo x",
    outputs: ["p"],
  });
  const chainB = step({ id: "cb", name: "CB", run: "echo b", outputs: ["v"] });
  const chainC = step({
    id: "cc",
    name: "CC",
    if: chainB.outputs.v.equals("1"),
    run: "echo c",
    outputs: ["w"],
  });
  const chainD = step.if(linux)({
    name: "CD",
    if: chainC.outputs.w.equals("1"),
    run: "echo d",
  });
  const chainBRef = step.if(linux.and(chainA.outputs.ok.equals("true")))(
    chainB,
  );
  const chainCRef = step.if(linux.and(chainX.outputs.p.equals("1")))(chainC);
  const expectedChain = `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: CB
        id: cb
        if: matrix.os == 'linux'
        run: echo b
      - name: CC
        id: cc
        if: matrix.os == 'linux' && steps.cb.outputs.v == '1'
        run: echo c
      - name: CD
        if: matrix.os == 'linux' && steps.cc.outputs.w == '1'
        run: echo d
`;
  assertEquals(stepsYaml([chainBRef, chainCRef, chainD]), expectedChain);
  assertEquals(stepsYaml([chainD, chainCRef, chainBRef]), expectedChain);

  // complement and absorption simplification on transitive condition sources
  // produce the same simplified output regardless of declaration order
  const compB = step({
    id: "comp_b",
    name: "CompB",
    if: a.outputs.ok.equals("true"),
    run: "echo b",
    outputs: ["v"],
  });
  const compBRef = step.if(x.not())(compB);
  const compC = step.if(y)({
    name: "CompC",
    if: compB.outputs.v.equals("1"),
    run: "echo c",
  });
  const compD = step.if(x)({
    name: "CompD",
    if: compB.outputs.v.equals("1"),
    run: "echo d",
  });
  for (
    const order of [
      [compBRef, compC, compD],
      [compC, compD, compBRef],
      [compC, compBRef, compD],
    ]
  ) {
    const out = stepsYaml(order);
    assertStringIncludes(
      out,
      `- name: A\n        id: a\n        run: echo ok=true >> $GITHUB_OUTPUT`,
    );
    assertStringIncludes(
      out,
      `- name: CompB\n        id: comp_b\n        if: steps.a.outputs.ok == 'true'`,
    );
  }

  const z = expr("matrix.z").equals("1");
  const m = expr("matrix.m").equals("1");
  const w = expr("matrix.w").equals("1");
  const absBRef = step.if(z.and(m))(compB);
  const absC = step.if(w)({
    name: "AbsC",
    if: compB.outputs.v.equals("1"),
    run: "echo c",
  });
  const absD = step.if(z)({
    name: "AbsD",
    if: compB.outputs.v.equals("1"),
    run: "echo d",
  });
  assertStringIncludes(
    stepsYaml([absC, absBRef, absD]),
    `- name: A\n        id: a\n        if: matrix.w == '1' || matrix.z == '1'`,
  );

  // diamond graph reaching a shared transitive dep with distinct config.if guards
  const base = step({ name: "Base", run: "echo base" });
  const leftArm = step({
    id: "left",
    name: "Left",
    if: x,
    run: "echo left",
    outputs: ["ok"],
  });
  const rightArm = step({
    id: "right",
    name: "Right",
    if: y,
    run: "echo right",
    outputs: ["ok"],
  });
  const diamondMac = step.dependsOn(
    leftArm.dependsOn(base),
    rightArm.dependsOn(base),
  ).if(os.equals("macos"))({ name: "DiamondMac", run: "echo mac" });
  const diamondLinux = step.if(linux)({
    name: "DiamondLinux",
    if: leftArm.outputs.ok.equals("true").and(
      rightArm.outputs.ok.equals("true"),
    ),
    run: "echo linux",
  });
  assertStringIncludes(
    stepsYaml([diamondMac, diamondLinux]),
    `- name: Base\n        if: (matrix.os == 'macos' && matrix.x == '1') || (matrix.os == 'macos' && matrix.y == '2') || (matrix.os == 'linux' && matrix.x == '1') || (matrix.os == 'linux' && matrix.y == '2')`,
  );

  // forcedDropped wait step does not leak its condition onto a shared condition source
  const deadBg = step({
    id: "dead_bg",
    name: "DeadBg",
    if: conditions.isFalse(),
    run: "echo bg",
    background: true,
  });
  const deadWait = step.waitFor(deadBg).if(linux).if(
    check.outputs.ok.equals("true"),
  );
  assertEquals(
    stepsYaml([macOnly, deadWait]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        if: matrix.os == 'macos'
        run: echo setup
      - name: Check
        id: check
        if: matrix.os == 'macos'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Mac task
        if: matrix.os == 'macos'
        run: echo mac
`,
  );

  // plain Step condition source targeting a forcedDropped wait step does not
  // resurrect it, pull in its own dependencies, leak job needs, or cause a
  // false cycle
  {
    const upstreamJob = job("upstream", {
      runsOn: "ubuntu-latest",
      outputs: { flag: expr("'1'") },
      steps: [step({ run: "echo up" })],
    });
    const helper = step({
      id: "fd_helper",
      name: "FdHelper",
      run: "echo ok=1 >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const w = step({
      id: "fd_wait",
      name: "FdWait",
      wait: deadBg,
      if: helper.outputs.ok.equals("1").and(
        upstreamJob.outputs.flag.equals("1"),
      ),
      outputs: ["x"],
    });
    const consumer = step({
      id: "fd_consumer",
      name: "FdConsumer",
      if: w.outputs.x.equals("1"),
      run: "echo c",
      outputs: ["c"],
    });

    for (const list of [[deadBg, w, consumer], [deadBg, consumer]]) {
      const targetJob = job("j", {
        runsOn: "ubuntu-latest",
        steps: list,
      });
      const wfOut = workflow({
        name: "test",
        on: {},
        jobs: [upstreamJob, targetJob],
      }).toYamlString();
      assertEquals(wfOut.includes("FdHelper"), false);
      assertEquals(wfOut.includes("FdWait"), false);
      assertEquals(wfOut.includes("needs:"), false);
      assertStringIncludes(
        wfOut,
        "- name: FdConsumer\n        id: fd_consumer\n        if: steps.fd_wait.outputs.x == '1'",
      );
      assertEquals(
        targetJob[internal.resolveSteps]().map((s) => s.config.name),
        ["FdConsumer"],
      );
    }

    // false-cycle check: helper depending on consumer does not cycle through
    // dropped w (both explicitly listed and auto-pulled wCyc)
    const cCyc = step({
      id: "fd_cyc_c",
      name: "FdCycC",
      run: "echo c",
      outputs: ["c"],
    });
    const cycHelper = step({
      id: "fd_cyc_helper",
      name: "FdCycHelper",
      if: cCyc.outputs.c.equals("1"),
      run: "echo ok=1 >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const wCyc = step({
      id: "fd_cyc_wait",
      name: "FdCycWait",
      wait: deadBg,
      if: cycHelper.outputs.ok.equals("1"),
      outputs: ["x"],
    });
    for (
      const list of [
        [deadBg, wCyc, step.if(wCyc.outputs.x.equals("1"))(cCyc)],
        [deadBg, step.if(wCyc.outputs.x.equals("1"))(cCyc)],
      ]
    ) {
      const cycOut = stepsYaml(list);
      assertEquals(cycOut.includes("FdCycHelper"), false);
      assertEquals(cycOut.includes("FdCycWait"), false);
      assertStringIncludes(cycOut, "- name: FdCycC");
    }

    // always-false plain Step background target referenced only via outputs
    // (not listed directly in steps) still drops wait steps cleanly in both
    // acyclic (drainReady), mixed live+dead wait, and cyclic (cycleQueue) paths
    const unlistedDeadBg = step({
      id: "unlisted_dead_bg",
      name: "UnlistedDeadBg",
      background: true,
      if: conditions.isFalse(),
      run: "echo bg",
      outputs: ["ok"],
    });
    const liveBg = step({
      id: "live_bg",
      name: "LiveBg",
      background: true,
      run: "echo live",
    });
    const acyclicOut = stepsYaml([
      step({ name: "WaitDead", wait: unlistedDeadBg }),
      step({
        name: "Reader",
        if: unlistedDeadBg.outputs.ok.equals("1"),
        run: "echo read",
      }),
    ]);
    assertEquals(acyclicOut.includes("UnlistedDeadBg"), false);
    assertEquals(acyclicOut.includes("WaitDead"), false);
    assertStringIncludes(acyclicOut, "- name: Reader");

    const mixedOut = stepsYaml([
      liveBg,
      step({ name: "WaitMixed", wait: [unlistedDeadBg, liveBg] }),
      step({
        name: "Reader",
        if: unlistedDeadBg.outputs.ok.equals("1"),
        run: "echo read",
      }),
    ]);
    assertEquals(mixedOut.includes("UnlistedDeadBg"), false);
    assertStringIncludes(mixedOut, "- name: LiveBg");
    assertStringIncludes(mixedOut, "- name: WaitMixed");
    assertStringIncludes(mixedOut, "wait: live_bg");

    const cycA = step({
      id: "fd_ca",
      name: "FdCA",
      run: "echo a",
      outputs: ["a"],
    });
    const cycB = step({
      id: "fd_cb",
      name: "FdCB",
      if: cycA.outputs.a.equals("1"),
      run: "echo b",
      outputs: ["b"],
    });
    const cycW = step({
      id: "fd_cw",
      name: "FdCW",
      wait: unlistedDeadBg,
      if: cycB.outputs.b.equals("1"),
      outputs: ["x"],
    });
    const cycleOut = stepsYaml([
      cycW,
      step.if(cycW.outputs.x.equals("1"))(cycA),
      step.if(unlistedDeadBg.outputs.ok.equals("1"))(cycB),
    ]);
    assertEquals(cycleOut.includes("UnlistedDeadBg"), false);
    assertEquals(cycleOut.includes("FdCW"), false);
    assertStringIncludes(cycleOut, "- name: FdCA");
    assertStringIncludes(cycleOut, "- name: FdCB");
  }

  // propagatableCondition OR-distribution cases: OR inside AND, mixed status/step OR,
  // wrapper-only Step source on OR, and wrapper-only Job source on OR
  const prep = step({ name: "Prep", run: "prep" });
  assertStringIncludes(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        isTag().and(
          x.and(check.outputs.ok.equals("true")).or(
            y.and(check.outputs.ok.equals("true")),
          ),
        ),
      )({ name: "OrInAnd", run: "go" }),
    ]),
    `- name: Prep\n        if: 'startsWith(github.ref, ''refs/tags/'') && (matrix.x == ''1'' || matrix.y == ''2'')'`,
  );
  assertStringIncludes(
    stepsYaml([
      check,
      step.dependsOn(prep).if(
        x.and(check.outputs.ok.equals("true")).or(
          y.and(conditions.status.failure()),
        ),
      )({ name: "OrWithStatus", run: "go" }),
    ]),
    `- name: Prep\n        if: matrix.x == '1' || (matrix.y == '2' && failure())`,
  );

  // wrapper-only Step source on an OR widens safely without leaking step output
  const untypedOr = x.and(expr("steps.check.outputs.ok").equals("true")).or(y);
  const rawNegatedOr = new ExpressionValue(untypedOr.toExpression(), check)
    .not();
  const wrapperOrStep = untypedOr.not().and(rawNegatedOr).not();
  assertStringIncludes(
    stepsYaml([
      check,
      step.dependsOn(prep).if(wrapperOrStep)({ name: "WrapOrStep", run: "go" }),
    ]),
    `- name: Prep\n        run: prep`,
  );

  // wrapper-only Job source on an OR survives on non-tautology result,
  // and does not leak phantom needs when the OR widens to true or always()
  const jobProducer = job("build", {
    runsOn: "ubuntu-latest",
    steps: [
      step({
        id: "out",
        run: "echo ok=true >> $GITHUB_OUTPUT",
        outputs: ["ok"],
      }),
    ],
    outputs: { ok: expr("steps.out.outputs.ok") },
  });
  const untypedJobOr = expr("needs.build.outputs.ok").equals("true").and(
    check.outputs.ok.equals("true"),
  ).or(y);
  const rawNegatedJobOr = new ExpressionValue(
    untypedJobOr.toExpression(),
    jobProducer,
  ).not();
  const wrapperJobOr = untypedJobOr.not().and(rawNegatedJobOr).not();
  const jobOrConsumer = step({ name: "JobOrConsumer", run: "consume" });
  assertStringIncludes(
    workflow({
      name: "test",
      on: {},
      jobs: [
        jobProducer,
        job("deploy", {
          runsOn: "ubuntu-latest",
          steps: [
            check,
            step.dependsOn(prep).if(wrapperJobOr)(jobOrConsumer),
            jobOrConsumer,
          ],
        }),
      ],
    }).toYamlString(),
    "needs:\n      - build",
  );

  const nonStatusTautJobOr = check.outputs.ok.equals("true").or(
    check.outputs.ok.notEquals("true"),
  );
  const rawNegatedNonStatusTaut = new ExpressionValue(
    nonStatusTautJobOr.toExpression(),
    jobProducer,
  ).not();
  const wrapperNonStatusTaut = nonStatusTautJobOr.not().and(
    rawNegatedNonStatusTaut,
  ).not();
  const tautConsumer = step({ name: "TautConsumer", run: "consume" });
  const tautYaml = workflow({
    name: "test",
    on: {},
    jobs: [
      jobProducer,
      job("deploy", {
        runsOn: "ubuntu-latest",
        steps: [
          check,
          step.dependsOn(prep).if(wrapperNonStatusTaut)(tautConsumer),
          tautConsumer,
        ],
      }),
    ],
  }).toYamlString();
  assertEquals(tautYaml.includes("needs:"), false);

  // direct unconditional leaf preserves a sibling direct status-check leaf
  // carrying jobProducer while propagatableCondition still collapses prep to always()
  const tautologyJobOr = check.outputs.ok.equals("true").or(
    conditions.status.failure(),
  );
  const rawNegatedTautJob = new ExpressionValue(
    tautologyJobOr.toExpression(),
    jobProducer,
  ).not();
  const wrapperTautJobOr = tautologyJobOr.not().and(rawNegatedTautJob).not();
  const statusTautConsumer = step({
    name: "StatusTautConsumer",
    run: "consume",
  });
  const statusTautYaml = workflow({
    name: "test",
    on: {},
    jobs: [
      jobProducer,
      job("deploy", {
        runsOn: "ubuntu-latest",
        steps: [
          check,
          step.dependsOn(prep).if(wrapperTautJobOr)(statusTautConsumer),
          statusTautConsumer,
        ],
      }),
    ],
  }).toYamlString();
  assertStringIncludes(statusTautYaml, "needs:\n      - build");
  assertStringIncludes(
    statusTautYaml,
    "- name: Prep\n        if: always()\n        run: prep",
  );

  // real condition-source cycles throw deterministically regardless of order
  const cycA = step({ id: "cyc_a", name: "CycA", run: "a", outputs: ["ok"] });
  const cycB = step({ id: "cyc_b", name: "CycB", run: "b", outputs: ["v"] });
  assertThrows(
    () => stepsYaml([step.if(cycA.outputs.ok.equals("true"))(cycA)]),
    Error,
    "Cycle detected in step ordering",
  );
  // 2-step StepRef cycle
  assertThrows(
    () =>
      stepsYaml([
        step.if(cycB.outputs.v.equals("1"))(cycA),
        step.if(cycA.outputs.ok.equals("true"))(cycB),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  assertThrows(
    () =>
      stepsYaml([
        step.if(cycA.outputs.ok.equals("true"))(cycB),
        step.if(cycB.outputs.v.equals("1"))(cycA),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  // guarded 2-step cycle
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(cycB.outputs.v.equals("1")))(cycA),
        step.if(x.and(cycA.outputs.ok.equals("true")))(cycB),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(cycA.outputs.ok.equals("true")))(cycB),
        step.if(x.and(cycB.outputs.v.equals("1")))(cycA),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  // StepRef + config.if cycle
  const cycBCfg = step({
    id: "cyc_b_cfg",
    name: "CycBCfg",
    if: cycA.outputs.ok.equals("true"),
    run: "b",
    outputs: ["v"],
  });
  assertThrows(
    () => stepsYaml([step.if(cycBCfg.outputs.v.equals("1"))(cycA), cycBCfg]),
    Error,
    "Cycle detected in step ordering",
  );
  assertThrows(
    () => stepsYaml([cycBCfg, step.if(cycBCfg.outputs.v.equals("1"))(cycA)]),
    Error,
    "Cycle detected in step ordering",
  );
  // 3-step mixed dependsOn + condition-source cycle
  const cycC = step({ id: "cyc_c", name: "CycC", run: "c", outputs: ["w"] });
  assertThrows(
    () =>
      stepsYaml([
        step.dependsOn(cycB).if(y)(cycA),
        step.if(x.and(cycC.outputs.w.equals("1")))(cycB),
        step.if(x.and(cycA.outputs.ok.equals("true")))(cycC),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(cycA.outputs.ok.equals("true")))(cycC),
        step.if(x.and(cycC.outputs.w.equals("1")))(cycB),
        step.dependsOn(cycB).if(y)(cycA),
      ]),
    Error,
    "Cycle detected in step ordering",
  );

  // seeming cycle broken by an external unconditional consumer resolves cleanly
  const breakD = step({
    name: "BreakD",
    if: cycA.outputs.ok.equals("true"),
    run: "d",
  });
  assertEquals(
    stepsYaml([step.if(cycBCfg.outputs.v.equals("1"))(cycA), cycBCfg, breakD]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: CycA
        id: cyc_a
        run: a
      - name: CycBCfg
        id: cyc_b_cfg
        if: steps.cyc_a.outputs.ok == 'true'
        run: b
      - name: BreakD
        if: steps.cyc_a.outputs.ok == 'true'
        run: d
`,
  );

  // absorbed config.if condition source does not cause a false cycle
  const absorbedShared = step({
    name: "AbsorbedShared",
    if: x.or(check.outputs.ok.equals("true")),
    run: "shared",
  });
  assertEquals(
    stepsYaml([
      step.if(x)(absorbedShared),
      step.if(x).dependsOn(absorbedShared)(check),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: AbsorbedShared
        if: matrix.x == '1'
        run: shared
      - name: Check
        id: check
        if: matrix.x == '1'
        run: echo ok=true >> $GITHUB_OUTPUT
`,
  );

  // auto-pulled cycle member discovered earlier than its puller still reports a cycle
  const acA = step({ id: "ac_a", name: "AcA", run: "a", outputs: ["ok"] });
  const acB = step({
    id: "ac_b",
    name: "AcB",
    if: acA.outputs.ok.equals("true"),
    run: "b",
    outputs: ["v"],
  });
  const acC = step({
    id: "ac_c",
    name: "AcC",
    if: acB.outputs.v.equals("1"),
    run: "c",
    outputs: ["w"],
  });
  const acD = step({ id: "ac_d", name: "AcD", run: "d", outputs: ["z"] });
  const acE = step({
    name: "AcE",
    if: acD.outputs.z.equals("1"),
    run: "e",
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(acB.outputs.v.equals("1"))(acD),
        step.if(acC.outputs.w.equals("1"))(acA),
        acE,
      ]),
    Error,
    "Cycle detected in step ordering",
  );

  // upstream absorbed cycle widens a downstream absorbed cycle before the
  // downstream cycle's inactive edge can be dropped prematurely
  const setup2 = step({ name: "Setup2", run: "setup2" });
  const check1 = step({
    id: "check1",
    name: "Check1",
    run: "c1",
    outputs: ["ok"],
  });
  const shared1 = step({
    id: "shared1",
    name: "Shared1",
    if: x.or(check1.outputs.ok.equals("true")),
    run: "s1",
  });
  const check2 = step({
    id: "check2",
    name: "Check2",
    run: "c2",
    outputs: ["q"],
  });
  const shared2 = step({
    id: "shared2",
    name: "Shared2",
    if: x.or(check2.outputs.q.equals("1")),
    run: "s2",
    outputs: ["v"],
  });
  const mid = step({
    id: "mid",
    name: "Mid",
    run: "mid",
    outputs: ["m"],
  });
  const bridge = step({
    id: "bridge",
    name: "Bridge",
    if: x.and(check2.outputs.q.equals("1")),
    run: "bridge",
  });
  const sccOut = stepsYaml([
    step.if(x)(shared1),
    step.dependsOn(shared1, bridge).if(x)(check1),
    step.if(y).if(shared2.outputs.v.equals("1"))(check1),
    step.if(x)(shared2),
    step.if(x.and(z).and(shared2.outputs.v.equals("1")))(mid),
    step.dependsOn(setup2).if(x.and(z).and(mid.outputs.m.equals("1")))(check2),
  ]);
  assertStringIncludes(
    sccOut,
    `- name: Setup2\n        if: matrix.x == '1' || matrix.y == '2'`,
  );
  assertStringIncludes(
    sccOut,
    `- name: Check2\n        id: check2\n        if: matrix.x == '1' || matrix.y == '2'`,
  );

  // cyclic condition-source dependencies with status checks report a cycle cleanly
  const s1 = step({
    id: "s1",
    name: "S1",
    if: conditions.status.failure(),
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const s2 = step({
    id: "s2",
    name: "S2",
    if: conditions.status.success().and(s1.outputs.ok.equals("true")),
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  assertThrows(
    () => stepsYaml([step.if(x)(step.dependsOn(s2)(s1))]),
    Error,
    "Cycle detected in step ordering",
  );
  assertThrows(
    () =>
      stepsYaml([step.if(x)(s1), step.if(s2.outputs.ok.equals("true"))(s1)]),
    Error,
    "Cycle detected in step ordering",
  );

  // condition sources resurrected by later OR widening still pull transitive
  // condition sources, widen dependsOn deps, and report cycles
  const rCheck0 = step({
    id: "rcheck0",
    name: "RCheck0",
    run: "echo w=1 >> $GITHUB_OUTPUT",
    outputs: ["w"],
  });
  const rCheck = step({
    id: "rcheck",
    name: "RCheck",
    if: rCheck0.outputs.w.equals("1"),
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const rMid = step({
    id: "rmid",
    name: "RMid",
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const rConsumer = step({
    name: "RConsumer",
    if: y.and(rMid.outputs.v.equals("1")),
    run: "echo c",
  });

  // 1. absorption + status-check resurrection pulls in transitive RCheck0
  const resAbsYaml = stepsYaml([
    step.if(x.and(z))(rMid),
    step.if(
      x.and(z).and(conditions.status.failure()).and(
        rCheck.outputs.ok.equals("true"),
      ),
    )(rMid),
    step.if(y.and(conditions.status.failure()))(rMid),
    rConsumer,
  ]);
  assertStringIncludes(resAbsYaml, "- name: RCheck0\n        id: rcheck0");
  assertStringIncludes(resAbsYaml, "- name: RCheck\n        id: rcheck");
  assertEquals(
    resAbsYaml.indexOf("- name: RCheck0\n") <
      resAbsYaml.indexOf("- name: RCheck\n"),
    true,
  );
  assertEquals(
    resAbsYaml.indexOf("- name: RCheck\n") <
      resAbsYaml.indexOf("- name: RMid\n"),
    true,
  );

  // 2. resurrected source already in graph widens its dependsOn dep
  const rSetup = step({ name: "RSetup", run: "echo setup" });
  const rCheckPlain = step({
    id: "rcheck_plain",
    name: "RCheckPlain",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const aCond = expr("matrix.a").equals("1");
  const resDepYaml = stepsYaml([
    step.if(aCond).dependsOn(rSetup)(rCheckPlain),
    step.if(x.and(z))(rMid),
    step.if(
      x.and(z).and(conditions.status.failure()).and(
        rCheckPlain.outputs.ok.equals("true"),
      ),
    )(rMid),
    step.if(y.and(conditions.status.failure()))(rMid),
    rConsumer,
  ]);
  assertStringIncludes(
    resDepYaml,
    `- name: RSetup\n        if: (success() && matrix.a == '1') || (success() && matrix.x == '1' && matrix.z == '1') || (matrix.x == '1' && matrix.z == '1' && failure()) || (matrix.y == '2' && failure()) || (success() && matrix.y == '2')`,
  );

  // 3. cycle involving a resurrected condition source still throws
  assertThrows(
    () =>
      stepsYaml([
        step.if(rCheck.outputs.ok.equals("true"))(rCheck0),
        step.if(x.and(z))(rMid),
        step.if(
          x.and(z).and(conditions.status.failure()).and(
            rCheck.outputs.ok.equals("true"),
          ),
        )(rMid),
        step.if(y.and(conditions.status.failure()))(rMid),
        rConsumer,
      ]),
    Error,
    "Cycle detected in step ordering",
  );

  // 4. complement-merge to `always() && x` absorbs `x && success() && rCheck.ok`
  const compResYaml = stepsYaml([
    step.if(x.and(conditions.status.success()))(rMid),
    step.if(
      x.and(conditions.status.success()).and(rCheck.outputs.ok.equals("true")),
    )(rMid),
    step({
      name: "CompConsumer",
      if: x.and(conditions.status.success().not()).and(
        rMid.outputs.v.equals("1"),
      ),
      run: "echo c",
    }),
  ]);
  assertEquals(compResYaml.includes("- name: RCheck0\n"), false);
  assertEquals(compResYaml.includes("- name: RCheck\n"), false);
  assertStringIncludes(
    compResYaml,
    "- name: RMid\n        id: rmid\n        if: always() && matrix.x == '1'",
  );

  // 5. two-consumer dynamic trigger widens RSetup with materialized success()
  const dynYaml = stepsYaml([
    step.if(aCond).dependsOn(rSetup)(rCheckPlain),
    step.if(x.and(z))(rMid),
    step.if(
      x.and(z).and(conditions.status.failure()).and(
        rCheckPlain.outputs.ok.equals("true"),
      ),
    )(rMid),
    step({
      name: "DynC1",
      if: y.and(conditions.status.failure()).and(rMid.outputs.v.equals("1")),
      run: "echo c1",
    }),
    step({
      name: "DynC2",
      if: y.and(rMid.outputs.v.equals("1")),
      run: "echo c2",
    }),
  ]);
  assertStringIncludes(
    dynYaml,
    `- name: RSetup\n        if: (success() && matrix.a == '1') || (success() && matrix.x == '1' && matrix.z == '1') || (matrix.x == '1' && matrix.z == '1' && failure()) || (matrix.y == '2' && failure()) || (success() && matrix.y == '2')`,
  );

  // 6. acyclic SCC resurrection exercises pinnedEdges retry and widens dependsOn dep
  const pinSetup = step({ name: "PinSetup", run: "echo pin-setup" });
  const pinV = step({ id: "pin_v", name: "PinV", run: "v", outputs: ["ok"] });
  const pinU = step({ id: "pin_u", name: "PinU", run: "u", outputs: ["v"] });
  const pinW = step({
    id: "pin_w",
    name: "PinW",
    if: y.and(pinU.outputs.v.equals("1")),
    run: "w",
    outputs: ["w"],
  });
  const pinSccYaml = stepsYaml([
    step.if(aCond).dependsOn(pinSetup)(pinV),
    step.if(aCond.and(pinW.outputs.w.equals("1")))(pinV),
    step.if(x.and(z))(pinU),
    step.if(
      x.and(z).and(conditions.status.failure()).and(
        pinV.outputs.ok.equals("true"),
      ),
    )(pinU),
    step.if(y.and(conditions.status.failure()))(pinU),
    pinW,
  ]);
  assertStringIncludes(
    pinSccYaml,
    `- name: PinSetup\n        if: (success() && matrix.a == '1') || (success() && matrix.x == '1' && matrix.z == '1') || (matrix.x == '1' && matrix.z == '1' && failure()) || (matrix.y == '2' && failure()) || (success() && matrix.y == '2')`,
  );
  assertEquals(
    pinSccYaml.indexOf("- name: PinSetup\n") <
      pinSccYaml.indexOf("- name: PinV\n"),
    true,
  );
  assertEquals(
    pinSccYaml.indexOf("- name: PinV\n") < pinSccYaml.indexOf("- name: PinU\n"),
    true,
  );
  assertEquals(
    pinSccYaml.indexOf("- name: PinU\n") < pinSccYaml.indexOf("- name: PinW\n"),
    true,
  );

  // 7. genuine cycles resurrected inside an SCC throw Cycle detected
  const cycResCheck = step({
    id: "cyc_res_check",
    name: "CycResCheck",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const cycResShared = step({
    name: "CycResShared",
    if: x.or(cycResCheck.outputs.ok.equals("true")),
    run: "shared",
  });
  const cycResConsumer = step({
    name: "CycResConsumer",
    if: y.and(cycResCheck.outputs.ok.equals("true")),
    run: "consume",
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(x)(cycResShared),
        step.if(x).dependsOn(cycResShared)(cycResCheck),
        cycResConsumer,
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  const absCycA = step({ id: "abs_a", name: "AbsA", run: "a", outputs: ["v"] });
  const absCycB = step({
    id: "abs_b",
    name: "AbsB",
    if: y.and(absCycA.outputs.v.equals("1")),
    run: "b",
    outputs: ["ok"],
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(z))(absCycA),
        step.if(
          x.and(z).and(conditions.status.failure()).and(
            absCycB.outputs.ok.equals("true"),
          ),
        )(absCycA),
        step.if(y.and(conditions.status.failure()))(absCycA),
        absCycB,
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  const compCycA = step({
    id: "cmp_a",
    name: "CmpA",
    run: "a",
    outputs: ["v"],
  });
  const compCycB = step({
    id: "cmp_b",
    name: "CmpB",
    if: x.and(conditions.status.success().not()).and(
      compCycA.outputs.v.equals("1"),
    ),
    run: "b",
    outputs: ["ok"],
  });
  // `(x && success()) || (x && !success())` merges to `always() && x`, which
  // subsumes `x && success() && compCycB.ok` without resurrecting a cycle
  const compAcyclic = stepsYaml([
    step.if(x.and(conditions.status.success()))(compCycA),
    step.if(
      x.and(conditions.status.success()).and(
        compCycB.outputs.ok.equals("true"),
      ),
    )(compCycA),
    compCycB,
  ]);
  assertEquals(compAcyclic.includes("if: always() && matrix.x == '1'\n"), true);
  assertEquals(compAcyclic.includes("steps.cmp_b.outputs.ok"), false);
  assertEquals(
    compAcyclic.indexOf("- name: CmpA\n") <
      compAcyclic.indexOf("- name: CmpB\n"),
    true,
  );

  // StepRef-conditioned resurrected cycles also throw (no self-widening erasure)
  const srCycB = step({ id: "sr_b", name: "SrB", run: "b", outputs: ["ok"] });
  const srCycA = step({
    id: "sr_a",
    name: "SrA",
    if: x.or(srCycB.outputs.ok.equals("true")),
    run: "a",
    outputs: ["v"],
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(x)(srCycA),
        step.if(y.and(srCycA.outputs.v.equals("1")))(srCycB),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  const srAbsA = step({
    id: "sr_abs_a",
    name: "SrAbsA",
    run: "a",
    outputs: ["v"],
  });
  const srAbsB = step({
    id: "sr_abs_b",
    name: "SrAbsB",
    run: "b",
    outputs: ["ok"],
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(z))(srAbsA),
        step.if(
          x.and(z).and(conditions.status.failure()).and(
            srAbsB.outputs.ok.equals("true"),
          ),
        )(srAbsA),
        step.if(y.and(conditions.status.failure()))(srAbsA),
        step.if(y.and(srAbsA.outputs.v.equals("1")))(srAbsB),
      ]),
    Error,
    "Cycle detected in step ordering",
  );

  // 8. non-status `x && z` materializes to `success() && x && z` alongside
  // `failure()`, so `x && z && failure() && trB.ok` stays live (genuine cycle),
  // while explicit `always() && x && z` absorbs it cleanly
  const u = expr("matrix.u").equals("1");
  const trA = step({ id: "tr_a", name: "TrA", run: "a", outputs: ["v"] });
  const trB = step({ id: "tr_b", name: "TrB", run: "b", outputs: ["ok"] });
  const trD = step({ id: "tr_d", name: "TrD", run: "d", outputs: ["q"] });
  const trM = step({
    id: "tr_m",
    name: "TrM",
    if: u.and(conditions.status.success().not()).and(trD.outputs.q.equals("1")),
    run: "m",
    outputs: ["m"],
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(z))(trA),
        step.if(
          x.and(z).and(conditions.status.failure()).and(
            trB.outputs.ok.equals("true"),
          ),
        )(trA),
        step.if(y.and(conditions.status.failure()))(trA),
        step.if(
          y.and(trA.outputs.v.equals("1")).and(trM.outputs.m.equals("1")),
        )(
          trB,
        ),
        step.if(y.not())(trM),
        step.if(u.and(conditions.status.success()))(trD),
        step.if(
          u.and(conditions.status.success()).and(trA.outputs.v.equals("1")),
        )(trD),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  const trYaml = stepsYaml([
    step.if(x.and(z).and(conditions.status.always()))(trA),
    step.if(
      x.and(z).and(conditions.status.failure()).and(
        trB.outputs.ok.equals("true"),
      ),
    )(trA),
    step.if(y.and(conditions.status.failure()))(trA),
    step.if(y.and(trA.outputs.v.equals("1")).and(trM.outputs.m.equals("1")))(
      trB,
    ),
    step.if(y.not())(trM),
    step.if(u.and(conditions.status.success()))(trD),
    step.if(u.and(conditions.status.success()).and(trA.outputs.v.equals("1")))(
      trD,
    ),
  ]);
  assertEquals(
    trYaml.indexOf("- name: TrA\n") < trYaml.indexOf("- name: TrB\n"),
    true,
  );
  assertEquals(
    trYaml.indexOf("- name: TrD\n") < trYaml.indexOf("- name: TrM\n"),
    true,
  );
  assertEquals(
    trYaml.indexOf("- name: TrM\n") < trYaml.indexOf("- name: TrB\n"),
    true,
  );
  assertEquals(trYaml.includes("steps.tr_b.outputs.ok"), false);

  // 9. 5-step variant with intermediate `Tr5N`
  const p = expr("matrix.p").equals("1");
  const tr5A = step({ id: "tr5_a", name: "Tr5A", run: "a", outputs: ["v"] });
  const tr5B = step({ id: "tr5_b", name: "Tr5B", run: "b", outputs: ["ok"] });
  const tr5D = step({ id: "tr5_d", name: "Tr5D", run: "d", outputs: ["q"] });
  const tr5M = step({
    id: "tr5_m",
    name: "Tr5M",
    if: u.and(conditions.status.success().not()).and(
      tr5D.outputs.q.equals("1"),
    ),
    run: "m",
    outputs: ["m"],
  });
  const tr5N = step({
    id: "tr5_n",
    name: "Tr5N",
    if: p.or(tr5M.outputs.m.equals("1")),
    run: "n",
    outputs: ["n"],
  });
  assertThrows(
    () =>
      stepsYaml([
        step.if(x.and(z))(tr5A),
        step.if(
          x.and(z).and(conditions.status.failure()).and(
            tr5B.outputs.ok.equals("true"),
          ),
        )(tr5A),
        step.if(y.and(conditions.status.failure()))(tr5A),
        step.if(
          y.and(tr5A.outputs.v.equals("1")).and(tr5N.outputs.n.equals("1")),
        )(tr5B),
        step.if(p)(tr5N),
        step.if(y.not())(tr5M),
        step.if(u.and(conditions.status.success()))(tr5D),
        step.if(
          u.and(conditions.status.success()).and(tr5A.outputs.v.equals("1")),
        )(tr5D),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
  const tr5Yaml = stepsYaml([
    step.if(x.and(z).and(conditions.status.always()))(tr5A),
    step.if(
      x.and(z).and(conditions.status.failure()).and(
        tr5B.outputs.ok.equals("true"),
      ),
    )(tr5A),
    step.if(y.and(conditions.status.failure()))(tr5A),
    step.if(y.and(tr5A.outputs.v.equals("1")).and(tr5N.outputs.n.equals("1")))(
      tr5B,
    ),
    step.if(p)(tr5N),
    step.if(y.not())(tr5M),
    step.if(u.and(conditions.status.success()))(tr5D),
    step.if(u.and(conditions.status.success()).and(tr5A.outputs.v.equals("1")))(
      tr5D,
    ),
  ]);
  assertEquals(
    tr5Yaml.indexOf("- name: Tr5A\n") < tr5Yaml.indexOf("- name: Tr5B\n"),
    true,
  );
  assertEquals(
    tr5Yaml.indexOf("- name: Tr5D\n") < tr5Yaml.indexOf("- name: Tr5M\n"),
    true,
  );
  assertEquals(
    tr5Yaml.indexOf("- name: Tr5M\n") < tr5Yaml.indexOf("- name: Tr5N\n"),
    true,
  );
  assertEquals(
    tr5Yaml.indexOf("- name: Tr5N\n") < tr5Yaml.indexOf("- name: Tr5B\n"),
    true,
  );
  assertEquals(tr5Yaml.includes("steps.tr5_b.outputs.ok"), false);
});

Deno.test("composite tautology does not erase status checks on shared dependencies", () => {
  setup();
  const prep = step({ name: "Prep", run: "prep" });
  const group = step.dependsOn(prep)(
    step.if(isBranch("main"))({ name: "A", run: "a" }),
    step.if(isBranch("main").not())({ name: "B", run: "b" }),
  );
  const onFail = step.dependsOn(prep).if(conditions.status.failure())({
    name: "C",
    run: "c",
  });

  assertEquals(
    stepsYaml([group, onFail]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prep
        if: success() || failure()
        run: prep
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref != 'refs/heads/main'
        run: b
      - name: C
        if: failure()
        run: c
`,
  );

  // reverse order also keeps failure() || success()
  assertEquals(
    stepsYaml([onFail, group]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prep
        if: failure() || success()
        run: prep
      - name: C
        if: failure()
        run: c
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref != 'refs/heads/main'
        run: b
`,
  );

  // nested composite containing a tautology alongside a status-check sibling
  const nested = step.dependsOn(prep)(
    step(
      step.if(isBranch("main"))({ name: "A", run: "a" }),
      step.if(isBranch("main").not())({ name: "B", run: "b" }),
    ),
    step.if(conditions.status.failure())({ name: "C", run: "c" }),
  );
  assertEquals(
    stepsYaml([nested]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prep
        if: success() || failure()
        run: prep
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref != 'refs/heads/main'
        run: b
      - name: C
        if: failure()
        run: c
`,
  );

  // conditional composite with an unconditional member alongside a status-check member
  assertEquals(
    stepsYaml([
      step.dependsOn(prep).if(isBranch("main"))(
        { name: "A", run: "a" },
        step.if(conditions.status.failure())({ name: "B", run: "b" }),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prep
        if: github.ref == 'refs/heads/main' && (success() || failure())
        run: prep
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref == 'refs/heads/main' && failure()
        run: b
`,
  );

  // nested conditional composite inside a tautology preserves exact status checks on Prep
  assertEquals(
    stepsYaml([
      step.dependsOn(prep)(
        step.if(isBranch("main"))(
          { name: "A", run: "a" },
          step.if(conditions.status.failure())({ name: "B", run: "b" }),
        ),
        step.if(isBranch("main").not())({ name: "C", run: "c" }),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prep
        if: (github.ref == 'refs/heads/main' && (success() || failure())) || (success() && github.ref != 'refs/heads/main')
        run: prep
      - name: A
        if: github.ref == 'refs/heads/main'
        run: a
      - name: B
        if: github.ref == 'refs/heads/main' && failure()
        run: b
      - name: C
        if: github.ref != 'refs/heads/main'
        run: c
`,
  );
});

Deno.test("an always-false step drops the dependencies it alone pulled in", () => {
  setup();
  const onlyDep = step({ name: "OnlyDep", run: "d" });

  assertEquals(
    stepsYaml([
      step.dependsOn(onlyDep).if(conditions.isFalse())({
        name: "Gone",
        run: "g",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps: []
`,
  );
});

Deno.test("an always-false step does not pull in condition-source steps or leak dependsOn deps", () => {
  setup();
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const onlyDep = step({ name: "OnlyDep", run: "d" });

  // always-false StepRef context with a step-output config.if
  assertEquals(
    stepsYaml([
      step.if(conditions.isFalse())({
        name: "Deploy",
        run: "deploy",
        if: check.outputs.ok.equals("true"),
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps: []
`,
  );

  // always-false ANDed with a step-output condition still drops dependsOn deps
  assertEquals(
    stepsYaml([
      step.dependsOn(onlyDep).if(
        conditions.isFalse().and(check.outputs.ok.equals("true")),
      )({ name: "Deploy", run: "deploy" }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps: []
`,
  );

  // always-false config.if with a step-output StepRef context
  assertEquals(
    stepsYaml([
      step.if(check.outputs.ok.equals("true"))({
        name: "Deploy",
        run: "deploy",
        if: "false",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps: []
`,
  );

  // composite/parallel with always-false members and a step-output StepRef condition drops deps
  assertEquals(
    stepsYaml([
      step.dependsOn(onlyDep).parallel(
        step.if(check.outputs.ok.equals("true"))({
          name: "A",
          run: "a",
          if: conditions.isFalse(),
        }),
        step({ name: "B", run: "b", if: conditions.isFalse() }),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps: []
`,
  );

  // visible step with an extra always-false branch carrying a step-output source
  const shared = step({ name: "Shared", run: "s" });
  assertEquals(
    stepsYaml([
      step.if(isBranch("main"))(shared),
      step.if(conditions.isFalse().and(check.outputs.ok.equals("true")))(
        shared,
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main'
        run: s
`,
  );
});

Deno.test("always-false branches do not hijack parallel groups, cause cycles, or reorder live steps", () => {
  setup();
  const a = step({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });
  const c = step({ name: "C", run: "c" });

  // dead parallel block does not turn later sequential steps into a parallel block
  assertEquals(
    stepsYaml([step.if(conditions.isFalse()).parallel(a, b), a, b]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
`,
  );

  // dead parallel block does not steal members from a live parallel block
  assertEquals(
    stepsYaml([
      step.if(conditions.isFalse()).parallel(a, b),
      step.parallel(a, c),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: a
          - name: C
            run: c
`,
  );

  // dead parallel block does not trigger intra-group dependency error for live sequential deps
  assertEquals(
    stepsYaml([
      step.if(conditions.isFalse()).parallel(a, b),
      a,
      step.dependsOn(a)(b),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
`,
  );

  // dead dependsOn / comesAfter edges do not create false cycles with live steps
  assertEquals(
    stepsYaml([
      step.if(conditions.isFalse()).dependsOn(b)(a),
      step.dependsOn(a)(b),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
`,
  );
  assertEquals(
    stepsYaml([
      step.if(conditions.isFalse()).comesAfter(b)(a),
      step.dependsOn(a)(b),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
`,
  );

  // dead encounter does not distort priority/order of live steps
  assertEquals(
    stepsYaml([step.if(conditions.isFalse())(b), a, b]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
`,
  );

  // dead encounter does not distort tie-breaking order when priorities tie
  assertEquals(
    stepsYaml([step.if(conditions.isFalse())(b), step.dependsOn(a, b)(c)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
      - name: C
        run: c
`,
  );

  // dead member inside a live parallel group does not hijack a later sequential use
  assertEquals(
    stepsYaml([step.parallel(step.if(conditions.isFalse())(a), b), a]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: B
        run: b
      - name: A
        run: a
`,
  );

  // dead encounter does not suppress auto-pulling a live condition-source step
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const deploy = step({
    name: "Deploy",
    if: check.outputs.ok.equals("true"),
    run: "deploy",
  });
  assertEquals(
    stepsYaml([step.if(conditions.isFalse())(check), deploy]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Deploy
        if: steps.check.outputs.ok == 'true'
        run: deploy
`,
  );

  // dead encounter does not break common-factor extraction on shared live uses
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("2");
  const z = expr("matrix.z").equals("3");
  const shared = step({ name: "Shared", run: "s" });
  assertEquals(
    stepsYaml([
      step.if(conditions.isFalse())(shared),
      step.if(x.and(y))(shared),
      step.if(x.and(z))(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: matrix.x == '1' && (matrix.y == '2' || matrix.z == '3')
        run: s
`,
  );

  // intrinsic always-false config.if inside a live parallel group is also dropped cleanly
  const neverRun = step({
    name: "Never",
    if: conditions.isFalse(),
    run: "never",
  });
  assertEquals(
    stepsYaml([
      step.parallel(neverRun, b),
      step.dependsOn(a)(neverRun),
    ]),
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

Deno.test("simplified-away condition sources do not pull in steps or cause cycles", () => {
  setup();
  const main = isBranch("main");
  const shared = step({ name: "Shared", run: "shared" });
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });

  // absorption eliminates check.outputs.ok, so check is not pulled in
  assertEquals(
    stepsYaml([
      step.if(main)(shared),
      step.if(main.and(check.outputs.ok.equals("true")))(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main'
        run: shared
`,
  );

  // absorption also avoids a false cycle when check depends on shared
  assertEquals(
    stepsYaml([
      step.if(main)(shared),
      step.if(main.and(check.outputs.ok.equals("true")))(shared),
      step.if(main).dependsOn(shared)(check),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main'
        run: shared
      - name: Check
        id: check
        if: github.ref == 'refs/heads/main'
        run: echo ok=true >> $GITHUB_OUTPUT
`,
  );

  // complement cancellation eliminates check.outputs.ok, so check is not pulled in
  assertEquals(
    stepsYaml([
      step.if(check.outputs.ok.equals("true"))(shared),
      step.if(check.outputs.ok.notEquals("true"))(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: shared
`,
  );

  // always-true effective condition does not pull in check
  assertEquals(
    stepsYaml([
      step.if(check.outputs.ok.equals("true").or(true))(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: shared
`,
  );

  // status-check + always() simplifies to always() without pulling in check
  assertEquals(
    stepsYaml([
      step.if(conditions.status.failure().and(check.outputs.ok.equals("true")))(
        shared,
      ),
      step.if(conditions.status.always())(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: always()
        run: shared
`,
  );

  // status-check + isTrue() preserves failure() && check.ok alongside success()
  assertEquals(
    stepsYaml([
      step.if(conditions.status.failure().and(check.outputs.ok.equals("true")))(
        shared,
      ),
      step.if(conditions.isTrue())(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: success() || failure()
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Shared
        if: success() || (failure() && steps.check.outputs.ok == 'true')
        run: shared
`,
  );

  // .or(true) on a status-check condition drops check's source, avoids cycles,
  // and keeps remaining terms propagatable to dependencies
  const dep = step({ name: "Dep", run: "dep" });
  const alwaysFromStatusOrTrue = conditions.status.failure()
    .and(check.outputs.ok.equals("true"))
    .or(true);
  assertEquals(
    stepsYaml([
      step.if(alwaysFromStatusOrTrue)(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: always()
        run: shared
`,
  );
  assertEquals(
    stepsYaml([
      step.if(alwaysFromStatusOrTrue)(shared),
      step.if(conditions.status.always()).dependsOn(shared)(check),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: always()
        run: shared
      - name: Check
        id: check
        if: always()
        run: echo ok=true >> $GITHUB_OUTPUT
`,
  );
  assertEquals(
    stepsYaml([
      step.dependsOn(dep).if(alwaysFromStatusOrTrue.and(main))(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        if: always() && github.ref == 'refs/heads/main'
        run: dep
      - name: Shared
        if: always() && github.ref == 'refs/heads/main'
        run: shared
`,
  );

  // partial complement merge drops only the cancelled complement's source while
  // preserving the common term (with or without status checks)
  assertEquals(
    stepsYaml([
      step.if(main.and(check.outputs.ok.equals("true")))(shared),
      step.if(main.and(check.outputs.ok.notEquals("true")))(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: github.ref == 'refs/heads/main'
        run: shared
`,
  );
  assertEquals(
    stepsYaml([
      step.if(conditions.status.failure().and(check.outputs.ok.equals("true")))(
        shared,
      ),
      step.if(
        conditions.status.failure().and(check.outputs.ok.notEquals("true")),
      )(shared),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: failure()
        run: shared
`,
  );
});

Deno.test("condition simplification preserves sources across mixed raw and typed terms", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("2");
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const other = step({
    id: "other",
    name: "Other",
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const rawCheck = "steps.check.outputs.ok == 'true'";
  const target = step({ name: "Target", run: "target" });

  // deduplicateConditions: raw first, typed second
  assertEquals(
    stepsYaml([
      step.if(rawCheck)(target),
      step.if(check.outputs.ok.equals("true"))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // tryComplementMerge: common term raw in first branch, typed in second
  assertEquals(
    stepsYaml([
      step.if(x).if(rawCheck)(target),
      step.if(x.not()).if(check.outputs.ok.equals("true"))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // applyAbsorption: raw surviving term inherits matching source while dropping absorbed extra source
  assertEquals(
    stepsYaml([
      step.if(rawCheck)(target),
      step.if(check.outputs.ok.equals("true").and(other.outputs.v.equals("1")))(
        target,
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // extractCommonFactors: common term raw in first branch, typed in second
  assertEquals(
    stepsYaml([
      step.if(x).if(rawCheck)(target),
      step.if(y).if(check.outputs.ok.equals("true"))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: matrix.x == '1' || matrix.y == '2'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: steps.check.outputs.ok == 'true' && (matrix.x == '1' || matrix.y == '2')
        run: target
`,
  );

  // tryComplementMerge + complementEliminate flattenOr preserves sources on nested OR children
  const untypedCheck = expr("steps.check.outputs.ok").equals("true");
  assertEquals(
    stepsYaml([
      step.if(x).if(y.or(untypedCheck))(target),
      step.if(x.not()).if(y.or(check.outputs.ok.equals("true")))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: matrix.y == '2' || steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // deduplicateConditions + ctx.and(configIf) absorption preserves sources on nested OR children
  const targetWithUntypedIf = step({
    name: "Target",
    if: untypedCheck,
    run: "target",
  });
  assertEquals(
    stepsYaml([
      step.if(y.or(untypedCheck))(targetWithUntypedIf),
      step.if(y.or(check.outputs.ok.equals("true")))(targetWithUntypedIf),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // applyAbsorption preserves nested OR child sources across subsequent ctx.and(configIf) absorption
  const z = expr("matrix.z").equals("3");
  assertEquals(
    stepsYaml([
      step.if(x.and(y.or(untypedCheck)))(targetWithUntypedIf),
      step.if(
        x.and(y.or(check.outputs.ok.equals("true"))).and(z).and(
          other.outputs.v.equals("1"),
        ),
      )(targetWithUntypedIf),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: matrix.x == '1'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: matrix.x == '1' && steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // extractCommonFactors preserves nested OR child sources across subsequent ctx.and(configIf) absorption
  assertEquals(
    stepsYaml([
      step.if(x.and(y.or(untypedCheck)))(targetWithUntypedIf),
      step.if(z.and(y.or(check.outputs.ok.equals("true"))))(
        targetWithUntypedIf,
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: matrix.x == '1' || matrix.z == '3'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: (matrix.x == '1' || matrix.z == '3') && steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // multi-pass mixed raw/typed: deduplicateConditions + tryComplementMerge drops cancelled source and keeps common source
  const untypedOther = expr("steps.other.outputs.v").equals("1");
  assertEquals(
    stepsYaml([
      step.if(untypedOther.and(untypedCheck))(target),
      step.if(other.outputs.v.equals("1").and(check.outputs.ok.equals("true")))(
        target,
      ),
      step.if(untypedOther.not().and(untypedCheck))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: steps.check.outputs.ok == 'true'
        run: target
`,
  );

  // wrapper-only sources survive extractCommonFactors, tryComplementMerge, and
  // equal-term-set applyAbsorption for both Step and Job sources
  const untypedTagCheck = isTag().and(untypedCheck);
  const rawTagCheck = new ExpressionValue(
    untypedTagCheck.toExpression(),
    check,
  );

  // extractCommonFactors preserves wrapper-only Step source
  assertEquals(
    stepsYaml([
      step.if(untypedTagCheck)(target),
      step.if(rawTagCheck)(target),
      step.if(isTag().and(x))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: 'startsWith(github.ref, ''refs/tags/'') && (steps.check.outputs.ok == ''true'' || matrix.x == ''1'')'
        run: target
`,
  );

  // tryComplementMerge skips merging when a branch has wrapper-only sources
  assertEquals(
    stepsYaml([
      step.if(untypedTagCheck.and(x))(target),
      step.if(
        new ExpressionValue(untypedTagCheck.and(x).toExpression(), check),
      )(target),
      step.if(untypedTagCheck.and(x.not()))(target),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: 'startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'' && (matrix.x == ''1'' || matrix.x != ''1'')'
        run: target
`,
  );

  // applyAbsorption preserves wrapper-only Step source across reordered equal AND-terms
  const reorderedTagCheck = untypedCheck.and(isTag());
  assertEquals(
    stepsYaml([
      step.if(untypedTagCheck)(target),
      step.if(reorderedTagCheck)(target),
      step.if(new ExpressionValue(reorderedTagCheck.toExpression(), check))(
        target,
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: 'startsWith(github.ref, ''refs/tags/'') && steps.check.outputs.ok == ''true'''
        run: target
`,
  );

  // wrapper-only Job sources infer job needs through all three simplification paths
  const producer = job("build", {
    runsOn: "ubuntu-latest",
    steps: [
      step({
        id: "out",
        run: "echo ok=true >> $GITHUB_OUTPUT",
        outputs: ["ok"],
      }),
    ],
    outputs: { ok: expr("steps.out.outputs.ok") },
  });
  const untypedJobCond = isTag().and(
    expr("needs.build.outputs.ok").equals("true"),
  );
  const reorderedJobCond = expr("needs.build.outputs.ok").equals("true").and(
    isTag(),
  );
  for (
    const steps of [
      // extractCommonFactors
      [
        step.if(untypedJobCond)(target),
        step.if(new ExpressionValue(untypedJobCond.toExpression(), producer))(
          target,
        ),
        step.if(isTag().and(x))(target),
      ],
      // tryComplementMerge
      [
        step.if(untypedJobCond.and(x))(target),
        step.if(
          new ExpressionValue(untypedJobCond.and(x).toExpression(), producer),
        )(target),
        step.if(untypedJobCond.and(x.not()))(target),
      ],
      // applyAbsorption (reordered equal AND-terms)
      [
        step.if(untypedJobCond)(target),
        step.if(reorderedJobCond)(target),
        step.if(
          new ExpressionValue(reorderedJobCond.toExpression(), producer),
        )(target),
      ],
      // applyAbsorption (strictly-more-terms branch with wrapper-only Job source)
      [
        step.if(untypedJobCond)(target),
        step.if(untypedJobCond.and(x))(target),
        step.if(
          new ExpressionValue(untypedJobCond.and(x).toExpression(), producer),
        )(target),
      ],
      // single-term fallback in simplifyOrConditions with wrapper-only Job source
      [
        step.if(expr("needs.build.outputs.ok").equals("true"))(target),
        step.if(expr("needs.build.outputs.ok").equals("true").and(x))(target),
        step.if(
          new ExpressionValue(
            expr("needs.build.outputs.ok").equals("true").and(x).toExpression(),
            producer,
          ),
        )(target),
      ],
    ]
  ) {
    assertStringIncludes(
      workflow({
        name: "test",
        on: {},
        jobs: [
          producer,
          job("deploy", { runsOn: "ubuntu-latest", steps }),
        ],
      }).toYamlString(),
      "needs:\n      - build",
    );
  }

  // strictly-more-terms applyAbsorption + extractCommonFactors early return +
  // simplifyOrConditions fallback preserve wrapper-only Step sources
  for (
    const steps of [
      // multi-term strict absorption
      [
        step.if(untypedTagCheck)(target),
        step.if(untypedTagCheck.and(x))(target),
        step.if(
          new ExpressionValue(untypedTagCheck.and(x).toExpression(), check),
        )(target),
      ],
      // single-term strict absorption hitting deduplicatedLogical fallback
      [
        step.if(untypedCheck)(target),
        step.if(untypedCheck.and(x))(target),
        step.if(
          new ExpressionValue(untypedCheck.and(x).toExpression(), check),
        )(target),
      ],
      // reordered equal-term-set transitivity before strict absorption
      [
        step.if(reorderedTagCheck)(target),
        step.if(untypedTagCheck)(target),
        step.if(rawTagCheck)(target),
        step.if(untypedCheck)(target),
      ],
      // NotCondition.not()-produced wrapper-only Step source
      [
        step.if(
          untypedTagCheck.not().and(
            new ExpressionValue(untypedTagCheck.toExpression(), check).not(),
          ).not(),
        )(target),
        step.if(isTag().and(x))(target),
      ],
      // effectiveConditionOf (ctx.and(configIf)) on extractCommonFactors output
      [
        step.if(untypedTagCheck)(targetWithUntypedIf),
        step.if(rawTagCheck)(targetWithUntypedIf),
        step.if(isTag().and(x))(targetWithUntypedIf),
      ],
      // effectiveConditionOf (ctx.and(configIf)) on deduplicated OR wrapper
      [
        step.if(y.or(untypedCheck))(targetWithUntypedIf),
        step.if(
          new ExpressionValue(y.or(untypedCheck).toExpression(), check),
        )(targetWithUntypedIf),
      ],
    ]
  ) {
    const out = stepsYaml(steps);
    assertStringIncludes(out, "- name: Check\n        id: check");
    assertEquals(
      out.indexOf("- name: Check\n") < out.indexOf("- name: Target\n"),
      true,
    );
  }

  // extractCommonFactors skips factoring when .or() would absorb a remainder
  // from a branch with wrapper-only sources, avoiding phantom source leaks
  const b1 = x.and(y.or(z));
  const b2 = x.and(y).and(untypedOther);
  const noLeakOut = stepsYaml([
    step.if(b1)(target),
    step.if(b2)(target),
    step.if(new ExpressionValue(b2.toExpression(), other))(target),
  ]);
  assertStringIncludes(noLeakOut, "- name: Other\n        id: other");
  assertStringIncludes(noLeakOut, "steps.other.outputs.v == '1'");
});

Deno.test("the same step in two jobs resolves conditions independently", () => {
  setup();
  const shared = step({ name: "Shared", run: "s" });

  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        {
          id: "a",
          runsOn: "ubuntu-latest",
          steps: [step.dependsOn(shared).if(isTag())({ name: "A", run: "a" })],
        },
        {
          id: "b",
          runsOn: "ubuntu-latest",
          steps: [step.dependsOn(shared)({ name: "B", run: "b" })],
        },
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: s
      - name: A
        if: 'startsWith(github.ref, ''refs/tags/'')'
        run: a
  b:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        run: s
      - name: B
        run: b
`,
  );
});

// --- parallel groups ---

Deno.test("a step can be ordered after a member of an earlier parallel group", () => {
  setup();
  const first = step({ name: "First", run: "1" });
  const group = step.parallel(first, { name: "Second", run: "2" });

  assertEquals(
    stepsYaml([group, step.comesAfter(first)({ name: "After", run: "a" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: First
            run: '1'
          - name: Second
            run: '2'
      - name: After
        run: a
`,
  );
});

Deno.test("the same parallel group listed twice emits a single block", () => {
  setup();
  const group = step.parallel({ name: "A", run: "a" }, { name: "B", run: "b" });

  assertEquals(
    stepsYaml([group, group]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
`,
  );
});

Deno.test("a repeated member appears once in a parallel block", () => {
  setup();
  const a = step({ name: "A", run: "a" });

  assertEquals(
    stepsYaml([step.parallel(a, a, { name: "B", run: "b" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
`,
  );
});

Deno.test("a background step used as a group dependency is hoisted, not made a member", () => {
  setup();
  const server = step({ id: "server", run: "serve", background: true });

  assertEquals(
    stepsYaml([
      step.dependsOn(server).parallel(
        { name: "A", run: "a" },
        { name: "B", run: "b" },
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: serve
        background: true
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
`,
  );
});

Deno.test("a later step depending on a group runs after the whole block", () => {
  setup();
  const group = step.parallel({ name: "A", run: "a" }, { name: "B", run: "b" });

  assertEquals(
    stepsYaml([step.dependsOn(group)({ name: "After", run: "z" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
      - name: After
        run: z
`,
  );
});

Deno.test("parallel group priority propagates to dependencies of all members", () => {
  setup();
  const dep = step({ name: "Dep", run: "dep" });
  const a = step({ name: "A", run: "a" });
  const b = step.dependsOn(dep)({ name: "B", run: "b" });
  const useA = step.dependsOn(a)({ name: "UseA", run: "use-a" });
  const unrelated = step({ name: "Unrelated", run: "unrelated" });

  // UseA (leaf 0) pulls in parallel(A, B), which pulls in Dep ahead of Unrelated (leaf 1)
  assertEquals(
    stepsYaml([useA, unrelated, step.parallel(a, b)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        run: dep
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
      - name: UseA
        run: use-a
      - name: Unrelated
        run: unrelated
`,
  );

  // listing member A directly before Unrelated also prioritizes B's dep
  assertEquals(
    stepsYaml([a, unrelated, step.parallel(a, b)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        run: dep
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
      - name: Unrelated
        run: unrelated
`,
  );

  // priority propagates transitively across chained parallel groups
  const dep2 = step({ name: "Dep2", run: "dep2" });
  const other = step.dependsOn(dep2)({ name: "Other", run: "other" });
  const g1 = step.parallel(dep, other);
  const g2 = step.parallel(a, b);
  assertEquals(
    stepsYaml([useA, unrelated, g2, g1]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep2
        run: dep2
      - parallel:
          - name: Dep
            run: dep
          - name: Other
            run: other
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
      - name: UseA
        run: use-a
      - name: Unrelated
        run: unrelated
`,
  );

  // condition-source dependency on member B also inherits the group's priority
  const condDep = step({
    id: "cond_dep",
    name: "CondDep",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const bCond = step({
    name: "BCond",
    if: condDep.outputs.ok.equals("true"),
    run: "b-cond",
  });
  assertEquals(
    stepsYaml([useA, unrelated, step.parallel(a, bCond)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: CondDep
        id: cond_dep
        run: echo ok=true >> $GITHUB_OUTPUT
      - parallel:
          - name: A
            run: a
          - name: BCond
            if: steps.cond_dep.outputs.ok == 'true'
            run: b-cond
      - name: UseA
        run: use-a
      - name: Unrelated
        run: unrelated
`,
  );

  // non-leaf parallel group pulled in via dependsOn still prioritizes member deps
  const useG = step.dependsOn(g2)({ name: "UseG", run: "use-g" });
  assertEquals(
    stepsYaml([useA, unrelated, useG]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        run: dep
      - parallel:
          - name: A
            run: a
          - name: B
            run: b
      - name: UseA
        run: use-a
      - name: Unrelated
        run: unrelated
      - name: UseG
        run: use-g
`,
  );

  // cross-group cycle in contracted graph terminates priority calculation and throws
  const c1 = step({ name: "C1", run: "c1" });
  const c2 = step({ name: "C2", run: "c2" });
  const c3 = step.dependsOn(c1)({ name: "C3", run: "c3" });
  const c4 = step.dependsOn(c2)({ name: "C4", run: "c4" });
  assertThrows(
    () => stepsYaml([step.parallel(c1, c4), step.parallel(c3, c2)]),
    Error,
    "Cycle detected in step ordering",
  );
});

// --- background / wait / cancel ---

Deno.test("waitFor and cancel on the same background step keep declaration order", () => {
  setup();
  const server = step({ id: "server", run: "serve", background: true });

  assertEquals(
    stepsYaml([server, step.waitFor(server), step.cancel(server)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: serve
        background: true
      - wait: server
      - cancel: server
`,
  );
});

Deno.test("step.cancel pulls in the background step it targets", () => {
  setup();
  const server = step({ id: "server", run: "serve", background: true });

  assertEquals(
    stepsYaml([{ name: "First", run: "f" }, step.cancel(server)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: First
        run: f
      - id: server
        run: serve
        background: true
      - cancel: server
`,
  );
});

Deno.test("a wait step inherits the deps of a conditional background target", () => {
  setup();
  const prepare = step({ name: "Prepare", run: "p" });
  const server = step.dependsOn(prepare).if(isBranch("main"))({
    id: "server",
    run: "serve",
    background: true,
  });

  assertEquals(
    stepsYaml([step.waitFor(server)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prepare
        if: github.ref == 'refs/heads/main'
        run: p
      - id: server
        if: github.ref == 'refs/heads/main'
        run: serve
        background: true
      - wait: server
`,
  );
});

Deno.test("a wait step with an empty target list throws", () => {
  setup();
  assertThrows(
    () => step({ name: "W", wait: [] }),
    Error,
    "A wait step must reference at least one step.",
  );
});

Deno.test("step.waitFor rejects a target that is a group of steps", () => {
  setup();
  const group = step(
    { id: "a", run: "a", background: true },
    { id: "b", run: "b", background: true },
  );

  assertThrows(
    () => step.waitFor(group),
    Error,
    "step.waitFor() requires each referenced step to have an explicit id",
  );
});

Deno.test("wait and cancel omit always-false targets and reject targets outside the job", () => {
  setup();
  const dropped = step.if(conditions.isFalse())({
    id: "dropped",
    run: "serve",
    background: true,
  });
  const active = step({ id: "active", run: "serve-active", background: true });
  const testStep = step({ name: "Test", run: "npm test" });

  // single always-false target: wait and cancel are omitted cleanly
  assertEquals(
    stepsYaml([
      dropped,
      testStep,
      step.waitFor(dropped),
      step.cancel(dropped),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: npm test
`,
  );

  // mixed targets: only surviving target remains in wait
  assertEquals(
    stepsYaml([
      dropped,
      active,
      testStep,
      step.waitFor(dropped, active),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: active
        run: serve-active
        background: true
      - name: Test
        run: npm test
      - wait: active
`,
  );

  // always-false StepRef wrapping a background step that is live elsewhere in
  // the job does not emit wait/cancel for the disabled ref (or before it starts)
  const server = step({ id: "server", run: "serve", background: true });
  const disabledServer = step.if(conditions.isFalse())(server);
  assertEquals(
    stepsYaml([
      step.waitFor(disabledServer),
      step.cancel(disabledServer),
      server,
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: serve
        background: true
`,
  );
  assertEquals(
    stepsYaml([
      step.waitFor(disabledServer, active),
      server,
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: active
        run: serve-active
        background: true
      - wait: active
      - id: server
        run: serve
        background: true
`,
  );
  assertEquals(
    stepsYaml([
      step.waitFor(disabledServer, server),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - id: server
        run: serve
        background: true
      - wait: server
`,
  );

  // direct wait/cancel config referencing a step not in the job throws
  const outside = step({ id: "outside", run: "serve", background: true });
  assertThrows(
    () => stepsYaml([testStep, step({ wait: outside })]),
    Error,
    'Job "j" wait step references step "outside", which is not one of the job\'s steps.',
  );
  assertThrows(
    () => stepsYaml([testStep, step({ wait: [outside, active] }), active]),
    Error,
    'Job "j" wait step references step "outside", which is not one of the job\'s steps.',
  );
  assertThrows(
    () => stepsYaml([testStep, step({ cancel: outside })]),
    Error,
    'Job "j" cancel step references step "outside", which is not one of the job\'s steps.',
  );

  // always-false wait step referencing an outside target does not throw
  assertEquals(
    stepsYaml([
      testStep,
      step({ wait: outside, if: conditions.isFalse() }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: npm test
`,
  );

  // dropped wait/cancel does not pull in condition sources, standalone deps,
  // or strip conditions from shared conditional deps
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const standalonePrep = step({ name: "StandalonePrep", run: "prep1" });
  const sharedPrep = step({ name: "SharedPrep", run: "prep2" });
  assertEquals(
    stepsYaml([
      step.if(isBranch("main"))(sharedPrep),
      step.waitFor(dropped)
        .if(check.outputs.ok.equals("true"))
        .dependsOn(standalonePrep, sharedPrep),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: SharedPrep
        if: github.ref == 'refs/heads/main'
        run: prep2
`,
  );

  // composite wrapping dropped wait/cancel steps does not leak standalone deps
  // or strip conditions from shared deps
  assertEquals(
    stepsYaml([
      step.if(isBranch("main"))(sharedPrep),
      step.dependsOn(standalonePrep, sharedPrep)(
        step.waitFor(dropped),
        step.cancel(dropped),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: SharedPrep
        if: github.ref == 'refs/heads/main'
        run: prep2
`,
  );

  // composite mixing a dropped wait step with a conditional sibling gates its dep on the sibling
  assertEquals(
    stepsYaml([
      step.dependsOn(standalonePrep)(
        step.waitFor(dropped),
        step.if(isBranch("main"))({ name: "Deploy", run: "deploy" }),
      ),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: StandalonePrep
        if: github.ref == 'refs/heads/main'
        run: prep1
      - name: Deploy
        if: github.ref == 'refs/heads/main'
        run: deploy
`,
  );

  // dropped wait step referencing an external job output does not infer needs
  const producer = step({ id: "p", run: "echo ok", outputs: ["ok"] });
  const external = job("external", {
    runsOn: "ubuntu-latest",
    steps: [producer],
    outputs: { ok: producer.outputs.ok },
  });
  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        job("j", {
          runsOn: "ubuntu-latest",
          steps: [
            testStep,
            step.waitFor(dropped).if(external.outputs.ok.equals("true")),
          ],
        }),
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Test
        run: npm test
`,
  );

  // composite action uses action wording for missing targets
  assertThrows(
    () =>
      action({
        name: "my-action",
        description: "test",
        steps: [
          step({ name: "Test", run: "npm test", shell: "bash" }),
          step({ wait: outside }),
        ],
      }).toYamlString(),
    Error,
    'Action "my-action" wait step references step "outside", which is not one of the action\'s steps.',
  );
});

// --- artifacts ---

Deno.test("a download declared before its upload still infers needs", () => {
  setup();
  const dist = artifact("dist");
  // the download step is created first — needs inference must still find the upload
  const download = dist.download();
  const upload = dist.upload({ path: "out" });

  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        job("build", { runsOn: "ubuntu-latest", steps: [upload] }),
        job("test", { runsOn: "ubuntu-latest", steps: [download] }),
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact dist
        uses: actions/upload-artifact@v7
        with:
          name: dist
          path: out
  test:
    needs:
      - build
    runs-on: ubuntu-latest
    steps:
      - name: Download artifact dist
        uses: actions/download-artifact@v8
        with:
          name: dist
`,
  );
});

Deno.test("an artifact uses separate upload and download versions", () => {
  setup();
  const dist = artifact("dist", { version: { upload: "v5", download: "v6" } });

  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        job("build", {
          runsOn: "ubuntu-latest",
          steps: [dist.upload({ path: "out" })],
        }),
        job("test", { runsOn: "ubuntu-latest", steps: [dist.download()] }),
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact dist
        uses: actions/upload-artifact@v5
        with:
          name: dist
          path: out
  test:
    needs:
      - build
    runs-on: ubuntu-latest
    steps:
      - name: Download artifact dist
        uses: actions/download-artifact@v6
        with:
          name: dist
`,
  );
});

Deno.test("an artifact version object accepts full action refs and optional sides", () => {
  setup();
  const full = artifact("full", {
    version: {
      upload: "actions/upload-artifact@v7.0.2",
      download: "my-org/download-artifact@v8.0.2",
    },
  });
  const uploadOnly = artifact("a", {
    version: { upload: "$/.github/actions/upload" },
  });
  const downloadOnly = artifact("b", {
    version: { download: "feature/branch" },
  });

  assertEquals(
    stepsYaml([
      full.upload({ path: "out" }),
      full.download(),
      uploadOnly.upload({ path: "out" }),
      uploadOnly.download(),
      downloadOnly.upload({ path: "out" }),
      downloadOnly.download(),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact full
        uses: actions/upload-artifact@v7.0.2
        with:
          name: full
          path: out
      - name: Download artifact full
        uses: my-org/download-artifact@v8.0.2
        with:
          name: full
      - name: Upload artifact a
        uses: $/.github/actions/upload
        with:
          name: a
          path: out
      - name: Download artifact a
        uses: actions/download-artifact@v8
        with:
          name: a
      - name: Upload artifact b
        uses: actions/upload-artifact@v7
        with:
          name: b
          path: out
      - name: Download artifact b
        uses: actions/download-artifact@feature/branch
        with:
          name: b
`,
  );
});

Deno.test("an artifact rejects a full action ref passed as a single version string", () => {
  assertThrows(
    () => artifact("dist", { version: "actions/upload-artifact@v7" }),
    Error,
    "Pass full action references via `version: { upload, download }` instead of a single string.",
  );
});

Deno.test("mutating the version object passed to artifact does not affect it", () => {
  setup();
  const version = {
    upload: "actions/upload-artifact@v5",
    download: "v6",
  };
  const dist = artifact("dist", { version });
  version.upload = "actions/upload-artifact@v99";
  version.download = "v99";

  assertEquals(
    stepsYaml([dist.upload({ path: "out" }), dist.download()]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact dist
        uses: actions/upload-artifact@v5
        with:
          name: dist
          path: out
      - name: Download artifact dist
        uses: actions/download-artifact@v6
        with:
          name: dist
`,
  );
});

Deno.test("a download needs every job that uploads the artifact", () => {
  setup();
  const dist = artifact("dist");

  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        job("linux", {
          runsOn: "ubuntu-latest",
          steps: [dist.upload({ path: "linux" })],
        }),
        job("macos", {
          runsOn: "macos-latest",
          steps: [dist.upload({ path: "macos" })],
        }),
        job("publish", { runsOn: "ubuntu-latest", steps: [dist.download()] }),
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  linux:
    runs-on: ubuntu-latest
    steps:
      - name: Upload artifact dist
        uses: actions/upload-artifact@v7
        with:
          name: dist
          path: linux
  macos:
    runs-on: macos-latest
    steps:
      - name: Upload artifact dist
        uses: actions/upload-artifact@v7
        with:
          name: dist
          path: macos
  publish:
    needs:
      - linux
      - macos
    runs-on: ubuntu-latest
    steps:
      - name: Download artifact dist
        uses: actions/download-artifact@v8
        with:
          name: dist
`,
  );
});

Deno.test("an artifact name interpolating a matrix value carries into both steps", () => {
  setup();
  const matrix = job.defineMatrix({ os: ["ubuntu-latest", "macos-latest"] });
  const dist = artifact(`dist-${matrix.os}`);

  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        job("build", {
          runsOn: matrix.os,
          strategy: { matrix },
          steps: [dist.upload({ path: "out" })],
        }),
        job("publish", {
          runsOn: "ubuntu-latest",
          steps: [dist.download({ dirPath: "in" })],
        }),
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  build:
    runs-on: '\${{ matrix.os }}'
    strategy:
      matrix:
        os:
          - ubuntu-latest
          - macos-latest
    steps:
      - name: 'Upload artifact dist-\${{ matrix.os }}'
        uses: actions/upload-artifact@v7
        with:
          name: 'dist-\${{ matrix.os }}'
          path: out
  publish:
    needs:
      - build
    runs-on: ubuntu-latest
    steps:
      - name: 'Download artifact dist-\${{ matrix.os }}'
        uses: actions/download-artifact@v8
        with:
          name: 'dist-\${{ matrix.os }}'
          path: in
`,
  );
});

// --- matrix ---

Deno.test("a matrix key that would shadow a Matrix member throws", () => {
  setup();
  assertThrows(
    () =>
      job.defineMatrix({ constructor: ["a", "b"] } as Record<string, unknown>),
    Error,
    'Matrix key "constructor" conflicts with a Matrix member',
  );
});

Deno.test("job.defineMatrix types include keys as a union across heterogeneous entries", () => {
  const matrix = job.defineMatrix({
    os: ["ubuntu-latest", "macos-latest"],
    include: [
      { os: "ubuntu-latest", use_sysroot: true },
      { os: "macos-latest", brew_pkg: "llvm" },
      { os: "windows-latest" },
    ],
  });

  assertEquals(matrix.os.expression, "matrix.os");
  assertEquals(matrix.use_sysroot.expression, "matrix.use_sysroot");
  assertEquals(matrix.brew_pkg.expression, "matrix.brew_pkg");
  // @ts-expect-error undeclared key is not on the typed matrix
  void matrix.nonexistent;

  const emptyInclude = job.defineMatrix({ os: ["ubuntu-latest"], include: [] });
  assertEquals(emptyInclude.os.expression, "matrix.os");
  // @ts-expect-error empty include does not widen keys to string
  void emptyInclude.nonexistent;
});

Deno.test("non-identifier matrix keys and output names use bracket index notation", () => {
  const matrix = job.defineMatrix({
    "node.version": [18, 20],
    "32bit": [true, false],
    "os-name": ["ubuntu-latest"],
  });
  assertEquals(matrix["node.version"].expression, "matrix['node.version']");
  assertEquals(matrix["32bit"].expression, "matrix['32bit']");
  assertEquals(matrix["os-name"].expression, "matrix.os-name");

  const producer = step({
    id: "get.info",
    run: "echo",
    outputs: ["build.version", "plain-out"],
  });
  assertEquals(
    producer.outputs["build.version"].expression,
    "steps['get.info'].outputs['build.version']",
  );
  assertEquals(
    producer.outputs["plain-out"].expression,
    "steps['get.info'].outputs.plain-out",
  );

  const build = job("build", {
    runsOn: "ubuntu-latest",
    steps: [producer],
    outputs: { "pkg.ver": producer.outputs["build.version"] },
  });
  assertEquals(
    build.outputs["pkg.ver"].expression,
    "needs.build.outputs['pkg.ver']",
  );
});

Deno.test("matrixDefOf exposes the unserialized definition and its sources", () => {
  setup();
  const produce = step({
    id: "produce",
    run: "echo versions",
    outputs: ["versions"],
  });
  const matrix = job.defineMatrix({
    version: fromJSON(produce.outputs.versions),
  });

  // toYaml has already flattened the expression to a string, so needs
  // inference has to read the definition through matrixDefOf instead
  assertEquals(matrix[internal.toYaml](), {
    version: "${{ fromJSON(steps.produce.outputs.versions) }}",
  });
  const def = matrixDefOf(matrix);
  assertEquals(Object.keys(def), ["version"]);
  assertEquals([...(def.version as ExpressionValue)[internal.allSources]], [
    produce,
  ]);
});

Deno.test("a matrix built from a job output infers needs on that job", () => {
  setup();
  const produce = step({
    id: "produce",
    run: "echo versions",
    outputs: ["versions"],
  });
  const setupJob = job("setup", {
    runsOn: "ubuntu-latest",
    steps: [produce],
    outputs: { versions: produce.outputs.versions },
  });
  const matrix = job.defineMatrix({
    version: fromJSON(setupJob.outputs.versions),
  });

  assertEquals(
    workflow({
      name: "test",
      on: {},
      jobs: [
        setupJob,
        job("test", {
          runsOn: "ubuntu-latest",
          strategy: { matrix },
          steps: [step({ name: "Test", run: `test ${matrix.version}` })],
        }),
      ],
    }).toYamlString(),
    `name: test
on: {}
jobs:
  setup:
    runs-on: ubuntu-latest
    outputs:
      versions: '\${{ steps.produce.outputs.versions }}'
    steps:
      - id: produce
        run: echo versions
  test:
    needs:
      - setup
    runs-on: ubuntu-latest
    strategy:
      matrix:
        version: '\${{ fromJSON(needs.setup.outputs.versions) }}'
    steps:
      - name: Test
        run: 'test \${{ matrix.version }}'
`,
  );
});

// --- Step / StepRef units ---

Deno.test("Step.toYaml omits generated ids and honours an effective condition", () => {
  setup();
  const generated = step({ name: "Generated", run: "g" });
  assertEquals(generated[internal.toYaml](), { name: "Generated", run: "g" });

  const explicit = step({ id: "explicit", name: "Explicit", run: "e" });
  assertEquals(explicit[internal.toYaml](), {
    name: "Explicit",
    id: "explicit",
    run: "e",
  });

  const conditional = step({ name: "C", run: "c", if: isBranch("main") });
  assertEquals(conditional[internal.toYaml](isTag()), {
    name: "C",
    if: "startsWith(github.ref, 'refs/tags/')",
    run: "c",
  });
});

Deno.test("StepRef modifiers return new refs and accumulate", () => {
  setup();
  const dep = step({ name: "Dep", run: "d" });
  const other = step({ name: "Other", run: "o" });
  const base = step({ name: "Base", run: "b" });

  const withDep = base.dependsOn(dep);
  const withBoth = withDep.dependsOn(other).if(isBranch("main"));

  assertEquals(withDep instanceof StepRef, true);
  assertEquals(withDep.dependencies.length, 1);
  // the original ref is untouched
  assertEquals(withBoth.dependencies.length, 2);
  assertEquals(withDep.condition, undefined);
  assertEquals(withBoth.step, base);
  assertEquals(withBoth.id, base.id);
});

Deno.test("prefix builders wrapping a single StepRef preserve the underlying step", () => {
  setup();
  const dep = step({ name: "Dep", run: "dep" });

  // works inside step.parallel()
  const a = step.dependsOn(dep)({ name: "A", run: "a" });
  const b = step({ name: "B", run: "b" });
  assertEquals(
    stepsYaml([step.parallel(step.if(isBranch("main"))(a), b)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        if: github.ref == 'refs/heads/main'
        run: dep
      - parallel:
          - name: A
            if: github.ref == 'refs/heads/main'
            run: a
          - name: B
            run: b
`,
  );

  // works with step.waitFor() and step.cancel()
  const server = step.dependsOn(dep)({
    id: "server",
    run: "serve",
    background: true,
  });
  const condServer = step.if(isBranch("main"))(server);
  assertEquals(
    stepsYaml([step.waitFor(condServer), step.cancel(condServer)]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        if: github.ref == 'refs/heads/main'
        run: dep
      - id: server
        if: github.ref == 'refs/heads/main'
        run: serve
        background: true
      - wait: server
      - cancel: server
`,
  );

  // preserves .id, .config, .step, and typed .outputs
  const gen = step.dependsOn(dep)({
    id: "gen",
    run: "echo x=1 >> $GITHUB_OUTPUT",
    outputs: ["x"],
  });
  const condGen: StepRef<"x"> = step.if(isBranch("main"))(gen);
  assertEquals(condGen.step, gen.step);
  assertEquals(condGen.id, "gen");
  assertEquals(condGen.config, gen.config);
  assertEquals(condGen.outputs.x.expression, "steps.gen.outputs.x");
  // @ts-expect-error undeclared output is not on StepRef<"x">
  void condGen.outputs.other;

  // merges outer and inner conditions in order without mutating the inner ref
  const inner = step.if(isTag())({ name: "Inner", run: "i" });
  const outer = step.if(isBranch("main"))(inner);
  assertEquals(
    inner.condition?.toString(),
    "${{ startsWith(github.ref, 'refs/tags/') }}",
  );
  assertEquals(
    stepsYaml([outer]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Inner
        if: 'github.ref == ''refs/heads/main'' && startsWith(github.ref, ''refs/tags/'')'
        run: i
`,
  );

  // preserves ref.condition when outer builder adds only deps, and merges comesAfter
  const afterTarget = step({ name: "First", run: "first" });
  const condWithDep = step.dependsOn(dep)(
    step.if(isBranch("main"))({
      name: "Work",
      run: "work",
    }),
  );
  const condWithAfter = step.comesAfter(afterTarget)(condWithDep);
  assertEquals(
    stepsYaml([condWithAfter, afterTarget]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        if: github.ref == 'refs/heads/main'
        run: dep
      - name: First
        run: first
      - name: Work
        if: github.ref == 'refs/heads/main'
        run: work
`,
  );

  // wrapping a StepRef around a composite preserves composite semantics
  const groupRef = step.dependsOn(dep)(
    { name: "G1", run: "g1" },
    { name: "G2", run: "g2" },
  );
  const condGroup = step.if(isBranch("main"))(groupRef);
  assertEquals(
    stepsYaml([condGroup]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        if: github.ref == 'refs/heads/main'
        run: dep
      - name: G1
        if: github.ref == 'refs/heads/main'
        run: g1
      - name: G2
        if: github.ref == 'refs/heads/main'
        run: g2
`,
  );
  assertThrows(
    () => stepsYaml([step.parallel(condGroup, b)]),
    Error,
    "A parallel group member cannot itself be a group of steps",
  );

  const parRef = step.dependsOn(dep).parallel(
    { name: "P1", run: "p1" },
    { name: "P2", run: "p2" },
  );
  const condPar = step.if(isBranch("main"))(parRef);
  assertEquals(
    stepsYaml([condPar]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Dep
        if: github.ref == 'refs/heads/main'
        run: dep
      - parallel:
          - name: P1
            if: github.ref == 'refs/heads/main'
            run: p1
          - name: P2
            if: github.ref == 'refs/heads/main'
            run: p2
`,
  );
  assertThrows(
    () => stepsYaml([step.parallel(condPar, b)]),
    Error,
    "Parallel groups cannot be nested.",
  );
});

Deno.test("Step.kind and children describe composites", () => {
  setup();
  const leaf = step({ name: "Leaf", run: "l" });
  assertEquals(leaf.kind, "sequential");
  assertEquals(leaf.children.length, 0);

  const group = step.parallel(leaf, { name: "Other", run: "o" });
  assertEquals(group instanceof Step, true);
  assertEquals(group.kind, "parallel");
  assertEquals(group.children.length, 2);
});

Deno.test("a step declaring outputs requires an explicit id", () => {
  setup();
  assertThrows(
    () => step({ run: "echo", outputs: ["value"] }),
    Error,
    "Step with outputs must have an explicit id",
  );

  const withId = step({ id: "producer", run: "echo", outputs: ["value"] });
  assertEquals(
    withId.outputs.value.toString(),
    "${{ steps.producer.outputs.value }}",
  );
});

Deno.test("resetStepCounter makes generated ids reproducible", () => {
  setup();
  const first = step({ name: "A", run: "a" }).id;
  setup();
  const second = step({ name: "A", run: "a" }).id;
  assertEquals(first, second);
  assertEquals(first.startsWith("_step_"), true);
});

Deno.test("resetStepCounter leaves the config memo table intact", () => {
  setup();
  const config = { name: "A", run: "a" };
  const before = step(config);
  assertEquals(before.id, "_step_0");

  setup();
  // the config keeps the step it already produced, id included
  assertEquals(step(config), before);
  assertEquals(before.id, "_step_0");

  // a fresh config restarts numbering, so the generated ids now collide —
  // harmless, since generated ids never reach the YAML and steps are keyed
  // by object identity, not by id
  const other = step({ name: "B", run: "b" });
  assertEquals(other.id, "_step_0");
  assertEquals(other === before, false);

  assertEquals(
    stepsYaml([before, other]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        run: a
      - name: B
        run: b
`,
  );
});

Deno.test("cross-job deps are exposed as a copy, not the artifact's own list", () => {
  setup();
  const dist = artifact("dist");
  const upload = dist.upload({ path: "out" });
  const download = dist.download();

  const deps = crossJobDepsOf(download);
  assertEquals(deps, [upload]);

  // mutating what the accessor handed back must not corrupt the artifact
  (deps as Step<string>[]).push(new Step({ run: "injected" }));
  assertEquals(crossJobDepsOf(download), [upload]);
});

Deno.test("composite, parallel, wait, and cancel steps do not expose phantom outputs", () => {
  setup();
  const producer = step({
    id: "prod",
    run: "echo x=1 >> $GITHUB_OUTPUT",
    outputs: ["x"],
  });
  const server = step({ id: "server", run: "serve", background: true });

  // single-arg step(existingStep) preserves its output keys
  const sameProducer: Step<"x"> = step(producer);
  assertEquals(sameProducer, producer);
  assertEquals(sameProducer.outputs.x.expression, "steps.prod.outputs.x");

  // single-arg step(StepRef) wraps into a composite with no outputs
  const wrappedRef = step(producer.if(isBranch("main")));
  assertEquals(wrappedRef.outputs, {});
  // @ts-expect-error composite wrapping a StepRef has no outputs
  void wrappedRef.outputs.x;

  // multi-arg step() returns Step (O = never, no phantom outputs)
  const combined = step(
    { id: "a", run: "echo x=1 >> $GITHUB_OUTPUT", outputs: ["x"] },
    { name: "b", run: "echo done" },
  );
  assertEquals(combined.outputs, {});
  // @ts-expect-error composites have no outputs
  void combined.outputs.x;

  // parallel / waitFor / waitForAll / cancel / builder.parallel infer Step / StepRef (O = never)
  const par = step.parallel({ run: "a" }, { run: "b" });
  const parRef = step.dependsOn(server).parallel(
    { run: "a" },
    { run: "b" },
  );
  const wait = step.waitFor(server);
  const waitAll = step.waitForAll();
  const cancel = step.cancel(server);

  // @ts-expect-error parallel step has no outputs
  void par.outputs.anything;
  // @ts-expect-error builder.parallel ref has no outputs
  void parRef.outputs.anything;
  // @ts-expect-error waitFor ref has no outputs
  void wait.outputs.anything;
  // @ts-expect-error waitForAll step has no outputs
  void waitAll.outputs.anything;
  // @ts-expect-error cancel ref has no outputs
  void cancel.outputs.anything;

  assertEquals(
    [
      par.outputs,
      parRef.outputs,
      wait.outputs,
      waitAll.outputs,
      cancel.outputs,
    ],
    [{}, {}, {}, {}, {}],
  );
});

Deno.test("StepLike and parallel accept plain step configs that declare outputs", () => {
  setup();
  const produceCfg = {
    id: "produce",
    name: "Produce",
    run: "echo x=1 >> $GITHUB_OUTPUT",
    outputs: ["x"] as const,
  };
  const produce = step(produceCfg);
  const consume = step.dependsOn(produceCfg)({
    name: "Consume",
    if: produce.outputs.x.equals("1"),
    run: "echo $X",
  });
  const after = step.comesAfter(produceCfg)({
    name: "After",
    run: "echo after",
  });

  assertEquals(
    stepsYaml([after, consume, produceCfg]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Produce
        id: produce
        run: echo x=1 >> $GITHUB_OUTPUT
      - name: After
        run: echo after
      - name: Consume
        if: steps.produce.outputs.x == '1'
        run: echo $X
`,
  );

  const prep = step({ name: "Prep", run: "prep" });
  assertEquals(
    stepsYaml([step.parallel(produceCfg, { name: "Other", run: "other" })]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - name: Produce
            id: produce
            run: echo x=1 >> $GITHUB_OUTPUT
          - name: Other
            run: other
`,
  );
  assertEquals(
    stepsYaml([
      step.dependsOn(prep).parallel(produceCfg, {
        name: "Other",
        run: "other",
      }),
    ]),
    `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Prep
        run: prep
      - parallel:
          - name: Produce
            id: produce
            run: echo x=1 >> $GITHUB_OUTPUT
          - name: Other
            run: other
`,
  );
});

Deno.test("Step.outputs handles __proto__ without mutating its prototype", () => {
  setup();
  const s = step({
    id: "s",
    run: "echo __proto__=1 >> $GITHUB_OUTPUT",
    outputs: ["__proto__"] as const,
  });

  assertEquals(Object.hasOwn(s.outputs, "__proto__"), true);
  assertEquals(Object.keys(s.outputs), ["__proto__"]);
  assertEquals(
    s.outputs["__proto__"].expression,
    "steps.s.outputs.__proto__",
  );
  assertEquals(Object.prototype.toString.call(s.outputs), "[object Object]");
  assertEquals(s.outputs.toString(), "[object Object]");
});

Deno.test("condition-source propagation preserves StepRef conditions on dependsOn targets", () => {
  setup();
  const linux = expr("runner.os").equals("Linux");
  const arm64 = expr("runner.arch").equals("ARM64");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");

  // 1. unconditional consumer widens build, but conditional dep keeps linux guard
  {
    const setupLinux = step({ name: "SetupLinux", run: "setup-linux" });
    const build = step.dependsOn(step.if(linux)(setupLinux))({
      id: "build",
      name: "Build",
      run: "build",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: build.outputs.ok.equals("true"),
      run: "deploy",
    });

    assertEquals(
      stepsYaml([step.if(isTag())(build), deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: SetupLinux
        if: runner.os == 'Linux'
        run: setup-linux
      - name: Build
        id: build
        run: build
      - name: Deploy
        if: steps.build.outputs.ok == 'true'
        run: deploy
`,
    );

    // 2. conditional consumer widens build to (isTag || isMain), dep gets (isTag || isMain) && linux
    assertEquals(
      stepsYaml([step.if(isTag())(build), step.if(isBranch("main"))(deploy)]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: SetupLinux
        if: 'runner.os == ''Linux'' && (startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'')'
        run: setup-linux
      - name: Build
        id: build
        if: 'startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'''
        run: build
      - name: Deploy
        if: github.ref == 'refs/heads/main' && steps.build.outputs.ok == 'true'
        run: deploy
`,
    );
  }

  // 3. composite and parallel group conditional deps keep each member's relative condition
  {
    const a = step({ name: "A", run: "a" });
    const b = step({ name: "B", run: "b" });
    const p1 = step({ name: "P1", run: "p1" });
    const p2 = step({ name: "P2", run: "p2" });
    const groupDep = step.if(linux)(step.if(arm64)(a), b);
    const parDep = step.if(linux).parallel(p1, p2);
    const build = step.dependsOn(groupDep, parDep)({
      id: "build",
      name: "Build",
      run: "build",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: build.outputs.ok.equals("true"),
      run: "deploy",
    });

    assertEquals(
      stepsYaml([step.if(isTag())(build), deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: A
        if: runner.os == 'Linux' && runner.arch == 'ARM64'
        run: a
      - name: B
        if: runner.os == 'Linux'
        run: b
      - parallel:
          - name: P1
            if: runner.os == 'Linux'
            run: p1
          - name: P2
            if: runner.os == 'Linux'
            run: p2
      - name: Build
        id: build
        run: build
      - name: Deploy
        if: steps.build.outputs.ok == 'true'
        run: deploy
`,
    );
  }

  // 4. mixed conditional and unconditional edges to the same dep: unconditional dominates
  {
    const shared = step({ name: "Shared", run: "s" });
    const build = step.dependsOn(step.if(linux)(shared), shared)({
      id: "build",
      name: "Build",
      run: "build",
      outputs: ["ok"],
    });
    const deploy = step.if(isBranch("main"))({
      name: "Deploy",
      if: build.outputs.ok.equals("true"),
      run: "deploy",
    });

    assertEquals(
      stepsYaml([step.if(isTag())(build), deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Shared
        if: 'startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'''
        run: s
      - name: Build
        id: build
        if: 'startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'''
        run: build
      - name: Deploy
        if: github.ref == 'refs/heads/main' && steps.build.outputs.ok == 'true'
        run: deploy
`,
    );
  }

  // 5. chained conditional deps preserve each hop's relative condition
  {
    const inner = step({ name: "Inner", run: "inner" });
    const mid = step.dependsOn(step.if(arm64)(inner))({
      name: "Mid",
      run: "mid",
    });
    const build = step.dependsOn(step.if(linux)(mid))({
      id: "build",
      name: "Build",
      run: "build",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: build.outputs.ok.equals("true"),
      run: "deploy",
    });

    assertEquals(
      stepsYaml([step.if(isTag())(build), deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Inner
        if: runner.os == 'Linux' && runner.arch == 'ARM64'
        run: inner
      - name: Mid
        if: runner.os == 'Linux'
        run: mid
      - name: Build
        id: build
        run: build
      - name: Deploy
        if: steps.build.outputs.ok == 'true'
        run: deploy
`,
    );
  }

  // 6. step-output edge condition keeps check on target without leaking onto target's own dep
  {
    const check = step({
      id: "check",
      name: "Check",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const subDep = step({ name: "SubDep", run: "sub" });
    const mid = step.dependsOn(subDep)({ name: "Mid", run: "mid" });
    const build = step.dependsOn(step.if(check.outputs.ok.equals("true"))(mid))(
      {
        id: "build",
        name: "Build",
        run: "build",
        outputs: ["v"],
      },
    );
    const deploy = step.if(isBranch("main"))({
      name: "Deploy",
      if: build.outputs.v.equals("1"),
      run: "deploy",
    });

    assertEquals(
      stepsYaml([step.if(isTag())(build), deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: SubDep
        if: 'startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'''
        run: sub
      - name: Check
        id: check
        if: 'startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'''
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Mid
        if: 'steps.check.outputs.ok == ''true'' && (startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'')'
        run: mid
      - name: Build
        id: build
        if: 'startsWith(github.ref, ''refs/tags/'') || github.ref == ''refs/heads/main'''
        run: build
      - name: Deploy
        if: github.ref == 'refs/heads/main' && steps.build.outputs.v == '1'
        run: deploy
`,
    );
  }

  // 7. absorbed step-output edge condition is discovered when widening resurrects it
  {
    const check = step({
      id: "check",
      name: "Check",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const helper = step({ name: "Helper", run: "helper" });
    const build = step.dependsOn(
      step.if(x.or(check.outputs.ok.equals("true")))(helper),
    )({
      id: "build",
      name: "Build",
      run: "build",
      outputs: ["v"],
    });
    const deploy = step.if(y)({
      name: "Deploy",
      if: build.outputs.v.equals("1"),
      run: "deploy",
    });

    const out = stepsYaml([step.if(x)(build), deploy]);
    assertStringIncludes(out, "- name: Check\n        id: check");
    assertEquals(
      out.indexOf("- name: Check\n") < out.indexOf("- name: Helper\n"),
      true,
    );
    assertStringIncludes(
      out,
      `      - name: Check
        id: check
        if: matrix.x == '1' || matrix.y == '1'`,
    );
    assertStringIncludes(
      out,
      `      - name: Helper
        if: matrix.x == '1' || (matrix.y == '1' && steps.check.outputs.ok == 'true')`,
    );
  }

  // 8. status-check edge condition on a dep that is also a live condition source
  {
    const check = step({
      id: "check",
      name: "Check",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const buildBase = step({
      id: "build",
      name: "Build",
      if: check.outputs.ok.equals("true"),
      run: "build",
      outputs: ["v"],
    });
    const deploy = step.if(isBranch("main"))({
      name: "Deploy",
      if: buildBase.outputs.v.equals("1"),
      run: "deploy",
    });

    const out = stepsYaml([
      step.if(isTag()).dependsOn(step.if(conditions.status.failure())(check))(
        buildBase,
      ),
      deploy,
    ]);
    assertStringIncludes(
      out,
      `      - name: Check
        id: check
        if: '(startsWith(github.ref, ''refs/tags/'') && failure()) || (success() && startsWith(github.ref, ''refs/tags/'')) || (success() && github.ref == ''refs/heads/main'') || (github.ref == ''refs/heads/main'' && failure())'`,
    );

    const buildRef = step.dependsOn(
      step.if(conditions.status.failure())(check),
    )({
      id: "build_ref",
      name: "BuildRef",
      if: check.outputs.ok.equals("true"),
      run: "build",
      outputs: ["v"],
    });
    const deployRef = step.if(isBranch("main"))({
      name: "DeployRef",
      if: buildRef.outputs.v.equals("1"),
      run: "deploy",
    });
    const outRef = stepsYaml([step.if(isTag())(buildRef), deployRef]);
    assertStringIncludes(
      outRef,
      `      - name: Check
        id: check
        if: '(startsWith(github.ref, ''refs/tags/'') && failure()) || (github.ref == ''refs/heads/main'' && failure()) || (success() && startsWith(github.ref, ''refs/tags/'')) || (success() && github.ref == ''refs/heads/main'')'`,
    );
  }

  // 9. unconditional widening across an OR dep edge absorbs the initial outer && (A || B)
  //    branch (1-hop, 2-hop, composite dep) without leaking dead job/step sources
  {
    const setupStep = step({ name: "Setup", run: "setup" });
    const build = step.dependsOn(step.if(linux.or(arm64))(setupStep))({
      id: "build",
      name: "Build",
      run: "build",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: build.outputs.ok.equals("true"),
      run: "deploy",
    });

    assertEquals(
      stepsYaml([step.if(isTag())(build), deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        if: runner.os == 'Linux' || runner.arch == 'ARM64'
        run: setup
      - name: Build
        id: build
        run: build
      - name: Deploy
        if: steps.build.outputs.ok == 'true'
        run: deploy
`,
    );

    // 2-hop chain across OR edge
    const subDep = step({ name: "SubDep", run: "sub" });
    const mid = step.dependsOn(subDep)({ name: "Mid", run: "mid" });
    const build2 = step.dependsOn(step.if(linux.or(arm64))(mid))({
      id: "build2",
      name: "Build2",
      run: "build2",
      outputs: ["ok"],
    });
    const deploy2 = step({
      name: "Deploy2",
      if: build2.outputs.ok.equals("true"),
      run: "deploy2",
    });
    assertEquals(
      stepsYaml([step.if(isTag())(build2), deploy2]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: SubDep
        if: runner.os == 'Linux' || runner.arch == 'ARM64'
        run: sub
      - name: Mid
        if: runner.os == 'Linux' || runner.arch == 'ARM64'
        run: mid
      - name: Build2
        id: build2
        run: build2
      - name: Deploy2
        if: steps.build2.outputs.ok == 'true'
        run: deploy2
`,
    );

    // composite dep with conditional children
    const compSetup = step({ name: "CompSetup", run: "cs" });
    const c1 = step.if(linux)({ name: "C1", run: "c1" });
    const c2 = step.if(arm64)({ name: "C2", run: "c2" });
    const comp = step.dependsOn(compSetup)(c1, c2);
    const build3 = step.dependsOn(comp)({
      id: "build3",
      name: "Build3",
      run: "build3",
      outputs: ["ok"],
    });
    const deploy3 = step({
      name: "Deploy3",
      if: build3.outputs.ok.equals("true"),
      run: "deploy3",
    });
    assertEquals(
      stepsYaml([step.if(isTag())(build3), deploy3]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: CompSetup
        if: runner.os == 'Linux' || runner.arch == 'ARM64'
        run: cs
      - name: C1
        if: runner.os == 'Linux'
        run: c1
      - name: C2
        if: runner.arch == 'ARM64'
        run: c2
      - name: Build3
        id: build3
        run: build3
      - name: Deploy3
        if: steps.build3.outputs.ok == 'true'
        run: deploy3
`,
    );

    // no spurious needs: job dependency when outer guard comes from another job
    const prevJob = job("prev", {
      runsOn: "ubuntu-latest",
      steps: [
        step({
          id: "out",
          run: "echo flag=true >> $GITHUB_OUTPUT",
          outputs: ["flag"],
        }),
      ],
      outputs: { flag: expr("steps.out.outputs.flag") },
    });
    const wfYaml = workflow({
      name: "test",
      on: {},
      jobs: [
        prevJob,
        job("consumer", {
          runsOn: "ubuntu-latest",
          steps: [step.if(prevJob.outputs.flag.equals("true"))(build), deploy],
        }),
      ],
    }).toYamlString();
    assertEquals(wfYaml.includes("needs:"), false);

    // no spurious dead step pulled in when an absorbed branch references it
    const unused = step({
      id: "unused",
      name: "Unused",
      run: "echo flag=true >> $GITHUB_OUTPUT",
      outputs: ["flag"],
    });
    const noUnusedYaml = stepsYaml([
      step.if(unused.outputs.flag.equals("true"))(
        step.if(linux.or(arm64))(setupStep),
      ),
      step.if(isTag())(build),
      deploy,
    ]);
    assertEquals(noUnusedYaml.includes("Unused"), false);

    // OR-cover carries sources from matching disjunct branches onto surviving covers
    const check = step({
      id: "check",
      name: "Check",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedCheck = expr("steps.check.outputs.ok").equals("true");
    const target = step({ name: "Target", run: "t" });
    const carryOut = stepsYaml([
      step.if(isTag().and(check.outputs.ok.equals("true").or(arm64)))(target),
      step.if(untypedCheck)(target),
      step.if(arm64)(target),
    ]);
    assertStringIncludes(carryOut, "- name: Check\n        id: check");
    assertEquals(
      carryOut.indexOf("- name: Check\n") <
        carryOut.indexOf("- name: Target\n"),
      true,
    );
    assertStringIncludes(
      carryOut,
      "if: steps.check.outputs.ok == 'true' || runner.arch == 'ARM64'",
    );

    // OR-cover refuses to absorb when the disjunct carries wrapper-only sources
    const wrappedDisjunct = untypedCheck.or(arm64).not().and(
      new ExpressionValue(untypedCheck.or(arm64).toExpression(), check).not(),
    ).not();
    const keepWrapperOut = stepsYaml([
      step.if(isTag().and(wrappedDisjunct))(target),
      step.if(untypedCheck)(target),
      step.if(arm64)(target),
    ]);
    assertStringIncludes(keepWrapperOut, "- name: Check\n        id: check");
  }
});

Deno.test("auto-pulled condition-source steps absorb back-edges under propagated context", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");

  // 1. 2-step: u pulls in un-entered v under x; v's `x || u.u == '1'` absorbs u
  {
    const u = step({ id: "u", name: "U", run: "u", outputs: ["u"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(u.outputs.u.equals("1")),
      run: "v",
      outputs: ["v"],
    });

    assertEquals(
      stepsYaml([step.if(x.and(v.outputs.v.equals("1")))(u)]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        if: matrix.x == '1'
        run: v
      - name: U
        id: u
        if: matrix.x == '1' && steps.v.outputs.v == '1'
        run: u
`,
    );
  }

  // 2. multi-hop 3-step: u -> w -> v -> u where w and v are both un-entered
  {
    const u = step({ id: "u", name: "U", run: "u", outputs: ["u"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(u.outputs.u.equals("1")),
      run: "v",
      outputs: ["v"],
    });
    const w = step({
      id: "w",
      name: "W",
      if: v.outputs.v.equals("1"),
      run: "w",
      outputs: ["w"],
    });

    assertEquals(
      stepsYaml([step.if(x.and(w.outputs.w.equals("1")))(u)]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        if: matrix.x == '1'
        run: v
      - name: W
        id: w
        if: matrix.x == '1' && steps.v.outputs.v == '1'
        run: w
      - name: U
        id: u
        if: matrix.x == '1' && steps.w.outputs.w == '1'
        run: u
`,
    );
  }

  // 3. genuine un-entered cycle where propagated x does NOT absorb y || u.u still throws
  {
    const u = step({ id: "u", name: "U", run: "u", outputs: ["u"] });
    const v = step({
      id: "v",
      name: "V",
      if: y.or(u.outputs.u.equals("1")),
      run: "v",
      outputs: ["v"],
    });

    assertThrows(
      () => stepsYaml([step.if(x.and(v.outputs.v.equals("1")))(u)]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 4. un-entered SCC with two callers (x and y): y breaks absorption of u1 -> real cycle
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(u1.outputs.u1.equals("1")).or(u2.outputs.u2.equals("1")),
      run: "v",
      outputs: ["v"],
    });

    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(v.outputs.v.equals("1")))(u1),
          step.if(y.and(v.outputs.v.equals("1")))(u2),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 5. multi-caller un-entered SCC where all callers imply x resolves cleanly
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(u1.outputs.u1.equals("1")).or(u2.outputs.u2.equals("1")),
      run: "v",
      outputs: ["v"],
    });

    assertEquals(
      stepsYaml([
        step.if(x.and(v.outputs.v.equals("1")))(u1),
        step.if(x.and(y).and(v.outputs.v.equals("1")))(u2),
      ]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        if: matrix.x == '1'
        run: v
      - name: U1
        id: u1
        if: matrix.x == '1' && steps.v.outputs.v == '1'
        run: u1
      - name: U2
        id: u2
        if: matrix.x == '1' && matrix.y == '1' && steps.v.outputs.v == '1'
        run: u2
`,
    );
  }

  // 6. genuine un-entered cycle with always() still throws
  {
    const u = step({ id: "u", name: "U", run: "u", outputs: ["u"] });
    const v = step({
      id: "v",
      name: "V",
      if: conditions.status.always().or(u.outputs.u.equals("1")),
      run: "v",
      outputs: ["v"],
    });
    assertThrows(
      () => stepsYaml([step.if(v.outputs.v.equals("1"))(u)]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 7. upstream widening forwarded down dependsOn inside the SCC keeps a real cycle
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(u1.outputs.u1.equals("1")),
      run: "v",
      outputs: ["v"],
    });
    const u1WithDep = u1.dependsOn(step.if(v.outputs.v.equals("1"))(u2));
    const consumer = step.if(y)({
      name: "Consumer",
      if: u1.outputs.u1.equals("1"),
      run: "c",
    });

    assertThrows(
      () => stepsYaml([step.if(x)(u1WithDep), consumer]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 8. pending propagatedToNode (dependsOn) and in-graph SCC edges deliver status checks
  //    needed to absorb an un-entered back-edge
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(conditions.status.failure().and(u1.outputs.u1.equals("1"))),
      run: "v",
      outputs: ["v"],
    });
    const consumer = step.if(conditions.status.always().and(x))({
      name: "Consumer",
      if: u1.outputs.u1.equals("1"),
      run: "c",
    });

    const outDep = stepsYaml([
      step.if(x.and(y))(u1.dependsOn(step.if(v.outputs.v.equals("1"))(u2))),
      consumer,
    ]);
    assertStringIncludes(outDep, "- name: V\n        id: v");
    assertEquals(
      outDep.indexOf("- name: V\n") < outDep.indexOf("- name: U2\n") &&
        outDep.indexOf("- name: U2\n") < outDep.indexOf("- name: U1\n") &&
        outDep.indexOf("- name: U1\n") < outDep.indexOf("- name: Consumer\n"),
      true,
    );

    // in-graph-to-in-graph condition-source edge inside the SCC (both orders)
    const zInScc = expr("matrix.z").equals("1");
    for (
      const list of [
        [
          step.if(
            conditions.status.always().and(x).and(zInScc).and(
              u2.outputs.u2.equals("1"),
            ),
          )(
            u1,
          ),
          step.if(x.and(y).and(v.outputs.v.equals("1")))(u2),
        ],
        [
          step.if(x.and(y).and(v.outputs.v.equals("1")))(u2),
          step.if(
            conditions.status.always().and(x).and(zInScc).and(
              u2.outputs.u2.equals("1"),
            ),
          )(
            u1,
          ),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: V\n        id: v");
      assertEquals(
        out.indexOf("- name: V\n") < out.indexOf("- name: U2\n") &&
          out.indexOf("- name: U2\n") < out.indexOf("- name: U1\n"),
        true,
      );
    }
  }

  // 9. pinned resurrected edge + un-entered back-edge: acyclic resolves cleanly,
  //    genuine cycle throws (both dependsOn and in-graph variants)
  {
    const z = expr("matrix.z").equals("1");

    // acyclic dependsOn variant
    {
      const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
      const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
      const v = step({
        id: "v",
        name: "V",
        if: y.or(u1.outputs.u1.equals("1")),
        run: "v",
        outputs: ["v"],
      });
      const w = step({
        id: "w",
        name: "W",
        if: y.and(v.outputs.v.equals("1")),
        run: "w",
        outputs: ["w"],
      });
      const consumer = step.if(y)({
        name: "Consumer",
        if: u1.outputs.u1.equals("1"),
        run: "c",
      });

      const out = stepsYaml([
        step.if(x)(u1.dependsOn(step.if(x.or(w.outputs.w.equals("1")))(u2))),
        consumer,
      ]);
      assertStringIncludes(
        out,
        "- name: V\n        id: v\n        if: matrix.y == '1'",
      );
      assertEquals(
        out.indexOf("- name: V\n") < out.indexOf("- name: W\n") &&
          out.indexOf("- name: W\n") < out.indexOf("- name: U2\n") &&
          out.indexOf("- name: U2\n") < out.indexOf("- name: U1\n") &&
          out.indexOf("- name: U1\n") < out.indexOf("- name: Consumer\n"),
        true,
      );
    }

    // genuine-cycle dependsOn variant (v has z instead of y)
    {
      const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
      const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
      const v = step({
        id: "v",
        name: "V",
        if: z.or(u1.outputs.u1.equals("1")),
        run: "v",
        outputs: ["v"],
      });
      const w = step({
        id: "w",
        name: "W",
        if: y.and(v.outputs.v.equals("1")),
        run: "w",
        outputs: ["w"],
      });
      const consumer = step.if(y)({
        name: "Consumer",
        if: u1.outputs.u1.equals("1"),
        run: "c",
      });

      assertThrows(
        () =>
          stepsYaml([
            step.if(x)(
              u1.dependsOn(step.if(x.or(w.outputs.w.equals("1")))(u2)),
            ),
            consumer,
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // acyclic in-graph condition-source variant
    {
      const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
      const v = step({
        id: "v",
        name: "V",
        if: y.or(u1.outputs.u1.equals("1")),
        run: "v",
        outputs: ["v"],
      });
      const w = step({
        id: "w",
        name: "W",
        if: y.and(v.outputs.v.equals("1")),
        run: "w",
        outputs: ["w"],
      });
      const u2 = step({
        id: "u2",
        name: "U2",
        if: x.or(w.outputs.w.equals("1")),
        run: "u2",
        outputs: ["u2"],
      });

      const out = stepsYaml([
        step.if(x)(u2),
        step.if(y.and(u2.outputs.u2.equals("1")))(u1),
      ]);
      assertStringIncludes(
        out,
        "- name: V\n        id: v\n        if: matrix.y == '1'",
      );
      assertEquals(
        out.indexOf("- name: V\n") < out.indexOf("- name: W\n") &&
          out.indexOf("- name: W\n") < out.indexOf("- name: U2\n") &&
          out.indexOf("- name: U2\n") < out.indexOf("- name: U1\n"),
        true,
      );
    }

    // genuine-cycle in-graph condition-source variant (v has z instead of y)
    {
      const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
      const v = step({
        id: "v",
        name: "V",
        if: z.or(u1.outputs.u1.equals("1")),
        run: "v",
        outputs: ["v"],
      });
      const w = step({
        id: "w",
        name: "W",
        if: y.and(v.outputs.v.equals("1")),
        run: "w",
        outputs: ["w"],
      });
      const u2 = step({
        id: "u2",
        name: "U2",
        if: x.or(w.outputs.w.equals("1")),
        run: "u2",
        outputs: ["u2"],
      });

      assertThrows(
        () =>
          stepsYaml([
            step.if(x)(u2),
            step.if(y.and(u2.outputs.u2.equals("1")))(u1),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 10. multi-hop alternating in-graph/un-entered SCC resolves in both step orders
  {
    const b = expr("matrix.b").equals("1");

    // 4-step: u1 -> w1 -> u4 -> v -> u1
    {
      const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
      const u4 = step({ id: "u4", name: "U4", run: "u4", outputs: ["u4"] });
      const v = step({
        id: "v",
        name: "V",
        if: x.or(conditions.status.failure().and(u1.outputs.u1.equals("1"))),
        run: "v",
        outputs: ["v"],
      });
      const w1 = step({
        id: "w1",
        name: "W1",
        if: u4.outputs.u4.equals("1"),
        run: "w1",
        outputs: ["w1"],
      });

      const zInScc = expr("matrix.z").equals("1");
      for (
        const list of [
          [
            step.if(
              conditions.status.always().and(x).and(zInScc).and(
                w1.outputs.w1.equals("1"),
              ),
            )(u1),
            step.if(x.and(b).and(v.outputs.v.equals("1")))(u4),
          ],
          [
            step.if(x.and(b).and(v.outputs.v.equals("1")))(u4),
            step.if(
              conditions.status.always().and(x).and(zInScc).and(
                w1.outputs.w1.equals("1"),
              ),
            )(u1),
          ],
        ]
      ) {
        const out = stepsYaml(list);
        assertEquals(
          out.indexOf("- name: V\n") < out.indexOf("- name: U4\n") &&
            out.indexOf("- name: U4\n") < out.indexOf("- name: W1\n") &&
            out.indexOf("- name: W1\n") < out.indexOf("- name: U1\n"),
          true,
        );
      }
    }

    // 5-step: u1 -> w1 -> w2 -> u4 -> v -> u1 (forward path longer than back-edge path)
    {
      const zInScc = expr("matrix.z").equals("1");
      const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
      const u4 = step({ id: "u4", name: "U4", run: "u4", outputs: ["u4"] });
      const v = step({
        id: "v",
        name: "V",
        if: x.or(conditions.status.failure().and(u1.outputs.u1.equals("1"))),
        run: "v",
        outputs: ["v"],
      });
      const w2 = step({
        id: "w2",
        name: "W2",
        if: u4.outputs.u4.equals("1"),
        run: "w2",
        outputs: ["w2"],
      });
      const w1 = step({
        id: "w1",
        name: "W1",
        if: w2.outputs.w2.equals("1"),
        run: "w1",
        outputs: ["w1"],
      });

      for (
        const list of [
          [
            step.if(
              conditions.status.always().and(x).and(zInScc).and(
                w1.outputs.w1.equals("1"),
              ),
            )(u1),
            step.if(x.and(b).and(v.outputs.v.equals("1")))(u4),
          ],
          [
            step.if(x.and(b).and(v.outputs.v.equals("1")))(u4),
            step.if(
              conditions.status.always().and(x).and(zInScc).and(
                w1.outputs.w1.equals("1"),
              ),
            )(u1),
          ],
        ]
      ) {
        const out = stepsYaml(list);
        assertEquals(
          out.indexOf("- name: V\n") < out.indexOf("- name: U4\n") &&
            out.indexOf("- name: U4\n") < out.indexOf("- name: W2\n") &&
            out.indexOf("- name: W2\n") < out.indexOf("- name: W1\n") &&
            out.indexOf("- name: W1\n") < out.indexOf("- name: U1\n"),
          true,
        );
      }
    }
  }
});

Deno.test("raw condition before structured equivalent preserves dependency guards and avoids false cycles", () => {
  setup();
  const check = step({
    id: "check",
    name: "Check",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const x = expr("matrix.x").equals("1");
  const target = step({ name: "Target", run: "target" });

  // Case 1: Check keeps its `if: matrix.x == '1'` guard regardless of encounter order
  const expectedGuard = `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: matrix.x == '1'
        run: echo ok=true >> $GITHUB_OUTPUT
      - name: Target
        if: matrix.x == '1' && steps.check.outputs.ok == 'true'
        run: target
`;
  assertEquals(
    stepsYaml([
      step.if("matrix.x == '1' && steps.check.outputs.ok == 'true'")(target),
      step.if(x.and(check.outputs.ok.equals("true")))(target),
    ]),
    expectedGuard,
  );
  assertEquals(
    stepsYaml([
      step.if(x.and(check.outputs.ok.equals("true")))(target),
      step.if("matrix.x == '1' && steps.check.outputs.ok == 'true'")(target),
    ]),
    expectedGuard,
  );

  // Case 2: absorption still drops absorbed check dependency instead of throwing a false cycle
  const expectedAbsorbed = `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Target
        if: matrix.x == '1'
        run: target
      - name: Check
        id: check
        if: matrix.x == '1'
        run: echo ok=true >> $GITHUB_OUTPUT
`;
  assertEquals(
    stepsYaml([
      step.if("matrix.x == '1' && steps.check.outputs.ok == 'true'")(target),
      step.if(x.and(check.outputs.ok.equals("true")))(target),
      step.if(x)(target),
      step.if(x).dependsOn(target)(check),
    ]),
    expectedAbsorbed,
  );

  // Case 3: workflow-level transitive absorption preserves job needs (Expressions M2)
  const setupJob = job("setup", {
    runsOn: "ubuntu-latest",
    outputs: { a: expr("'1'"), b: expr("'2'") },
    steps: [step({ run: "echo setup" })],
  });
  const a = expr("needs.setup.outputs.a").equals("1");
  const b = expr("needs.setup.outputs.b").equals("2");
  const d = expr("github.ref").equals("refs/heads/main");
  const rawAB = new ExpressionValue(
    "needs.setup.outputs.a == '1' || needs.setup.outputs.b == '2'",
    setupJob,
  );
  const deployStep = step({ if: a.or(b), run: "echo deploy" });
  const m2Yaml = workflow({
    name: "ci",
    on: ["push"],
    jobs: [
      setupJob,
      job("deploy", {
        runsOn: "ubuntu-latest",
        steps: [
          step.if(b).if(rawAB)(deployStep),
          step.if(b).if(d)(deployStep),
        ],
      }),
    ],
  }).toYamlString();
  assertStringIncludes(m2Yaml, "needs:\n      - setup");

  // Case 4: workflow-level wrapper source masking preserves job needs (Expressions M1)
  const c = expr("needs.setup.outputs.a").equals("1");
  const f = expr("github.ref").equals("refs/heads/main");
  const cf = c.and(f);
  const cfWithSetup = cf.not()
    .and(new ExpressionValue(cf.toExpression(), setupJob).not())
    .not();
  const dWithSetup = setupJob.outputs.b.equals("2");
  const e = expr("github.event_name").equals("push");
  const m1Yaml = workflow({
    name: "ci",
    on: ["push"],
    jobs: [
      setupJob,
      job("deploy", {
        runsOn: "ubuntu-latest",
        steps: [
          step({
            if: cfWithSetup.and(dWithSetup.or(e)).and(e),
            run: "echo hi",
          }),
        ],
      }),
    ],
  }).toYamlString();
  assertStringIncludes(m1Yaml, "needs:\n      - setup");

  // Case 5: extractCommonFactors declines factoring when rebuilding a remainder
  // from a branch with wrapper-only sources absorbs a term (avoids phantom Step/Job leaks)
  {
    const a = isTag();
    const b = expr("matrix.b").equals("1");
    const d = expr("matrix.d").equals("2");

    // 5a: wrapper-only Step source on untyped expression (must not leak phantom step or false cycle)
    const other = step({
      id: "other",
      name: "Other",
      run: "echo v=1 >> $GITHUB_OUTPUT",
      outputs: ["v"],
    });
    const untypedOther = expr("steps.other.outputs.v").equals("1");
    const base = a.and(b.or(untypedOther));
    const wrappedBase = base.not().and(
      new ExpressionValue(base.toExpression(), other).not(),
    ).not();
    const t = step({ name: "T", run: "t" });
    const out5a = stepsYaml([
      step.if(wrappedBase.and(b))(t),
      step.if(a.and(d))(t),
    ]);
    assertStringIncludes(out5a, "steps.other.outputs.v == ''1''");
    assertStringIncludes(out5a, "- name: Other\n        id: other");

    // 5b: wrapper-only Step source also present on absorbed child term
    const s = step({
      id: "s",
      name: "S",
      run: "echo x=1 >> $GITHUB_OUTPUT",
      outputs: ["x"],
    });
    const c = expr("matrix.c").equals("3");
    const baseS = a.and(s.outputs.x.equals("1").or(c));
    const wrappedBaseS = baseS.not().and(
      new ExpressionValue(baseS.toExpression(), s).not(),
    ).not();
    const out5b = stepsYaml([
      step.if(wrappedBaseS.and(c))(t),
      step.if(a.and(d))(t),
    ]);
    assertStringIncludes(out5b, "steps.s.outputs.x == ''1''");
    assertStringIncludes(out5b, "- name: S\n        id: s");

    // 5c: wrapper-only Job source (emitted if: stays consistent with needs: setup)
    const untypedJobOut = expr("needs.setup.outputs.a").equals("1");
    const baseJob = a.and(b.or(untypedJobOut));
    const wrappedBaseJob = baseJob.not().and(
      new ExpressionValue(baseJob.toExpression(), setupJob).not(),
    ).not();
    const out5c = workflow({
      name: "ci",
      on: {},
      jobs: [
        setupJob,
        job("consumer", {
          runsOn: "ubuntu-latest",
          steps: [
            step.if(wrappedBaseJob.and(b))(t),
            step.if(a.and(d))(t),
          ],
        }),
      ],
    }).toYamlString();
    assertStringIncludes(out5c, "needs.setup.outputs.a == ''1''");
    assertStringIncludes(out5c, "needs:\n      - setup");
  }
});

Deno.test("external widening forwarded down in-SCC dependsOn edges absorbs in-graph back-edges", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const linux = expr("runner.os").equals("Linux");

  // 1. unconditional consumer widens u1, forwarding true down u1.dependsOn(v) to absorb v -> u1
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const v = step({ id: "v", name: "V", run: "v" });
    const consumer = step({
      name: "Consumer",
      if: u1.outputs.u1.equals("1"),
      run: "c",
    });

    assertEquals(
      stepsYaml([
        step.if(x)(u1.dependsOn(v)),
        step.if(u1.outputs.u1.equals("1"))(v),
        consumer,
      ]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        run: v
      - name: U1
        id: u1
        run: u1
      - name: Consumer
        if: steps.u1.outputs.u1 == '1'
        run: c
`,
    );
  }

  // 2. status-check consumer forwards always() && x down u1.dependsOn(u2), absorbing u2.config.if
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({
      id: "u2",
      name: "U2",
      if: x.or(conditions.status.failure().and(u1.outputs.u1.equals("1"))),
      run: "u2",
    });
    const consumer = step.if(conditions.status.always().and(x))({
      name: "Consumer",
      if: u1.outputs.u1.equals("1"),
      run: "c",
    });

    assertEquals(
      stepsYaml([
        step.if(x.and(y))(u1.dependsOn(u2)),
        consumer,
      ]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: U2
        id: u2
        if: always() && matrix.x == '1'
        run: u2
      - name: U1
        id: u1
        if: always() && matrix.x == '1'
        run: u1
      - name: Consumer
        if: always() && matrix.x == '1' && steps.u1.outputs.u1 == '1'
        run: c
`,
    );
  }

  // 3. multi-hop dependsOn chain inside the SCC forwards external widening transitively
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2" });
    const v = step({ id: "v", name: "V", run: "v" });
    const consumer = step({
      name: "Consumer",
      if: u1.outputs.u1.equals("1"),
      run: "c",
    });

    assertEquals(
      stepsYaml([
        step.if(x)(u1.dependsOn(u2.dependsOn(v))),
        step.if(u1.outputs.u1.equals("1"))(v),
        consumer,
      ]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        run: v
      - name: U2
        id: u2
        run: u2
      - name: U1
        id: u1
        run: u1
      - name: Consumer
        if: steps.u1.outputs.u1 == '1'
        run: c
`,
    );
  }

  // 4. conditional depEdgeCondition respects edge guard: absorbs matching linux guard,
  //    keeps genuine cycle when v is not guarded by linux
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const v = step({ id: "v", name: "V", run: "v" });
    const consumer = step({
      name: "Consumer",
      if: u1.outputs.u1.equals("1"),
      run: "c",
    });

    assertEquals(
      stepsYaml([
        step.if(x)(u1.dependsOn(step.if(linux)(v))),
        step.if(linux.and(u1.outputs.u1.equals("1")))(v),
        consumer,
      ]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        if: runner.os == 'Linux'
        run: v
      - name: U1
        id: u1
        run: u1
      - name: Consumer
        if: steps.u1.outputs.u1 == '1'
        run: c
`,
    );

    assertThrows(
      () =>
        stepsYaml([
          step.if(x)(u1.dependsOn(step.if(linux)(v))),
          step.if(u1.outputs.u1.equals("1"))(v),
          consumer,
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 5. multi-consumer dependsOn chain merges cumulative propagated contexts in topological order
  {
    const z = expr("matrix.z").equals("1");
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({
      id: "u2",
      name: "U2",
      if: y,
      run: "u2",
      outputs: ["u2"],
    });
    const v = step({
      id: "v",
      name: "V",
      if: y.or(conditions.status.failure().and(u1.outputs.u1.equals("1"))),
      run: "v",
    });
    const c1 = step({ name: "C1", if: u1.outputs.u1.equals("1"), run: "c1" });
    const c2 = step.if(conditions.status.always().and(x))({
      name: "C2",
      if: u2.outputs.u2.equals("1"),
      run: "c2",
    });

    assertEquals(
      stepsYaml([
        step.if(z)(u1.dependsOn(u2.dependsOn(v))),
        c1,
        c2,
      ]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: V
        id: v
        if: matrix.y == '1' || (always() && matrix.x == '1' && matrix.y == '1')
        run: v
      - name: U2
        id: u2
        if: ((always() && matrix.x == '1') || success()) && matrix.y == '1'
        run: u2
      - name: U1
        id: u1
        run: u1
      - name: C1
        if: steps.u1.outputs.u1 == '1'
        run: c1
      - name: C2
        if: always() && matrix.x == '1' && steps.u2.outputs.u2 == '1'
        run: c2
`,
    );
  }
});

Deno.test("stale pinned edges from earlier passes are unpinned once upstream widening settles", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const p = expr("matrix.p").equals("1");
  const r = expr("matrix.r").equals("1");
  const b1 = expr("matrix.b1").equals("1");

  // 1. upstream SCC {F, E, G} widens F -> dependsOn(A, B), collapsing A to always()
  //    so A -> B (resurrected tentatively in Pass 1) must not become a phantom cycle
  {
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const F = step({ id: "f", name: "F", run: "f", outputs: ["f"] });
    const E = step({ id: "e", name: "E", run: "e", outputs: ["e"] });
    const G = step({
      id: "g",
      name: "G",
      if: y.and(E.outputs.e.equals("1")),
      run: "g",
      outputs: ["g"],
    });
    const H = step({
      id: "h",
      name: "H",
      if: r.and(A.outputs.a.equals("1")),
      run: "h",
      outputs: ["h"],
    });

    // separate non-status encounters do not borrow failure(), so A and B
    // genuinely depend on each other on failure()
    assertThrows(
      () =>
        stepsYaml([
          step.if(a).dependsOn(A, B)(F),
          step.if(a.and(G.outputs.g.equals("1")))(F),
          step.if(x.and(z))(E),
          step.if(
            x.and(z).and(conditions.status.failure()).and(
              F.outputs.f.equals("1"),
            ),
          )(E),
          step.if(y.and(conditions.status.failure()))(E),
          G,
          step.if(y.not())(A),
          step.if(p)(A),
          step.if(
            p.and(conditions.status.failure()).and(B.outputs.b.equals("1")),
          )(A),
          step.if(r.and(conditions.status.failure()))(A),
          H,
          step.if(b1)(B),
          step.if(
            b1.and(conditions.status.failure()).and(A.outputs.a.equals("1")),
          )(B),
          step.if(y.and(conditions.status.failure()))(B),
          step.if(a.and(H.outputs.h.equals("1")))(B),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 2. same multi-pass variant with intermediate M is also a genuine cycle
  //    between A and B on failure() when encounters are separate
  {
    const q = expr("matrix.q").equals("1");
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const M = step({
      id: "m",
      name: "M",
      if: q.or(A.outputs.a.equals("1").and(B.outputs.b.equals("1"))),
      run: "m",
      outputs: ["m"],
    });
    const F = step({
      id: "f",
      name: "F",
      if: q.or(M.outputs.m.equals("1")),
      run: "f",
      outputs: ["f"],
    });
    const E = step({ id: "e", name: "E", run: "e", outputs: ["e"] });
    const G = step({
      id: "g",
      name: "G",
      if: y.and(E.outputs.e.equals("1")),
      run: "g",
      outputs: ["g"],
    });
    const H = step({
      id: "h",
      name: "H",
      if: r.and(A.outputs.a.equals("1")),
      run: "h",
      outputs: ["h"],
    });

    assertThrows(
      () =>
        stepsYaml([
          step.if(q)(F),
          step.if(q.and(G.outputs.g.equals("1")))(F),
          step.if(q)(M),
          step.if(x.and(z))(E),
          step.if(
            x.and(z).and(conditions.status.failure()).and(
              F.outputs.f.equals("1"),
            ),
          )(E),
          step.if(y.and(conditions.status.failure()))(E),
          G,
          step.if(y.not())(A),
          step.if(p)(A),
          step.if(
            p.and(conditions.status.failure()).and(B.outputs.b.equals("1")),
          )(A),
          step.if(r.and(conditions.status.failure()))(A),
          H,
          step.if(q)(B),
          step.if(b1)(B),
          step.if(
            b1.and(conditions.status.failure()).and(A.outputs.a.equals("1")),
          )(B),
          step.if(y.and(conditions.status.failure()))(B),
          step.if(q.and(H.outputs.h.equals("1")))(B),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 3. genuine cycle A -> B -> H -> A with pinned A -> B is not falsely unpinned
  //    via self-widening through D
  {
    const f1 = expr("matrix.f1").equals("1");
    const k2 = expr("matrix.k2").equals("1");
    const w1 = expr("matrix.w1").equals("1");

    const C = step({ id: "c", name: "C", run: "c", outputs: ["c"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const F = step({ id: "f", name: "F", run: "f", outputs: ["f"] });
    const E = step({ id: "e", name: "E", run: "e", outputs: ["e"] });
    const H = step({
      id: "h",
      name: "H",
      if: r.and(A.outputs.a.equals("1")),
      run: "h",
      outputs: ["h"],
    });
    const D = step({
      id: "d",
      name: "D",
      if: k2.or(A.outputs.a.equals("1")),
      run: "d",
      outputs: ["d"],
    });
    const G = step({
      id: "g",
      name: "G",
      if: w1.and(k2).and(E.outputs.e.equals("1")),
      run: "g",
      outputs: ["g"],
    });

    assertThrows(
      () =>
        stepsYaml([
          step.if(f1.and(k2)).dependsOn(B)(F),
          step.if(f1.and(k2).and(G.outputs.g.equals("1")))(F),
          step.if(x.and(z).and(k2))(E),
          step.if(
            x.and(z).and(k2).and(conditions.status.failure()).and(
              F.outputs.f.equals("1"),
            ),
          )(E),
          step.if(w1.and(k2).and(conditions.status.failure()))(E),
          G,
          step.if(k2.not().and(C.outputs.c.equals("1")))(A),
          step.if(
            k2.not().and(C.outputs.c.equals("1")).and(
              conditions.status.always(),
            ).and(B.outputs.b.equals("1")),
          )(A),
          step.if(r.and(conditions.status.failure()))(A),
          H,
          step.if(p.and(k2).and(D.outputs.d.equals("1")))(B),
          step.if(
            f1.and(k2).and(conditions.status.failure()).and(
              H.outputs.h.equals("1"),
            ),
          )(B),
          step.if(w1.and(k2).and(conditions.status.failure()))(B),
          step.if(k2.and(conditions.status.always()))(D),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 4. valid acyclic workflow where B -> D -> A (outside stalled {A, B, H})
  //    absorbs A -> B without self-widening, unpinning stale A -> B cleanly
  {
    const f1 = expr("matrix.f1").equals("1");
    const k2 = expr("matrix.k2").equals("1");
    const w1 = expr("matrix.w1").equals("1");

    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const F = step({ id: "f", name: "F", run: "f", outputs: ["f"] });
    const E = step({ id: "e", name: "E", run: "e", outputs: ["e"] });
    const H = step({
      id: "h",
      name: "H",
      if: r.and(A.outputs.a.equals("1")),
      run: "h",
      outputs: ["h"],
    });
    const D = step({
      id: "d",
      name: "D",
      if: k2.or(A.outputs.a.equals("1")),
      run: "d",
      outputs: ["d"],
    });
    const G = step({
      id: "g",
      name: "G",
      if: w1.and(k2).and(E.outputs.e.equals("1")),
      run: "g",
      outputs: ["g"],
    });

    // separate non-status `k2 && p` does not subsume `k2 && p && always() && B.b`,
    // so A and B form a genuine cycle through H
    assertThrows(
      () =>
        stepsYaml([
          step.if(f1.and(k2)).dependsOn(B)(F),
          step.if(f1.and(k2).and(G.outputs.g.equals("1")))(F),
          step.if(k2.not().and(z))(E),
          step.if(
            k2.not().and(z).and(conditions.status.always()).and(
              F.outputs.f.equals("1"),
            ),
          )(E),
          step.if(w1.and(k2).and(conditions.status.failure()))(E),
          G,
          step.if(k2.and(p))(A),
          step.if(
            k2.and(p).and(conditions.status.always()).and(
              B.outputs.b.equals("1"),
            ),
          )(A),
          step.if(r.and(conditions.status.failure()))(A),
          H,
          step.if(p.and(k2).and(D.outputs.d.equals("1")))(B),
          step.if(
            f1.and(k2).and(conditions.status.failure()).and(
              H.outputs.h.equals("1"),
            ),
          )(B),
          step.if(w1.and(k2).and(conditions.status.failure()))(B),
          step.if(k2.and(conditions.status.always()))(D),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }
});

Deno.test("mutually-resurrected edges in a source SCC resolve without phantom cycles", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const w = expr("matrix.w").equals("1");
  const y = expr("matrix.y").equals("1");
  const ok = conditions.status.success();
  const notOk = ok.not();

  // 1. two live chains (A -> B and D -> C) separated by two absorbed edges
  //    (B -> D and C -> A) resolve to the unique acyclic order in every input order
  {
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const C = step({ id: "c", name: "C", run: "c", outputs: ["c"] });
    const D = step({ id: "d", name: "D", run: "d", outputs: ["d"] });

    const aItems = [step.if(x.and(notOk).and(B.outputs.b.equals("1")))(A)];
    const bItems = [
      step.if(x.and(ok))(B),
      step.if(x.and(ok).and(D.outputs.d.equals("1")))(B),
    ];
    const cItems = [
      step.if(w.and(ok))(C),
      step.if(w.and(ok).and(A.outputs.a.equals("1")))(C),
      step.if(x.and(notOk))(C),
    ];
    const dItems = [step.if(w.and(notOk).and(C.outputs.c.equals("1")))(D)];

    for (
      const steps of [
        [...aItems, ...bItems, ...cItems, ...dItems],
        [...aItems, ...cItems, ...bItems, ...dItems],
        [...dItems, ...cItems, ...bItems, ...aItems],
        [...bItems, ...dItems, ...aItems, ...cItems],
      ]
    ) {
      const out = stepsYaml(steps);
      assertStringIncludes(
        out,
        `- name: B\n        id: b\n        if: always() && matrix.x == '1'`,
      );
      assertStringIncludes(
        out,
        `- name: C\n        id: c\n        if: (always() && matrix.w == '1') || (matrix.x == '1' && !success())`,
      );
      assertEquals(out.includes("steps.a.outputs.a"), false);
      assertEquals(out.includes("steps.d.outputs.d"), false);
      assertEquals(
        out.indexOf("- name: B\n") < out.indexOf("- name: A\n") &&
          out.indexOf("- name: C\n") < out.indexOf("- name: D\n"),
        true,
      );
    }
  }

  // 2. always() && x on B and always() && w on C absorb D, D0, and A cleanly
  {
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const C = step({ id: "c", name: "C", run: "c", outputs: ["c"] });
    const D = step({ id: "d", name: "D", run: "d", outputs: ["d"] });
    const D0 = step({
      id: "d0",
      name: "D0",
      if: y.and(D.outputs.d.equals("1")),
      run: "d0",
      outputs: ["d0"],
    });

    const out = stepsYaml([
      step.if(x.and(notOk).and(B.outputs.b.equals("1")))(A),
      D0,
      step.if(x.and(ok))(B),
      step.if(x.and(ok).and(D.outputs.d.equals("1")))(B),
      step.if(x.and(ok).and(D0.outputs.d0.equals("1")))(B),
      step.if(w.and(ok))(C),
      step.if(w.and(ok).and(A.outputs.a.equals("1")))(C),
      step.if(x.and(notOk))(C),
      step.if(w.and(notOk).and(C.outputs.c.equals("1")))(D),
    ]);
    assertStringIncludes(
      out,
      `- name: B\n        id: b\n        if: always() && matrix.x == '1'`,
    );
    assertEquals(out.includes("steps.a.outputs.a"), false);
    assertEquals(out.includes("steps.d0.outputs.d0"), false);
    assertEquals(
      out.indexOf("- name: B\n") < out.indexOf("- name: A\n") &&
        out.indexOf("- name: C\n") < out.indexOf("- name: D\n") &&
        out.indexOf("- name: D\n") < out.indexOf("- name: D0\n"),
      true,
    );
  }

  // 3. genuine 4-cycle counterpart (without bare x && success() on B or w && success() on C)
  //    throws Cycle detected in both input orders
  {
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const C = step({ id: "c", name: "C", run: "c", outputs: ["c"] });
    const D = step({ id: "d", name: "D", run: "d", outputs: ["d"] });

    const aItems = [step.if(x.and(notOk).and(B.outputs.b.equals("1")))(A)];
    const bItems = [step.if(x.and(ok).and(D.outputs.d.equals("1")))(B)];
    const cItems = [step.if(w.and(ok).and(A.outputs.a.equals("1")))(C)];
    const dItems = [step.if(w.and(notOk).and(C.outputs.c.equals("1")))(D)];

    for (
      const steps of [
        [...aItems, ...bItems, ...cItems, ...dItems],
        [...aItems, ...cItems, ...bItems, ...dItems],
      ]
    ) {
      assertThrows(
        () => stepsYaml(steps),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. phantom non-cycle resurrection into an un-entered chain (B -> E -> F -> C)
  //    still falls back to dropped-cycle candidates (C -> A) instead of throwing
  {
    const A = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const B = step({ id: "b", name: "B", run: "b", outputs: ["b"] });
    const C = step({ id: "c", name: "C", run: "c", outputs: ["c"] });
    const D = step({ id: "d", name: "D", run: "d", outputs: ["d"] });
    const D0 = step({
      id: "d0",
      name: "D0",
      if: y.and(D.outputs.d.equals("1")),
      run: "d0",
      outputs: ["d0"],
    });
    const F = step({
      id: "f",
      name: "F",
      if: C.outputs.c.equals("1"),
      run: "f",
      outputs: ["f"],
    });
    const E = step({
      id: "e",
      name: "E",
      if: F.outputs.f.equals("1"),
      run: "e",
      outputs: ["e"],
    });

    const out = stepsYaml([
      step.if(x.and(notOk).and(B.outputs.b.equals("1")))(A),
      step.if(w.and(ok))(C),
      step.if(w.and(ok).and(A.outputs.a.equals("1")))(C),
      step.if(x.and(notOk))(C),
      D0,
      step.if(x.and(ok))(B),
      step.if(x.and(ok).and(E.outputs.e.equals("1")))(B),
      step.if(x.and(ok).and(D.outputs.d.equals("1")))(B),
      step.if(x.and(ok).and(D0.outputs.d0.equals("1")))(B),
      step.if(w.and(notOk).and(C.outputs.c.equals("1")))(D),
    ]);
    assertStringIncludes(
      out,
      `- name: B\n        id: b\n        if: always() && matrix.x == '1'`,
    );
    assertEquals(out.includes("- name: E\n"), false);
    assertEquals(out.includes("- name: F\n"), false);
    assertEquals(out.includes("steps.a.outputs.a"), false);
    assertEquals(
      out.indexOf("- name: B\n") < out.indexOf("- name: A\n") &&
        out.indexOf("- name: C\n") < out.indexOf("- name: D\n") &&
        out.indexOf("- name: D\n") < out.indexOf("- name: D0\n"),
      true,
    );
  }
});

Deno.test("SCC simulation upgrades raw branches to structured equivalents regardless of order", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");

  // 1. un-entered step in Phase 2 absorbs back-edges even when raw branch arrives first
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
    const v = step({
      id: "v",
      name: "V",
      if: x.or(u1.outputs.u1.equals("1")).or(u2.outputs.u2.equals("1")),
      run: "v",
      outputs: ["v"],
    });

    const rawFirst = stepsYaml([
      step.if("matrix.x == '1' && matrix.y == '1'").if(
        v.outputs.v.equals("1"),
      )(u1),
      step.if(x.and(y).and(v.outputs.v.equals("1")))(u2),
    ]);
    const structuredFirst = stepsYaml([
      step.if(x.and(y).and(v.outputs.v.equals("1")))(u2),
      step.if("matrix.x == '1' && matrix.y == '1'").if(
        v.outputs.v.equals("1"),
      )(u1),
    ]);
    for (const out of [rawFirst, structuredFirst]) {
      assertStringIncludes(
        out,
        `- name: V\n        id: v\n        if: matrix.x == '1' && matrix.y == '1'`,
      );
      assertEquals(
        out.indexOf("- name: V\n") < out.indexOf("- name: U1\n") &&
          out.indexOf("- name: V\n") < out.indexOf("- name: U2\n"),
        true,
      );
    }
  }

  // 2. in-graph dependsOn forwarding in Phase 1 upgrades raw branch to structured equivalent
  {
    const u1 = step({ id: "u1", name: "U1", run: "u1", outputs: ["u1"] });
    const u2 = step({ id: "u2", name: "U2", run: "u2", outputs: ["u2"] });
    const v = step({ id: "v", name: "V", run: "v" });
    const c1 = step.if("matrix.x == '1' && matrix.y == '1'").if(
      u1.outputs.u1.equals("1"),
    )({ name: "C1", run: "c1" });
    const c2 = step.if(x.and(y).and(u2.outputs.u2.equals("1")))({
      name: "C2",
      run: "c2",
    });

    const rawFirst = stepsYaml([
      step.if(z)(u1.dependsOn(v)),
      step.if(z)(u2.dependsOn(v)),
      step.if(
        x.and(y).and(u1.outputs.u1.equals("1")).and(u2.outputs.u2.equals("1")),
      )(v),
      c1,
      c2,
    ]);
    const structuredFirst = stepsYaml([
      step.if(z)(u2.dependsOn(v)),
      step.if(z)(u1.dependsOn(v)),
      step.if(
        x.and(y).and(u1.outputs.u1.equals("1")).and(u2.outputs.u2.equals("1")),
      )(v),
      c2,
      c1,
    ]);
    for (const out of [rawFirst, structuredFirst]) {
      assertStringIncludes(
        out,
        `- name: V\n        id: v\n        if: matrix.z == '1' || (matrix.x == '1' && matrix.y == '1')`,
      );
      assertEquals(
        out.indexOf("- name: V\n") < out.indexOf("- name: U1\n") &&
          out.indexOf("- name: V\n") < out.indexOf("- name: U2\n"),
        true,
      );
    }
  }
});

Deno.test("auto-pulled StepRef outputs preserve dependsOn, comesAfter, and if modifiers", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");

  // 1. dependsOn is pulled in and ordered before the source step (even if also
  //    listed under an always-false branch)
  {
    const checkout = step({ name: "Checkout", uses: "actions/checkout@v7" });
    const check = step.dependsOn(checkout)({
      id: "check",
      name: "Check",
      run: "./check.sh >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: check.outputs.ok.equals("true"),
      run: "./deploy.sh",
    });

    for (
      const items of [
        [deploy],
        [step.if(conditions.isFalse())(check), deploy],
      ]
    ) {
      const out = stepsYaml(items);
      assertEquals(
        out,
        `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v7
      - name: Check
        id: check
        run: ./check.sh >> $GITHUB_OUTPUT
      - name: Deploy
        if: steps.check.outputs.ok == 'true'
        run: ./deploy.sh
`,
      );
    }
  }

  // 2. step.if(...) guard is preserved (both when auto-pulled and when also
  //    explicitly depended on), and step.if(isFalse()) omits the step and its deps
  {
    const check = step.if(isBranch("main"))({
      id: "check",
      name: "Check",
      run: "./check.sh >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: check.outputs.ok.equals("true"),
      run: "./deploy.sh",
    });
    assertEquals(
      stepsYaml([deploy]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: github.ref == 'refs/heads/main'
        run: ./check.sh >> $GITHUB_OUTPUT
      - name: Deploy
        if: steps.check.outputs.ok == 'true'
        run: ./deploy.sh
`,
    );
    assertEquals(
      stepsYaml([step.dependsOn(check)(deploy)]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        id: check
        if: github.ref == 'refs/heads/main'
        run: ./check.sh >> $GITHUB_OUTPUT
      - name: Deploy
        if: steps.check.outputs.ok == 'true'
        run: ./deploy.sh
`,
    );

    const deadDep = step({ name: "Never", run: "never" });
    const deadCheck = step.if(conditions.isFalse()).dependsOn(deadDep)({
      id: "dead_check",
      name: "DeadCheck",
      run: "dead",
      outputs: ["ok"],
    });
    const consumer = step({
      name: "Consumer",
      if: deadCheck.outputs.ok.equals("true"),
      run: "consume",
    });
    assertEquals(
      stepsYaml([consumer]),
      `name: test
on: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Consumer
        if: steps.dead_check.outputs.ok == 'true'
        run: consume
`,
    );
  }

  // 3. step.comesAfter(...) orders after steps present in the job without
  //    pulling in absent steps
  {
    const setupStep = step({ name: "Setup", run: "setup" });
    const check = step.comesAfter(setupStep)({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: check.outputs.ok.equals("true"),
      run: "deploy",
    });

    const withSetup = stepsYaml([deploy, setupStep]);
    assertEquals(
      withSetup.indexOf("- name: Setup\n") <
          withSetup.indexOf("- name: Check\n") &&
        withSetup.indexOf("- name: Check\n") <
          withSetup.indexOf("- name: Deploy\n"),
      true,
    );
    const withoutSetup = stepsYaml([deploy]);
    assertEquals(withoutSetup.includes("- name: Setup\n"), false);
    assertEquals(
      withoutSetup.indexOf("- name: Check\n") <
        withoutSetup.indexOf("- name: Deploy\n"),
      true,
    );
  }

  // 4. condition propagation flows through StepRef.if and StepRef.dependsOn
  //    into transitive pre-existing deps and StepRef.if condition sources
  {
    const pre = step({ name: "Pre", run: "pre" });
    const checkout = step({ name: "Checkout", uses: "actions/checkout@v7" });
    const auth = step({
      id: "auth",
      name: "Auth",
      run: "auth",
      outputs: ["ok"],
    });
    const check = step.dependsOn(checkout).if(
      x.and(auth.outputs.ok.equals("true")),
    )({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: y.and(check.outputs.ok.equals("true")),
      run: "deploy",
    });

    const out = stepsYaml([step.if(isTag())(checkout.dependsOn(pre)), deploy]);
    assertStringIncludes(
      out,
      `- name: Pre\n        if: 'startsWith(github.ref, ''refs/tags/'') || (matrix.y == ''1'' && matrix.x == ''1'')'`,
    );
    assertStringIncludes(
      out,
      `- name: Checkout\n        uses: actions/checkout@v7\n        if: 'startsWith(github.ref, ''refs/tags/'') || (matrix.y == ''1'' && matrix.x == ''1'')'`,
    );
    assertStringIncludes(
      out,
      `- name: Auth\n        id: auth\n        if: matrix.y == '1' && matrix.x == '1'`,
    );
    assertStringIncludes(
      out,
      `- name: Check\n        id: check\n        if: matrix.y == '1' && matrix.x == '1' && steps.auth.outputs.ok == 'true'`,
    );
    assertEquals(
      out.indexOf("- name: Pre\n") < out.indexOf("- name: Checkout\n") &&
        out.indexOf("- name: Checkout\n") < out.indexOf("- name: Check\n") &&
        out.indexOf("- name: Auth\n") < out.indexOf("- name: Check\n") &&
        out.indexOf("- name: Check\n") < out.indexOf("- name: Deploy\n"),
      true,
    );
  }

  // 5. StepRef.dependsOn targeting a parallel group preserves the parallel block
  {
    const p1 = step({ name: "P1", run: "p1" });
    const p2 = step({ name: "P2", run: "p2" });
    const check = step.dependsOn(step.parallel(p1, p2))({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });
    const deploy = step({
      name: "Deploy",
      if: x.and(check.outputs.ok.equals("true")),
      run: "deploy",
    });
    const out = stepsYaml([deploy]);
    assertStringIncludes(out, "- parallel:\n          - name: P1");
    assertEquals(
      out.indexOf("- parallel:\n") < out.indexOf("- name: Check\n") &&
        out.indexOf("- name: Check\n") < out.indexOf("- name: Deploy\n"),
      true,
    );
  }

  // 6. absorbed StepRef condition source does not pull in its step or deps
  {
    const dep = step({ name: "UnusedDep", run: "unused" });
    const check = step.dependsOn(dep)({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });
    const deploy = step({ name: "Deploy", run: "deploy" });
    const out = stepsYaml([
      step.if(x)(deploy),
      step.if(x.and(check.outputs.ok.equals("true")))(deploy),
    ]);
    assertEquals(out.includes("UnusedDep"), false);
    assertEquals(out.includes("- name: Check\n"), false);
  }

  // 7. absorbed back-edge on StepRef.dependsOn target resolves without false
  //    cycle, while a genuine cycle through StepRef.dependsOn still throws
  {
    const deploy = step({
      id: "deploy",
      name: "Deploy",
      run: "deploy",
      outputs: ["d"],
    });
    const checkout = step({
      id: "co",
      name: "Checkout",
      if: x.or(deploy.outputs.d.equals("1")),
      run: "co",
    });
    const check = step.dependsOn(checkout)({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });
    const out = stepsYaml([
      step.if(x.and(check.outputs.ok.equals("true")))(deploy),
    ]);
    assertStringIncludes(
      out,
      `- name: Checkout\n        id: co\n        if: matrix.x == '1'`,
    );
    assertEquals(
      out.indexOf("- name: Checkout\n") < out.indexOf("- name: Check\n") &&
        out.indexOf("- name: Check\n") < out.indexOf("- name: Deploy\n"),
      true,
    );

    const cycDep = step({
      id: "cyc_dep",
      name: "CycDep",
      if: deploy.outputs.d.equals("1"),
      run: "cyc",
    });
    const cycCheck = step.dependsOn(cycDep)({
      id: "cyc_check",
      name: "CycCheck",
      run: "cyc-check",
      outputs: ["ok"],
    });
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(cycCheck.outputs.ok.equals("true")))(deploy),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 8. job outputs and composite actions preserve StepRef output validation and
  //    auto-pulling (including __proto__ output names)
  {
    const checkout = step({ name: "Checkout", uses: "actions/checkout@v7" });
    const check = step.dependsOn(checkout).if(isBranch("main"))({
      id: "check",
      name: "Check",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok", "__proto__"],
    });
    const deploy = step({
      name: "Deploy",
      if: check.outputs.ok.equals("true"),
      run: "echo deploy",
    });

    const wfOut = workflow({
      name: "ci",
      on: {},
      jobs: [
        job("ci", {
          runsOn: "ubuntu-latest",
          steps: [deploy],
          outputs: {
            ok: check.outputs.ok,
            ["__proto__"]: check.outputs["__proto__"],
          },
        }),
      ],
    }).toYamlString();
    assertStringIncludes(wfOut, "- name: Checkout");
    assertStringIncludes(wfOut, "ok: '${{ steps.check.outputs.ok }}'");
    assertStringIncludes(
      wfOut,
      "__proto__: '${{ steps.check.outputs.__proto__ }}'",
    );

    // dead StepRef output referenced by job.outputs is rejected as not emitted
    const dead = step.if(conditions.isFalse())({
      id: "dead",
      name: "Dead",
      run: "dead",
      outputs: ["ok"],
    });
    assertThrows(
      () =>
        workflow({
          name: "ci",
          on: {},
          jobs: [
            job("ci", {
              runsOn: "ubuntu-latest",
              steps: [
                step({
                  name: "Other",
                  if: dead.outputs.ok.equals("1"),
                  run: "o",
                }),
              ],
              outputs: { ok: dead.outputs.ok },
            }),
          ],
        }).toYamlString(),
      Error,
      'Job "ci" output "ok" references step "Dead"',
    );

    // composite action auto-pulling a StepRef preserves dependsOn and if
    const actYaml = action({
      name: "My Action",
      description: "Test",
      steps: [
        step({
          name: "ActDeploy",
          if: check.outputs.ok.equals("true"),
          run: "echo deploy",
          shell: "bash",
        }),
      ],
      outputs: { ok: { description: "OK", value: check.outputs.ok } },
      defaults: { run: { shell: "bash" } },
    }).toYamlString();
    assertStringIncludes(actYaml, "- name: Checkout");
    assertStringIncludes(actYaml, "if: github.ref == 'refs/heads/main'");
    assertStringIncludes(actYaml, "value: '${{ steps.check.outputs.ok }}'");
  }

  // 9. genuine cycles through StepRef.if (direct, inside dependsOn, and
  //    composite dependsOn) throw instead of dropping guards
  {
    const a = step({ id: "a", name: "A", run: "a", outputs: ["ok"] });
    const b = step({ id: "b", name: "B", run: "b", outputs: ["v"] });
    const bRef = step.if(a.outputs.ok.equals("true"))(b);
    assertThrows(
      () => stepsYaml([step.if(bRef.outputs.v.equals("1"))(a)]),
      Error,
      "Cycle detected in step ordering",
    );

    const dep = step({ id: "dep", name: "Dep", run: "dep" });
    const check = step.dependsOn(step.if(a.outputs.ok.equals("true"))(dep))({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["v"],
    });
    assertThrows(
      () => stepsYaml([step.if(check.outputs.v.equals("1"))(a)]),
      Error,
      "Cycle detected in step ordering",
    );

    const dep1 = step({ id: "dep1", name: "Dep1", run: "dep1" });
    const dep2 = step({ id: "dep2", name: "Dep2", run: "dep2" });
    const compCheck = step.dependsOn(
      step.if(a.outputs.ok.equals("true"))(step(dep1, dep2)),
    )({
      id: "comp_check",
      name: "CompCheck",
      run: "comp-check",
      outputs: ["v"],
    });
    assertThrows(
      () => stepsYaml([step.if(compCheck.outputs.v.equals("1"))(a)]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 10. un-entered StepRef.if cycles cannot mutually OR-absorb each other in
  //     Phase 2 (order-independent across direct, staggered, and mixed forms),
  //     while genuinely acyclic counterparts still resolve cleanly
  {
    const a = step({ id: "a", name: "A", run: "a", outputs: ["a"] });
    const b = step({
      id: "b",
      name: "B",
      if: x.or(a.outputs.a.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "d", name: "D", run: "d", outputs: ["d"] });
    const bRef = step.if(x.and(d.outputs.d.equals("1")))(b);
    const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);

    for (
      const cond of [
        x.and(bRef.outputs.b.equals("1")).and(dRef.outputs.d.equals("1")),
        x.and(dRef.outputs.d.equals("1")).and(bRef.outputs.b.equals("1")),
      ]
    ) {
      assertThrows(
        () => stepsYaml([step.if(cond)(a)]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // staggered 1-hop vs 2-hop un-entered StepRef.if cycle (both orders)
    const c = step({ id: "c", name: "C", run: "c", outputs: ["c"] });
    const cRef = step.if(x.and(dRef.outputs.d.equals("1")))(c);
    for (
      const cond of [
        x.and(bRef.outputs.b.equals("1")).and(cRef.outputs.c.equals("1")),
        x.and(cRef.outputs.c.equals("1")).and(bRef.outputs.b.equals("1")),
      ]
    ) {
      assertThrows(
        () => stepsYaml([step.if(cond)(a)]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // in-graph bare consumer + StepRef.if consumer cycle (both step orders)
    for (
      const list of [
        [
          step.if(x.and(d.outputs.d.equals("1")))(b),
          step.if(x.and(dRef.outputs.d.equals("1")))(a),
        ],
        [
          step.if(x.and(dRef.outputs.d.equals("1")))(a),
          step.if(x.and(d.outputs.d.equals("1")))(b),
        ],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // mixed dependsOn + StepRef.if un-entered cycles (both orders):
    // 2-step where dDepRef's narrower y guard does not absorb bRef's x && d.d
    const dNarrowDepRef = step.if(y).dependsOn(b)(d);
    for (
      const cond of [
        x.and(bRef.outputs.b.equals("1")).and(
          dNarrowDepRef.outputs.d.equals("1"),
        ),
        x.and(dNarrowDepRef.outputs.d.equals("1")).and(
          bRef.outputs.b.equals("1"),
        ),
      ]
    ) {
      assertThrows(
        () => stepsYaml([step.if(cond)(a)]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // 3-step mixed dependsOn + StepRef.if cycle: a -> d -> b -> a (both orders)
    const bOnARef = step.if(x.and(a.outputs.a.equals("1")))(
      step({ id: "b3", name: "B3", run: "b3", outputs: ["b"] }),
    );
    const dOnB3Ref = step.if(x).dependsOn(bOnARef.step)(d);
    for (
      const cond of [
        x.and(bOnARef.outputs.b.equals("1")).and(
          dOnB3Ref.outputs.d.equals("1"),
        ),
        x.and(dOnB3Ref.outputs.d.equals("1")).and(
          bOnARef.outputs.b.equals("1"),
        ),
      ]
    ) {
      assertThrows(
        () => stepsYaml([step.if(cond)(a)]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // when d.dependsOn(b) under x genuinely absorbs bRef's x && d.d, it
    // resolves cleanly (B -> D -> A) in both orders, matching explicit in-graph
    const dDepRef = step.if(x).dependsOn(b)(d);
    for (
      const cond of [
        x.and(bRef.outputs.b.equals("1")).and(dDepRef.outputs.d.equals("1")),
        x.and(dDepRef.outputs.d.equals("1")).and(bRef.outputs.b.equals("1")),
      ]
    ) {
      const depOut = stepsYaml([step.if(cond)(a)]);
      assertStringIncludes(
        depOut,
        `- name: B\n        id: b\n        if: matrix.x == '1'`,
      );
      assertEquals(
        depOut.indexOf("- name: B\n") < depOut.indexOf("- name: D\n") &&
          depOut.indexOf("- name: D\n") < depOut.indexOf("- name: A\n"),
        true,
      );
    }

    // genuinely acyclic counterpart: s -> root is absorbed, then fromStep widens
    // target and absorbs s cleanly
    const root = step({
      id: "root",
      name: "Root",
      run: "root",
      outputs: ["r"],
    });
    const fromStep = step({
      id: "from",
      name: "From",
      run: "from",
      outputs: ["f"],
    });
    const target = step({
      id: "target",
      name: "Target",
      run: "target",
      outputs: ["v"],
    });
    const s = step({
      id: "s",
      name: "S",
      if: x.or(root.outputs.r.equals("1")),
      run: "s",
      outputs: ["s"],
    });
    const targetRef = step.if(x.and(y).and(s.outputs.s.equals("1")))(target);
    const fromRef = step.if(x.and(target.outputs.v.equals("1")))(fromStep);
    const out = stepsYaml([
      step.if(
        x.and(fromRef.outputs.f.equals("1")).and(
          y.and(targetRef.outputs.v.equals("1")),
        ),
      )(root),
    ]);
    assertEquals(out.includes("- name: S\n"), false);
    assertEquals(
      out.indexOf("- name: Target\n") < out.indexOf("- name: From\n") &&
        out.indexOf("- name: From\n") < out.indexOf("- name: Root\n"),
      true,
    );
  }

  // 11. context propagates through unconditional intermediate steps inside
  //     StepRef.dependencies without throwing a false cycle
  {
    const deploy = step({
      id: "deploy",
      name: "Deploy",
      run: "deploy",
      outputs: ["d"],
    });
    const leaf = step({
      id: "leaf",
      name: "Leaf",
      if: x.or(deploy.outputs.d.equals("1")),
      run: "leaf",
    });
    const mid = step({ id: "mid", name: "Mid", run: "mid" });
    const check = step.dependsOn(mid.dependsOn(leaf))({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });

    const out = stepsYaml([
      mid,
      step.if(x.and(check.outputs.ok.equals("1")))(deploy),
    ]);
    assertStringIncludes(
      out,
      `- name: Leaf\n        id: leaf\n        if: matrix.x == '1'`,
    );
    assertEquals(
      out.indexOf("- name: Leaf\n") < out.indexOf("- name: Mid\n") &&
        out.indexOf("- name: Mid\n") < out.indexOf("- name: Check\n") &&
        out.indexOf("- name: Check\n") < out.indexOf("- name: Deploy\n"),
      true,
    );
  }

  // 12. distinct StepRefs on identically-rendered dep edge conditions merge
  //     sources during SCC simulation and preserve both modifiers
  {
    const z = expr("matrix.z").equals("1");
    const deploy = step({
      id: "deploy",
      name: "Deploy",
      run: "deploy",
      outputs: ["d"],
    });
    const extraDep = step({
      id: "extra",
      name: "Extra",
      if: x.or(deploy.outputs.d.equals("1")),
      run: "extra",
    });
    const shared = step({
      id: "shared",
      name: "Shared",
      run: "shared",
      outputs: ["v"],
    });
    const refA = step.if(z)(shared);
    const refB = step.if(z).dependsOn(extraDep)(shared);
    const mid = step({ id: "mid", name: "Mid", run: "mid" });
    const check = step.dependsOn(
      step.if(refA.outputs.v.equals("1"))(mid),
      step.if(refB.outputs.v.equals("1"))(mid),
    )({
      id: "check",
      name: "Check",
      run: "check",
      outputs: ["ok"],
    });

    const out = stepsYaml([
      step.if(x.and(check.outputs.ok.equals("1")))(deploy),
    ]);
    assertStringIncludes(
      out,
      `- name: Extra\n        id: extra\n        if: matrix.x == '1' && matrix.z == '1'`,
    );
    assertEquals(
      out.indexOf("- name: Extra\n") < out.indexOf("- name: Shared\n") &&
        out.indexOf("- name: Shared\n") < out.indexOf("- name: Mid\n") &&
        out.indexOf("- name: Mid\n") < out.indexOf("- name: Check\n") &&
        out.indexOf("- name: Check\n") < out.indexOf("- name: Deploy\n"),
      true,
    );
  }

  // 13. resurrected and Phase-2-activated StepRef cycles throw instead of
  //     widening cycle ancestors or dropping stalled cycle edges
  {
    // 3-step mixed dependsOn + condition-source cycle C -> A -> B -> C (both orders)
    const b = step({ id: "cb", name: "CB", run: "b", outputs: ["b"] });
    const c = step({ id: "cc", name: "CC", run: "c" });
    const bRef = step.dependsOn(c)(b);
    const a = step({
      id: "ca",
      name: "CA",
      if: x.or(bRef.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    for (
      const list of [
        [step.if(x)(a), step.if(y.and(a.outputs.a.equals("1")))(c)],
        [step.if(y.and(a.outputs.a.equals("1")))(c), step.if(x)(a)],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // multi-hop resurrected StepRef.dependencies cycle C -> A -> B -> M -> C
    // (direct leaf dep, multi-child composite dep, and composite whose children
    // all hit shouldSkipWiden)
    const m = step({ id: "cm", name: "CM", run: "m" });
    const m2 = step({ id: "cm2", name: "CM2", run: "m2" });
    const c2 = step({ id: "cc2", name: "CC2", run: "c2" });
    for (
      const [bMultiRef, extraSteps] of [
        [step.dependsOn(m.dependsOn(c))(b), []],
        [step.dependsOn(step.dependsOn(c)(m, m2))(b), []],
        [step.dependsOn(step.dependsOn(m)(c, c2))(b), [c2]],
      ] as const
    ) {
      const aMulti = step({
        id: "ca_multi",
        name: "CAMulti",
        if: x.or(bMultiRef.outputs.b.equals("1")),
        run: "a",
        outputs: ["a"],
      });
      assertThrows(
        () =>
          stepsYaml([
            step.if(x)(aMulti),
            step.if(y.and(aMulti.outputs.a.equals("1")))(c),
            ...extraSteps.map((s) =>
              step.if(y.and(aMulti.outputs.a.equals("1")))(s)
            ),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // 6-step chained resurrected StepRef cycle E -> D -> C -> M -> A -> B -> E
    const w = expr("matrix.w").equals("1");
    const cb6 = step({ id: "cb6", name: "CB6", run: "b", outputs: ["b"] });
    const cc6 = step({ id: "cc6", name: "CC6", run: "c", outputs: ["c"] });
    const cm6 = step({ id: "cm6", name: "CM6", run: "m" });
    const ce6 = step({ id: "ce6", name: "CE6", run: "e" });
    const bRef6 = step.dependsOn(ce6)(cb6);
    const ca6 = step({
      id: "ca6",
      name: "CA6",
      if: x.or(bRef6.outputs.b.equals("1")),
      run: "a",
    });
    const cRef6 = step.dependsOn(cm6.dependsOn(ca6))(cc6);
    const cd6 = step({
      id: "cd6",
      name: "CD6",
      if: w.or(cRef6.outputs.c.equals("1")),
      run: "d",
      outputs: ["d"],
    });
    assertThrows(
      () =>
        stepsYaml([
          step.if(x)(ca6),
          step.if(w)(cd6),
          step.if(y.and(cd6.outputs.d.equals("1")))(ce6),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    // stalled 4-step cycle D -> G -> A -> B -> D where Phase-2 widening from G
    // resurrects refB on A (both StepRef.dependsOn and un-entered StepRef.if)
    const z = expr("matrix.z").equals("1");
    const q = expr("matrix.q").equals("1");
    const failure = conditions.status.failure();

    const d1 = step({ id: "sd1", name: "SD1", run: "d", outputs: ["d"] });
    const b1 = step({ id: "sb1", name: "SB1", run: "b", outputs: ["b"] });
    const refB1 = step.dependsOn(d1)(b1);
    const a1 = step({ id: "sa1", name: "SA1", run: "a", outputs: ["a"] });
    const g1 = step({
      id: "sg1",
      name: "SG1",
      if: y.and(a1.outputs.a.equals("1")),
      run: "g",
    });
    assertThrows(
      () =>
        stepsYaml([
          step.dependsOn(g1)(d1),
          g1,
          step.if(x.and(z)).dependsOn(b1)(a1),
          step.if(x.and(z).and(failure).and(refB1.outputs.b.equals("1")))(a1),
          step.if(y.and(failure))(a1),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    const d2 = step({ id: "sd2", name: "SD2", run: "d", outputs: ["d"] });
    const b2 = step({ id: "sb2", name: "SB2", run: "b", outputs: ["b"] });
    const refB2 = step.if(d2.outputs.d.equals("1"))(b2);
    const a2 = step({ id: "sa2", name: "SA2", run: "a", outputs: ["a"] });
    const g2 = step({
      id: "sg2",
      name: "SG2",
      if: y.and(a2.outputs.a.equals("1")),
      run: "g",
    });
    for (
      const list of [
        // un-entered b2 pulled solely through resurrected refB2
        [
          step.dependsOn(g2)(d2),
          g2,
          step.if(x.and(z))(a2),
          step.if(x.and(z).and(failure).and(refB2.outputs.b.equals("1")))(a2),
          step.if(y.and(failure))(a2),
        ],
        // in-graph b2 via non-status-check dependsOn does not absorb refB2's
        // failure()-guarded d2.d branch
        [
          step.dependsOn(g2)(d2),
          g2,
          step.if(x.and(z)).dependsOn(b2)(a2),
          step.if(x.and(z).and(failure).and(refB2.outputs.b.equals("1")))(a2),
          step.if(y.and(failure))(a2),
        ],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // bare b2 alongside directly-live refB2 on a2 forwards a2's failure()
    // context to b2, absorbing refB2's d2.d condition without g2
    const bareRefOut = stepsYaml([
      step.dependsOn(g2)(d2),
      g2,
      step.if(x.and(z))(a2),
      step.if(q.and(b2.outputs.b.equals("1")))(a2),
      step.if(x.and(z).and(failure).and(refB2.outputs.b.equals("1")))(a2),
      step.if(y.and(failure))(a2),
    ]);
    assertEquals(bareRefOut.includes("steps.sd2.outputs.d"), false);
    assertEquals(
      bareRefOut.indexOf("- name: SB2\n") <
          bareRefOut.indexOf("- name: SA2\n") &&
        bareRefOut.indexOf("- name: SA2\n") <
          bareRefOut.indexOf("- name: SG2\n") &&
        bareRefOut.indexOf("- name: SG2\n") <
          bareRefOut.indexOf("- name: SD2\n"),
      true,
    );
  }

  // 14. tainted StepRef.dependsOn activation does not misclassify an actionable
  //     resurrected edge as a hard cycle or persist across Phase-2 refinement,
  //     while genuine StepRef.dependsOn, config.if, and paradoxical cycles throw
  {
    const w = expr("matrix.w").equals("1");
    const z = expr("matrix.z").equals("1");
    const ok = conditions.status.success();
    const notOk = ok.not();

    const a = step({ id: "ra", name: "RA", run: "a", outputs: ["a"] });
    const b = step({ id: "rb", name: "RB", run: "b", outputs: ["b"] });
    const c = step({ id: "rc", name: "RC", run: "c", outputs: ["c"] });
    const d = step({ id: "rd", name: "RD", run: "d", outputs: ["d"] });
    const m = step({ id: "rm", name: "RM", run: "m", outputs: ["m"] });
    const refM = step.dependsOn(d)(m);

    const aItems = [step.if(x.and(notOk).and(b.outputs.b.equals("1")))(a)];
    const bDepItems = [
      step.if(x.and(ok)).dependsOn(m)(b),
      step.if(x.and(ok).and(refM.outputs.m.equals("1")))(b),
    ];
    const cItems = [
      step.if(w.and(ok))(c),
      step.if(w.and(ok).and(a.outputs.a.equals("1")))(c),
      step.if(x.and(notOk))(c),
    ];
    const dItems = [step.if(w.and(notOk).and(c.outputs.c.equals("1")))(d)];

    for (
      const list of [
        [...aItems, ...bDepItems, ...cItems, ...dItems],
        [...dItems, ...cItems, ...bDepItems, ...aItems],
        [...bDepItems, ...dItems, ...aItems, ...cItems],
      ]
    ) {
      const outWithDep = stepsYaml(list);
      assertStringIncludes(
        outWithDep,
        `- name: RB\n        id: rb\n        if: always() && matrix.x == '1'`,
      );
      assertStringIncludes(
        outWithDep,
        `- name: RM\n        id: rm\n        if: always() && matrix.x == '1'`,
      );
      assertEquals(outWithDep.includes("steps.ra.outputs.a"), false);
      assertEquals(outWithDep.includes("steps.rm.outputs.m"), false);
      assertEquals(
        outWithDep.indexOf("- name: RM\n") <
            outWithDep.indexOf("- name: RB\n") &&
          outWithDep.indexOf("- name: RB\n") <
            outWithDep.indexOf("- name: RA\n") &&
          outWithDep.indexOf("- name: RC\n") <
            outWithDep.indexOf("- name: RD\n"),
        true,
      );
    }

    // variant without explicit B.dependsOn(M): refM stays absorbed and M is omitted
    const outNoDep = stepsYaml([
      ...aItems,
      step.if(x.and(ok))(b),
      step.if(x.and(ok).and(refM.outputs.m.equals("1")))(b),
      ...cItems,
      ...dItems,
    ]);
    assertEquals(outNoDep.includes("- name: RM\n"), false);
    assertStringIncludes(
      outNoDep,
      `- name: RB\n        id: rb\n        if: always() && matrix.x == '1'`,
    );
    assertEquals(outNoDep.includes("steps.ra.outputs.a"), false);
    assertEquals(
      outNoDep.indexOf("- name: RB\n") < outNoDep.indexOf("- name: RA\n") &&
        outNoDep.indexOf("- name: RC\n") < outNoDep.indexOf("- name: RD\n"),
      true,
    );

    // variant with live plain M reference alongside absorbed refM on B
    const outPlainAndRef = stepsYaml([
      ...aItems,
      step.if(z.and(m.outputs.m.equals("1")))(b),
      step.if(x.and(ok))(b),
      step.if(x.and(ok).and(refM.outputs.m.equals("1")))(b),
      ...cItems,
      ...dItems,
    ]);
    assertEquals(outPlainAndRef.includes("steps.ra.outputs.a"), false);
    assertEquals(
      outPlainAndRef.indexOf("- name: RM\n") <
          outPlainAndRef.indexOf("- name: RB\n") &&
        outPlainAndRef.indexOf("- name: RB\n") <
          outPlainAndRef.indexOf("- name: RA\n") &&
        outPlainAndRef.indexOf("- name: RC\n") <
          outPlainAndRef.indexOf("- name: RD\n"),
      true,
    );

    // genuine 3-step cycles A -> B -> M -> A still throw (Phase-2 refinement
    // does not exclude cycle-absorbed edges across dependsOn or config.if)
    const ca = step({ id: "c3a", name: "C3A", run: "a", outputs: ["a"] });
    const cb = step({ id: "c3b", name: "C3B", run: "b", outputs: ["b"] });
    const cm = step({ id: "c3m", name: "C3M", run: "m", outputs: ["m"] });
    const refCM = step.dependsOn(ca)(cm);
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(cb.outputs.b.equals("1")))(ca),
          step.if(x.and(refCM.outputs.m.equals("1")))(cb),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
    const cmCfg = step({
      id: "c3m_cfg",
      name: "C3MCfg",
      if: ca.outputs.a.equals("1"),
      run: "m",
      outputs: ["m"],
    });
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(cb.outputs.b.equals("1")))(ca),
          step.if(x.and(cmCfg.outputs.m.equals("1")))(cb),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    // genuine 4-step cycle A -> B (refC4B = step.dependsOn(D)(B)) -> D -> C -> A
    // still throws (Phase-2 refinement includes refC4B.dependencies in noFromSim)
    const c4a = step({ id: "c4a", name: "C4A", run: "a", outputs: ["a"] });
    const c4b = step({ id: "c4b", name: "C4B", run: "b", outputs: ["b"] });
    const c4c = step({ id: "c4c", name: "C4C", run: "c", outputs: ["c"] });
    const c4d = step({ id: "c4d", name: "C4D", run: "d", outputs: ["d"] });
    const refC4B = step.dependsOn(c4d)(c4b);
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(refC4B.outputs.b.equals("1")))(c4a),
          step.if(x.and(c4a.outputs.a.equals("1")))(c4c),
          step.if(x.and(c4c.outputs.c.equals("1")))(c4d),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    // genuine 5-step paradoxical cycle A -> B (refPB) -> D -> E -> C -> A
    // still throws in all orders (stale widening inside noFromSim does not
    // falsely exclude A -> B)
    const notY = y.not();
    const pa = step({ id: "pa", name: "PA", run: "a", outputs: ["a"] });
    const pb = step({ id: "pb", name: "PB", run: "b", outputs: ["b"] });
    const pc = step({ id: "pc", name: "PC", run: "c", outputs: ["c"] });
    const pe = step({ id: "pe", name: "PE", run: "e", outputs: ["e"] });
    const pd = step({
      id: "pd",
      name: "PD",
      if: y.or(pe.outputs.e.equals("1")),
      run: "d",
    });
    const refPB = step.dependsOn(pd)(pb);
    const pItems = [
      step.if(notY.and(refPB.outputs.b.equals("1")))(pa),
      step.if(y)(pd),
      step.if(notY.and(pc.outputs.c.equals("1")))(pe),
      step.if(notY.and(pa.outputs.a.equals("1")))(pc),
    ];
    for (const list of [pItems, [...pItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // genuine 4-step cycle A -> B -> M -> D -> A where M is already entered
    // into noFromSim under a narrow context x that absorbs M.config.if, while
    // A -> B delivers wider context y that un-absorbs M.config.if
    {
      const ha = step({ id: "ha", name: "HA", run: "a", outputs: ["a"] });
      const hd = step({ id: "hd", name: "HD", run: "d", outputs: ["d"] });
      const he = step({ id: "he", name: "HE", run: "e", outputs: ["e"] });
      const hm = step({
        id: "hm",
        name: "HM",
        if: x.or(hd.outputs.d.equals("1")).and(x.or(he.outputs.e.equals("1"))),
        run: "m",
        outputs: ["m"],
      });
      const hb = step({
        id: "hb",
        name: "HB",
        if: hm.outputs.m.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const items = [
        step.if(y.and(hb.outputs.b.equals("1")))(ha),
        step.if(y.and(ha.outputs.a.equals("1")))(hd),
        step.if(x.and(hm.outputs.m.equals("1")))(he),
      ];
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // same via StepRef.dependsOn: B reaches M via refB.dependencies
      const hb2 = step({ id: "hb2", name: "HB2", run: "b", outputs: ["b"] });
      const refHB2 = step.dependsOn(hm)(hb2);
      const refItems = [
        step.if(y.and(refHB2.outputs.b.equals("1")))(ha),
        step.if(y.and(ha.outputs.a.equals("1")))(hd),
        step.if(x.and(hm.outputs.m.equals("1")))(he),
      ];
      for (const list of [refItems, [...refItems].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // multi-hop forwarding across simEntries dependsOn: B -> M -> N -> D -> A
      // where E enters M -> N into noFromSim under x (absorbing N.config.if)
      // and A -> B delivers y that flows through M's dependsOn edge to un-absorb N
      const hn = step({
        id: "hn",
        name: "HN",
        if: x.or(hd.outputs.d.equals("1")).and(x.or(he.outputs.e.equals("1"))),
        run: "n",
        outputs: ["n"],
      });
      const hmMid = step({
        id: "hm_mid",
        name: "HMMid",
        run: "m",
        outputs: ["m"],
      });
      const refHmMid = step.dependsOn(hn)(hmMid);
      const hb3 = step({
        id: "hb3",
        name: "HB3",
        if: hmMid.outputs.m.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const multiItems = [
        step.if(y.and(hb3.outputs.b.equals("1")))(ha),
        step.if(y.and(ha.outputs.a.equals("1")))(hd),
        step.if(x.and(refHmMid.outputs.m.equals("1")))(he),
      ];
      for (const list of [multiItems, [...multiItems].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // multi-hop forwarding across a live in-sim condition-source edge:
      // HA -> HB -> HU -> HV -> HD -> HA where HU enters HV under x (absorbing
      // HV.config.if) and HA -> HB delivers y through HU -> HV to un-absorb HV
      const hu = step({ id: "hu", name: "HU", run: "u", outputs: ["u"] });
      const hv = step({
        id: "hv",
        name: "HV",
        if: x.or(hd.outputs.d.equals("1")),
        run: "v",
        outputs: ["v"],
      });
      const hb4 = step({
        id: "hb4",
        name: "HB4",
        if: hu.outputs.u.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const condHopItems = [
        step.if(y.and(hb4.outputs.b.equals("1")))(ha),
        step.if(y.and(ha.outputs.a.equals("1")))(hd),
        step.if(x.and(hv.outputs.v.equals("1")))(hu),
      ];
      for (const list of [condHopItems, [...condHopItems].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }

    // acyclic controls for Phase-2 dead-edge reachability:
    // 1. A -> B delivers x && !ok and M.config.if = x || D.d stays absorbed
    {
      const am = step({
        id: "am_abs",
        name: "AMAbs",
        if: x.or(d.outputs.d.equals("1")),
        run: "m",
        outputs: ["m"],
      });
      const ab = step({
        id: "ab_abs",
        name: "ABAbs",
        if: am.outputs.m.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const outAbs = stepsYaml([
        step.if(x.and(notOk).and(ab.outputs.b.equals("1")))(a),
        step.if(x.and(ok))(ab),
        ...cItems,
        ...dItems,
      ]);
      assertEquals(outAbs.includes("steps.rd.outputs.d"), false);
      assertEquals(
        outAbs.indexOf("- name: ABAbs\n") < outAbs.indexOf("- name: RA\n") &&
          outAbs.indexOf("- name: RC\n") < outAbs.indexOf("- name: RD\n"),
        true,
      );
    }

    // 2. simEntry contexts simplify to always() && x via complement merge,
    //    keeping M.config.if = always() || D.d absorbed when x && !ok arrives
    {
      const always = conditions.status.always();
      const fa = step({ id: "fa", name: "FA", run: "a", outputs: ["a"] });
      const fb = step({ id: "fb", name: "FB", run: "b", outputs: ["b"] });
      const fc = step({ id: "fc", name: "FC", run: "c", outputs: ["c"] });
      const fd = step({ id: "fd", name: "FD", run: "d", outputs: ["d"] });
      const fm = step({
        id: "fm",
        name: "FM",
        if: always.or(fd.outputs.d.equals("1")),
        run: "m",
        outputs: ["m"],
      });
      const refFM = step.dependsOn(fd)(fm);
      const outAlways = stepsYaml([
        step.if(x.and(notOk).and(fb.outputs.b.equals("1")))(fa),
        step.if(x.and(ok)).dependsOn(fm)(fb),
        step.if(x.and(ok).and(refFM.outputs.m.equals("1")))(fb),
        step.if(x.and(notOk))(fm),
        step.if(w.and(ok))(fc),
        step.if(w.and(ok).and(fa.outputs.a.equals("1")))(fc),
        step.if(x.and(notOk))(fc),
        step.if(w.and(notOk).and(fc.outputs.c.equals("1")))(fd),
      ]);
      assertEquals(outAlways.includes("steps.fd.outputs.d"), false);
      assertEquals(
        outAlways.indexOf("- name: FM\n") < outAlways.indexOf("- name: FB\n") &&
          outAlways.indexOf("- name: FB\n") <
            outAlways.indexOf("- name: FA\n") &&
          outAlways.indexOf("- name: FC\n") < outAlways.indexOf("- name: FD\n"),
        true,
      );
    }

    // 3. FiredSimTarget.refs keeps per-StepRef firing contexts isolated from
    //    plain references to an unconditional target step (refPB2's x guard
    //    absorbs PM2.config.if = x || PD2.d even though plain PB2 fired under y)
    {
      const pa2 = step({ id: "pa2", name: "PA2", run: "a", outputs: ["a"] });
      const pb2 = step({ id: "pb2", name: "PB2", run: "b", outputs: ["b"] });
      const pc2 = step({ id: "pc2", name: "PC2", run: "c", outputs: ["c"] });
      const pd2 = step({ id: "pd2", name: "PD2", run: "d", outputs: ["d"] });
      const pm2 = step({
        id: "pm2",
        name: "PM2",
        if: x.or(pd2.outputs.d.equals("1")),
        run: "m",
        outputs: ["m"],
      });
      const refPB2 = step.if(x).dependsOn(pm2)(pb2);
      const outIso = stepsYaml([
        step.if(y.and(pb2.outputs.b.equals("1")))(pa2),
        step.if(x.and(notOk).and(refPB2.outputs.b.equals("1")))(pa2),
        pb2,
        step.if(w.and(ok).and(pa2.outputs.a.equals("1")))(pc2),
        step.if(y)(pc2),
        step.if(x.and(notOk))(pc2),
        step.if(w.and(notOk).and(pc2.outputs.c.equals("1")))(pd2),
      ]);
      assertEquals(outIso.includes("- name: PM2\n"), false);
      assertEquals(outIso.includes("steps.pb2.outputs.b"), false);
      assertEquals(outIso.includes("steps.pd2.outputs.d"), false);
      assertEquals(
        outIso.indexOf("- name: PA2\n") < outIso.indexOf("- name: PC2\n") &&
          outIso.indexOf("- name: PC2\n") < outIso.indexOf("- name: PD2\n"),
        true,
      );
    }
  }
});

Deno.test("status-check preservation in absorption drops strictly narrower status-check branches", () => {
  const x = expr("matrix.x").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const failure = conditions.status.failure();

  // cyclic variant: x && failure() absorbs x && failure() && s.ok even when
  // plain x forces status-check preservation
  {
    const deploy = step({
      id: "d",
      name: "Deploy",
      run: "d",
      outputs: ["d"],
    });
    const s = step({
      id: "s",
      name: "S",
      if: deploy.outputs.d.equals("1"),
      run: "s",
      outputs: ["ok"],
    });
    const items = [
      step.if(x.and(failure))(deploy),
      step.if(x.and(failure).and(s.outputs.ok.equals("1")))(deploy),
      step.if(x)(deploy),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: S\n"), false);
      assertEquals(out.includes("steps.s.outputs.ok"), false);
      assertStringIncludes(out, "failure()");
      assertStringIncludes(out, "matrix.x == '1'");
    }
  }

  // acyclic variant: strictly narrower status-check branch does not pull in S
  {
    const deploy = step({ id: "d2", name: "Deploy2", run: "d2" });
    const s = step({ id: "s2", name: "S2", run: "s2", outputs: ["ok"] });
    const out = stepsYaml([
      step.if(x.and(failure))(deploy),
      step.if(x.and(failure).and(s.outputs.ok.equals("1")))(deploy),
      step.if(x)(deploy),
    ]);
    assertEquals(out.includes("- name: S2\n"), false);
    assertEquals(out.includes("steps.s2.outputs.ok"), false);
    assertStringIncludes(
      out,
      `      - name: Deploy2\n        id: d2\n        if: matrix.x == '1' && (failure() || success())`,
    );
  }

  // OR-cover with status-check preservation:
  // 1. a && failure() and b && failure() OR-cover (a || b) && failure() && s.ok
  //    in both orders, keeping the same 4 surviving branches
  {
    const deploy = step({
      id: "d3",
      name: "Deploy3",
      run: "d3",
      outputs: ["d"],
    });
    const s = step({
      id: "s3",
      name: "S3",
      if: deploy.outputs.d.equals("1"),
      run: "s3",
      outputs: ["ok"],
    });
    const items = [
      step.if(a)(deploy),
      step.if(b)(deploy),
      step.if(a.and(failure))(deploy),
      step.if(b.and(failure))(deploy),
      step.if(a.or(b).and(failure).and(s.outputs.ok.equals("1")))(deploy),
    ];
    const outFwd = stepsYaml(items);
    assertEquals(outFwd.includes("- name: S3\n"), false);
    assertEquals(outFwd.includes("steps.s3.outputs.ok"), false);
    assertStringIncludes(
      outFwd,
      `      - name: Deploy3\n        id: d3\n        if: (success() && matrix.a == '1') || (success() && matrix.b == '1') || (matrix.a == '1' && failure()) || (matrix.b == '1' && failure())`,
    );
    const outRev = stepsYaml([...items].reverse());
    assertEquals(outRev.includes("- name: S3\n"), false);
    assertEquals(outRev.includes("steps.s3.outputs.ok"), false);
    assertStringIncludes(
      outRev,
      `      - name: Deploy3\n        id: d3\n        if: (matrix.b == '1' && failure()) || (matrix.a == '1' && failure()) || (success() && matrix.b == '1') || (success() && matrix.a == '1')`,
    );
  }

  // 2. non-status-check a and b do not OR-cover the only status-check branch,
  //    while (a || b) && failure() still strictly absorbs the narrower s.ok branch
  {
    const deploy = step({
      id: "d4",
      name: "Deploy4",
      run: "d4",
      outputs: ["d"],
    });
    const s = step({
      id: "s4",
      name: "S4",
      if: deploy.outputs.d.equals("1"),
      run: "s4",
      outputs: ["ok"],
    });
    const items = [
      step.if(a)(deploy),
      step.if(b)(deploy),
      step.if(a.or(b).and(failure))(deploy),
      step.if(a.or(b).and(failure).and(s.outputs.ok.equals("1")))(deploy),
    ];
    const outFwd = stepsYaml(items);
    assertEquals(outFwd.includes("- name: S4\n"), false);
    assertEquals(outFwd.includes("steps.s4.outputs.ok"), false);
    assertStringIncludes(
      outFwd,
      `      - name: Deploy4\n        id: d4\n        if: (success() && matrix.a == '1') || (success() && matrix.b == '1') || ((matrix.a == '1' || matrix.b == '1') && failure())`,
    );
    const outRev = stepsYaml([...items].reverse());
    assertEquals(outRev.includes("- name: S4\n"), false);
    assertEquals(outRev.includes("steps.s4.outputs.ok"), false);
    assertStringIncludes(
      outRev,
      `      - name: Deploy4\n        id: d4\n        if: ((matrix.a == '1' || matrix.b == '1') && failure()) || (success() && matrix.b == '1') || (success() && matrix.a == '1')`,
    );
  }

  // 3. status check inside one disjunct branch: `[b, failure() && b,
  //    (failure() || (success() && a)) && b && s.ok]` absorbs s.ok in both
  //    orders, while bare `a` inside the status branch stays live on `cancelled()`
  {
    const deploy = step({
      id: "d5",
      name: "Deploy5",
      run: "d5",
      outputs: ["d"],
    });
    const s = step({
      id: "s5",
      name: "S5",
      if: deploy.outputs.d.equals("1"),
      run: "s5",
      outputs: ["ok"],
    });
    const coveredItems = [
      step.if(b)(deploy),
      step.if(failure.and(b))(deploy),
      step.if(
        failure.or(conditions.status.success().and(a)).and(b).and(
          s.outputs.ok.equals("1"),
        ),
      )(deploy),
    ];
    for (const list of [coveredItems, [...coveredItems].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: S5\n"), false);
      assertEquals(out.includes("steps.s5.outputs.ok"), false);
      assertStringIncludes(out, "failure()");
      assertStringIncludes(out, "matrix.b == '1'");
    }
    assertThrows(
      () =>
        stepsYaml([
          step.if(b)(deploy),
          step.if(failure.and(b))(deploy),
          step.if(failure.or(a).and(b).and(s.outputs.ok.equals("1")))(deploy),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 4. partial status-check OR-cover: `always() && b` + `a && failure()` cover
  //    `(a || b) && failure() && s.ok` in both orders, while bare `b` keeps s.ok
  //    live on `failure() && b && !a`
  {
    const deploy = step({
      id: "d6",
      name: "Deploy6",
      run: "d6",
      outputs: ["d"],
    });
    const s = step({
      id: "s6",
      name: "S6",
      if: deploy.outputs.d.equals("1"),
      run: "s6",
      outputs: ["ok"],
    });
    const coveredItems = [
      step.if(a)(deploy),
      step.if(conditions.status.always().and(b))(deploy),
      step.if(a.and(failure))(deploy),
      step.if(a.or(b).and(failure).and(s.outputs.ok.equals("1")))(deploy),
    ];
    for (const list of [coveredItems, [...coveredItems].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: S6\n"), false);
      assertEquals(out.includes("steps.s6.outputs.ok"), false);
      assertStringIncludes(out, "matrix.a == '1' && failure()");
    }
    assertThrows(
      () =>
        stepsYaml([
          step.if(a)(deploy),
          step.if(b)(deploy),
          step.if(a.and(failure))(deploy),
          step.if(a.or(b).and(failure).and(s.outputs.ok.equals("1")))(deploy),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 5. multiple incomparable status-check branches are order-independent both
  //    at top level and after common-factor extraction
  {
    const y = expr("matrix.y").equals("1");
    const c = expr("matrix.c").equals("1");
    const deploy = step({ id: "d7", name: "Deploy7", run: "d7" });
    const s = step({ id: "s7", name: "S7", run: "s7", outputs: ["ok"] });
    const orders = [
      [
        step.if(y.and(failure).and(s.outputs.ok.equals("1")))(deploy),
        step.if(x.and(failure))(deploy),
        step.if(y)(deploy),
        step.if(x)(deploy),
      ],
      [
        step.if(x.and(failure))(deploy),
        step.if(y.and(failure).and(s.outputs.ok.equals("1")))(deploy),
        step.if(x)(deploy),
        step.if(y)(deploy),
      ],
      [
        step.if(x)(deploy),
        step.if(y)(deploy),
        step.if(x.and(failure))(deploy),
        step.if(y.and(failure).and(s.outputs.ok.equals("1")))(deploy),
      ],
    ];
    for (const list of orders) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: S7\n");
      assertStringIncludes(out, "matrix.x == '1' && failure()");
      assertStringIncludes(
        out,
        "matrix.y == '1' && failure() && steps.s7.outputs.ok == '1'",
      );
    }

    const deployFactored = step({ id: "d8", name: "Deploy8", run: "d8" });
    const sFactored = step({
      id: "s8",
      name: "S8",
      run: "s8",
      outputs: ["ok"],
    });
    const factoredOrders = [
      [
        step.if(c.and(y).and(failure).and(sFactored.outputs.ok.equals("1")))(
          deployFactored,
        ),
        step.if(c.and(x).and(failure))(deployFactored),
        step.if(c.and(y))(deployFactored),
        step.if(c.and(x))(deployFactored),
      ],
      [
        step.if(c.and(x).and(failure))(deployFactored),
        step.if(c.and(y).and(failure).and(sFactored.outputs.ok.equals("1")))(
          deployFactored,
        ),
        step.if(c.and(x))(deployFactored),
        step.if(c.and(y))(deployFactored),
      ],
    ];
    for (const list of factoredOrders) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: S8\n");
      assertStringIncludes(out, "matrix.x == '1' && failure()");
      assertStringIncludes(
        out,
        "matrix.y == '1' && failure() && steps.s8.outputs.ok == '1'",
      );
    }
  }

  // 6. matching AND-child sources survive Pass 2 strict-subset and OR-cover
  //    absorption while dropped branch sources do not leak
  {
    const chk = step({
      id: "chk_src",
      name: "ChkSrc",
      run: "chk",
      outputs: ["ok"],
    });
    const deploy = step({
      id: "d9",
      name: "Deploy9",
      run: "d9",
      outputs: ["d"],
    });
    const s = step({
      id: "s9",
      name: "S9",
      if: deploy.outputs.d.equals("1"),
      run: "s9",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.chk_src.outputs.ok").equals("1");
    const outStrict = stepsYaml([
      step.if(untypedChk)(deploy),
      step.if(untypedChk.and(failure))(deploy),
      step.if(
        chk.outputs.ok.equals("1").and(failure).and(s.outputs.ok.equals("1")),
      )(deploy),
    ]);
    assertStringIncludes(outStrict, "- name: ChkSrc\n");
    assertEquals(outStrict.includes("- name: S9\n"), false);
    assertEquals(
      outStrict.indexOf("- name: ChkSrc\n") <
        outStrict.indexOf("- name: Deploy9\n"),
      true,
    );

    const chkOr = step({
      id: "chk_or",
      name: "ChkOr",
      run: "chk",
      outputs: ["ok"],
    });
    const deployOr = step({
      id: "d10",
      name: "Deploy10",
      run: "d10",
      outputs: ["d"],
    });
    const sOr = step({
      id: "s10",
      name: "S10",
      if: deployOr.outputs.d.equals("1"),
      run: "s10",
      outputs: ["ok"],
    });
    const untypedChkOr = expr("steps.chk_or.outputs.ok").equals("1");
    const outOr = stepsYaml([
      step.if(untypedChkOr)(deployOr),
      step.if(conditions.status.always().and(b))(deployOr),
      step.if(untypedChkOr.and(failure))(deployOr),
      step.if(
        chkOr.outputs.ok.equals("1").or(b).and(failure).and(
          sOr.outputs.ok.equals("1"),
        ),
      )(deployOr),
    ]);
    assertStringIncludes(outOr, "- name: ChkOr\n");
    assertEquals(outOr.includes("- name: S10\n"), false);
    assertEquals(
      outOr.indexOf("- name: ChkOr\n") <
        outOr.indexOf("- name: Deploy10\n"),
      true,
    );
    assertThrows(
      () =>
        stepsYaml([
          step.if(untypedChkOr)(deployOr),
          step.if(b)(deployOr),
          step.if(untypedChkOr.and(failure))(deployOr),
          step.if(
            chkOr.outputs.ok.equals("1").or(b).and(failure).and(
              sOr.outputs.ok.equals("1"),
            ),
          )(deployOr),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 7. direct chained .or() / .and() passed as a single step.if() drops
  //    strictly narrower restored status-check branches
  {
    const deploy = step({
      id: "d11",
      name: "Deploy11",
      run: "d11",
      outputs: ["d"],
    });
    const s = step({
      id: "s11",
      name: "S11",
      if: deploy.outputs.d.equals("1"),
      run: "s11",
      outputs: ["ok"],
    });
    const chainedOr = x
      .or(x.and(failure))
      .or(x.and(failure).and(s.outputs.ok.equals("1")));
    const outOr = stepsYaml([step.if(chainedOr)(deploy)]);
    assertEquals(outOr.includes("- name: S11\n"), false);
    assertEquals(outOr.includes("steps.s11.outputs.ok"), false);
    assertStringIncludes(
      outOr,
      `      - name: Deploy11\n        id: d11\n        if: matrix.x == '1' || (matrix.x == '1' && failure())`,
    );

    const chainedAnd = x
      .and(x.or(failure))
      .and(x.or(failure).or(s.outputs.ok.equals("1")));
    const outAnd = stepsYaml([step.if(chainedAnd)(deploy)]);
    assertEquals(outAnd.includes("- name: S11\n"), false);
    assertEquals(outAnd.includes("steps.s11.outputs.ok"), false);
    assertStringIncludes(
      outAnd,
      `      - name: Deploy11\n        id: d11\n        if: matrix.x == '1' && (matrix.x == '1' || failure())`,
    );
  }
});

Deno.test("resurrected StepRef.dependencies onto already-processed steps replay and detect cycles", () => {
  const r = expr("matrix.r").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const q = expr("matrix.q").equals("1");

  // 1. acyclic resurrection: A activates bRef = step.dependsOn(c2)(b) while b
  //    is unprocessed and c2 is already processed; replay pins b -> c2 so c2
  //    receives x || y before running, pulls in K, and widens D
  {
    const d = step({ id: "hd1", name: "D", run: "d" });
    const k = step({ id: "hk1", name: "K", run: "k", outputs: ["k"] });
    const b = step({ id: "hb1", name: "B", run: "b", outputs: ["b"] });
    const p2 = step({ id: "hp21", name: "P2", run: "p2" });
    const w = step({ id: "hw1", name: "W", run: "w", outputs: ["w"] });
    const c2 = step({
      id: "hc21",
      name: "C2",
      if: r.or(k.outputs.k.equals("1")),
      run: "c2",
      outputs: ["c2"],
    });
    const bRef = step.dependsOn(c2)(b);
    const a = step({
      id: "ha1",
      name: "A",
      if: x.or(bRef.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: "hu1",
      name: "U",
      if: y.and(a.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    const p = step({
      id: "hp1",
      name: "P",
      if: z.and(u.outputs.u.equals("1")),
      run: "p",
      outputs: ["p"],
    });

    const items = [
      step.if(q).dependsOn(p2.dependsOn(b))(p),
      step.if(q.and(w.outputs.w.equals("1")))(p),
      step.if(r.and(p.outputs.p.equals("1"))).dependsOn(d)(c2),
      step.if(r.and(c2.outputs.c2.equals("1")))(w),
      step.if(x)(a),
      u,
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: K\n        id: hk1");
      assertStringIncludes(out, "- name: D\n        id: hd1");
      assertStringIncludes(out, "steps.hk1.outputs.k == '1'");
      assertEquals(
        out.indexOf("- name: K\n") < out.indexOf("- name: C2\n") &&
          out.indexOf("- name: D\n") < out.indexOf("- name: C2\n") &&
          out.indexOf("- name: C2\n") < out.indexOf("- name: B\n") &&
          out.indexOf("- name: B\n") < out.indexOf("- name: P2\n") &&
          out.indexOf("- name: B\n") < out.indexOf("- name: A\n") &&
          out.indexOf("- name: A\n") < out.indexOf("- name: U\n") &&
          out.indexOf("- name: U\n") < out.indexOf("- name: P\n"),
        true,
      );
      // both D and K receive r, x, and y
      for (const name of ["D", "K"]) {
        const start = out.indexOf(`- name: ${name}\n`);
        const next = out.indexOf("\n      - name:", start + 1);
        const block = next === -1 ? out.slice(start) : out.slice(start, next);
        assertStringIncludes(block, "matrix.r == '1'");
        assertStringIncludes(block, "matrix.x == '1'");
        assertStringIncludes(block, "matrix.y == '1'");
      }
    }
  }

  // 2. genuine 4-step cycle variant: replacing k.outputs.k with p.outputs.p in
  //    c2.config.if creates P -> P2 -> B -> C2 -> P, which throws in all orders
  {
    const d = step({ id: "hd2", name: "D", run: "d" });
    const b = step({ id: "hb2", name: "B", run: "b", outputs: ["b"] });
    const p2 = step({ id: "hp22", name: "P2", run: "p2" });
    const w = step({ id: "hw2", name: "W", run: "w", outputs: ["w"] });
    const p = step({
      id: "hp2",
      name: "P",
      run: "p",
      outputs: ["p"],
    });
    const c2 = step({
      id: "hc22",
      name: "C2",
      if: r.or(p.outputs.p.equals("1")),
      run: "c2",
      outputs: ["c2"],
    });
    const bRef = step.dependsOn(c2)(b);
    const a = step({
      id: "ha2",
      name: "A",
      if: x.or(bRef.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: "hu2",
      name: "U",
      if: y.and(a.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    const items = [
      step.if(q).dependsOn(p2.dependsOn(b))(p),
      step.if(q.and(w.outputs.w.equals("1")))(p),
      step.if(z.and(u.outputs.u.equals("1")))(p),
      step.if(r.and(p.outputs.p.equals("1"))).dependsOn(d)(c2),
      step.if(r.and(c2.outputs.c2.equals("1")))(w),
      step.if(x)(a),
      u,
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. nested multi-hop StepRef.dependencies (b -> m -> c2): both acyclic and
  //    cyclic variants resolve and detect cycles cleanly in both orders
  {
    const d = step({ id: "hd3", name: "D", run: "d" });
    const k = step({ id: "hk3", name: "K", run: "k", outputs: ["k"] });
    const m = step({ id: "hm3", name: "M", run: "m" });
    const b = step({ id: "hb3", name: "B", run: "b", outputs: ["b"] });
    const p2 = step({ id: "hp23", name: "P2", run: "p2" });
    const w = step({ id: "hw3", name: "W", run: "w", outputs: ["w"] });
    const c2 = step({
      id: "hc23",
      name: "C2",
      if: r.or(k.outputs.k.equals("1")),
      run: "c2",
      outputs: ["c2"],
    });
    const bRef = step.dependsOn(m.dependsOn(c2))(b);
    const a = step({
      id: "ha3",
      name: "A",
      if: x.or(bRef.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: "hu3",
      name: "U",
      if: y.and(a.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    const p = step({
      id: "hp3",
      name: "P",
      if: z.and(u.outputs.u.equals("1")),
      run: "p",
      outputs: ["p"],
    });
    const acyclicItems = [
      step.if(q).dependsOn(p2.dependsOn(b))(p),
      step.if(q.and(w.outputs.w.equals("1")))(p),
      step.if(r.and(p.outputs.p.equals("1"))).dependsOn(d)(c2),
      step.if(r.and(c2.outputs.c2.equals("1")))(w),
      step.if(x)(a),
      u,
    ];
    for (const list of [acyclicItems, [...acyclicItems].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: K\n        id: hk3");
      assertStringIncludes(out, "- name: D\n        id: hd3");
      assertEquals(
        out.indexOf("- name: K\n") < out.indexOf("- name: C2\n") &&
          out.indexOf("- name: D\n") < out.indexOf("- name: C2\n") &&
          out.indexOf("- name: C2\n") < out.indexOf("- name: M\n") &&
          out.indexOf("- name: M\n") < out.indexOf("- name: B\n"),
        true,
      );
      for (const name of ["D", "K"]) {
        const start = out.indexOf(`- name: ${name}\n`);
        const next = out.indexOf("\n      - name:", start + 1);
        const block = next === -1 ? out.slice(start) : out.slice(start, next);
        assertStringIncludes(block, "matrix.r == '1'");
        assertStringIncludes(block, "matrix.x == '1'");
        assertStringIncludes(block, "matrix.y == '1'");
      }
    }

    // cyclic multi-hop nested StepRef.dependencies: P -> P2 -> B -> M -> C2 -> P
    const pCyc = step({ id: "hp3c", name: "P", run: "p", outputs: ["p"] });
    const c2Cyc = step({
      id: "hc23c",
      name: "C2",
      if: r.or(pCyc.outputs.p.equals("1")),
      run: "c2",
      outputs: ["c2"],
    });
    const bRefCyc = step.dependsOn(m.dependsOn(c2Cyc))(b);
    const aCyc = step({
      id: "ha3c",
      name: "A",
      if: x.or(bRefCyc.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const uCyc = step({
      id: "hu3c",
      name: "U",
      if: y.and(aCyc.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    const cycItems = [
      step.if(q).dependsOn(p2.dependsOn(b))(pCyc),
      step.if(q.and(w.outputs.w.equals("1")))(pCyc),
      step.if(z.and(uCyc.outputs.u.equals("1")))(pCyc),
      step.if(r.and(pCyc.outputs.p.equals("1"))).dependsOn(d)(c2Cyc),
      step.if(r.and(c2Cyc.outputs.c2.equals("1")))(w),
      step.if(x)(aCyc),
      uCyc,
    ];
    for (const list of [cycItems, [...cycItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. conditional StepRef.dependencies (edgeConds on b -> c2) with upstream
  //    propagated context (t via top -> p -> p2 -> b exercising initialDeps
  //    forwarding) and composite StepRef.dependencies (b -> {m1, m2} -> c2)
  {
    const s = expr("matrix.s").equals("1");
    const t = expr("matrix.t").equals("1");
    const d = step({ id: "hd4", name: "D", run: "d" });
    const k = step({ id: "hk4", name: "K", run: "k", outputs: ["k"] });
    const b = step({ id: "hb4", name: "B", run: "b", outputs: ["b"] });
    const p2 = step({ id: "hp24", name: "P2", run: "p2" });
    const w = step({ id: "hw4", name: "W", run: "w", outputs: ["w"] });
    const c2 = step({
      id: "hc24",
      name: "C2",
      if: r.or(k.outputs.k.equals("1")),
      run: "c2",
      outputs: ["c2"],
    });
    const bRef = step.dependsOn(step.if(s)(c2))(b);
    const a = step({
      id: "ha4",
      name: "A",
      if: x.or(bRef.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: "hu4",
      name: "U",
      if: y.and(a.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    const p = step({
      id: "hp4",
      name: "P",
      if: z.and(u.outputs.u.equals("1")),
      run: "p",
      outputs: ["p"],
    });
    const top = step({
      id: "htop4",
      name: "Top",
      if: t.and(p.outputs.p.equals("1")),
      run: "top",
    });
    const out = stepsYaml([
      top,
      step.if(q).dependsOn(p2.dependsOn(b))(p),
      step.if(q.and(w.outputs.w.equals("1")))(p),
      step.if(r.and(p.outputs.p.equals("1"))).dependsOn(d)(c2),
      step.if(r.and(c2.outputs.c2.equals("1")))(w),
      step.if(x)(a),
      u,
    ]);
    assertStringIncludes(out, "- name: K\n        id: hk4");
    assertEquals(
      out.indexOf("- name: K\n") < out.indexOf("- name: C2\n") &&
        out.indexOf("- name: C2\n") < out.indexOf("- name: B\n"),
      true,
    );
    const dStart = out.indexOf("- name: D\n");
    const dNext = out.indexOf("\n      - name:", dStart + 1);
    const dBlock = dNext === -1 ? out.slice(dStart) : out.slice(dStart, dNext);
    assertStringIncludes(dBlock, "matrix.x == '1' && matrix.s == '1'");
    assertStringIncludes(dBlock, "matrix.y == '1' && matrix.s == '1'");
    assertStringIncludes(
      dBlock,
      "matrix.t == '1' && matrix.z == '1' && matrix.s == '1'",
    );

    // composite StepRef.dependencies (both acyclic and cyclic)
    const m1 = step({ id: "hm41", name: "M1", run: "m1" });
    const m2 = step({ id: "hm42", name: "M2", run: "m2" });
    const bCompRef = step.dependsOn(step.dependsOn(c2)(m1, m2))(b);
    const aComp = step({
      id: "ha4c",
      name: "AComp",
      if: x.or(bCompRef.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const uComp = step({
      id: "hu4c",
      name: "UComp",
      if: y.and(aComp.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    const pComp = step({
      id: "hp4c",
      name: "PComp",
      if: z.and(uComp.outputs.u.equals("1")),
      run: "p",
      outputs: ["p"],
    });
    const outComp = stepsYaml([
      step.if(q).dependsOn(p2.dependsOn(b))(pComp),
      step.if(q.and(w.outputs.w.equals("1")))(pComp),
      step.if(r.and(pComp.outputs.p.equals("1"))).dependsOn(d)(c2),
      step.if(r.and(c2.outputs.c2.equals("1")))(w),
      step.if(x)(aComp),
      uComp,
    ]);
    assertStringIncludes(outComp, "- name: K\n        id: hk4");
    assertEquals(
      outComp.indexOf("- name: K\n") < outComp.indexOf("- name: C2\n") &&
        outComp.indexOf("- name: C2\n") < outComp.indexOf("- name: M1\n") &&
        outComp.indexOf("- name: C2\n") < outComp.indexOf("- name: M2\n") &&
        outComp.indexOf("- name: M1\n") < outComp.indexOf("- name: B\n") &&
        outComp.indexOf("- name: M2\n") < outComp.indexOf("- name: B\n"),
      true,
    );

    const pCompCyc = step({
      id: "hp4cc",
      name: "PCompCyc",
      run: "p",
      outputs: ["p"],
    });
    const c2CompCyc = step({
      id: "hc24cc",
      name: "C2CompCyc",
      if: r.or(pCompCyc.outputs.p.equals("1")),
      run: "c2",
      outputs: ["c2"],
    });
    const bCompRefCyc = step.dependsOn(step.dependsOn(c2CompCyc)(m1, m2))(b);
    const aCompCyc = step({
      id: "ha4cc",
      name: "ACompCyc",
      if: x.or(bCompRefCyc.outputs.b.equals("1")),
      run: "a",
      outputs: ["a"],
    });
    const uCompCyc = step({
      id: "hu4cc",
      name: "UCompCyc",
      if: y.and(aCompCyc.outputs.a.equals("1")),
      run: "u",
      outputs: ["u"],
    });
    assertThrows(
      () =>
        stepsYaml([
          step.if(q).dependsOn(p2.dependsOn(b))(pCompCyc),
          step.if(q.and(w.outputs.w.equals("1")))(pCompCyc),
          step.if(z.and(uCompCyc.outputs.u.equals("1")))(pCompCyc),
          step.if(r.and(pCompCyc.outputs.p.equals("1"))).dependsOn(d)(
            c2CompCyc,
          ),
          step.if(r.and(c2CompCyc.outputs.c2.equals("1")))(w),
          step.if(x)(aCompCyc),
          uCompCyc,
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 5. stale pinned StepRef.dependencies edge is unpinned cleanly once
  //    upstream widening settles (without self-widening via info.sim)
  {
    const pCond = expr("matrix.p").equals("1");
    const b1 = expr("matrix.b1").equals("1");
    const failure = conditions.status.failure();

    const A = step({ id: "sa5", name: "SA5", run: "a", outputs: ["a"] });
    const B = step({ id: "sb5", name: "SB5", run: "b", outputs: ["b"] });
    const J = step({ id: "sj5", name: "SJ5", run: "j", outputs: ["j"] });
    const refA = step.dependsOn(B)(A);
    const M = step({
      id: "sm5",
      name: "SM5",
      if: q.or(
        A.outputs.a.equals("1")
          .and(B.outputs.b.equals("1"))
          .and(J.outputs.j.equals("1")),
      ),
      run: "m",
      outputs: ["m"],
    });
    const F = step({
      id: "sf5",
      name: "SF5",
      if: q.or(M.outputs.m.equals("1")),
      run: "f",
      outputs: ["f"],
    });
    const E = step({ id: "se5", name: "SE5", run: "e", outputs: ["e"] });
    const G = step({
      id: "sg5",
      name: "SG5",
      if: y.and(E.outputs.e.equals("1")),
      run: "g",
      outputs: ["g"],
    });
    const H = step({
      id: "sh5",
      name: "SH5",
      if: r.and(J.outputs.j.equals("1")),
      run: "h",
      outputs: ["h"],
    });
    assertThrows(
      () =>
        stepsYaml([
          step.if(q)(F),
          step.if(q.and(G.outputs.g.equals("1")))(F),
          step.if(q)(M),
          step.if(x.and(z))(E),
          step.if(x.and(z).and(failure).and(F.outputs.f.equals("1")))(E),
          step.if(y.and(failure))(E),
          G,
          step.if(y.not())(J),
          step.if(pCond)(J),
          step.if(pCond.and(failure).and(refA.outputs.a.equals("1")))(J),
          step.if(r.and(failure))(J),
          H,
          step.if(q)(A),
          step.if(q)(B),
          step.if(b1)(B),
          step.if(b1.and(failure).and(A.outputs.a.equals("1")))(B),
          step.if(y.and(failure))(B),
          step.if(q.and(H.outputs.h.equals("1")))(B),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }
});

Deno.test("in-graph source SCC members keep Phase-2 live condition sources and preserved StepRef.if guards", () => {
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");

  // 1. 3 plain in-graph steps forming genuine cycle A -> M -> D -> A under
  //    y && !x when M.config.if = x || D.d is absorbed under M's narrow [x]
  {
    const a = step({ id: "ig1a", name: "IG1A", run: "a", outputs: ["a"] });
    const d = step({ id: "ig1d", name: "IG1D", run: "d", outputs: ["d"] });
    const m = step({
      id: "ig1m",
      name: "IG1M",
      if: x.or(d.outputs.d.equals("1")),
      run: "m",
      outputs: ["m"],
    });
    const iA = step.if(y.and(m.outputs.m.equals("1")))(a);
    const iM = step.if(x)(m);
    const iD = step.if(y.and(a.outputs.a.equals("1")))(d);
    for (
      const list of [
        [iA, iM, iD],
        [iA, iD, iM],
        [iM, iA, iD],
        [iM, iD, iA],
        [iD, iA, iM],
        [iD, iM, iA],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // acyclic counterpart: D -> A is absorbed under z while M -> D un-absorbs
    // under y, resolving cleanly to D -> M -> A
    const outAcyclic = stepsYaml([
      iA,
      iM,
      step.if(z)(d),
      step.if(z.and(a.outputs.a.equals("1")))(d),
    ]);
    assertEquals(outAcyclic.includes("steps.ig1a.outputs.a"), false);
    assertStringIncludes(outAcyclic, "steps.ig1d.outputs.d == '1'");
    assertEquals(
      outAcyclic.indexOf("- name: IG1D\n") <
          outAcyclic.indexOf("- name: IG1M\n") &&
        outAcyclic.indexOf("- name: IG1M\n") <
          outAcyclic.indexOf("- name: IG1A\n"),
      true,
    );
  }

  // 2. multi-hop dependsOn cycle into an in-graph step whose config.if
  //    un-absorbs in Phase 2: HA -> HB -> HM -> HN -> HD -> HA
  {
    const ha = step({ id: "ig2a", name: "IG2A", run: "a", outputs: ["a"] });
    const hd = step({ id: "ig2d", name: "IG2D", run: "d", outputs: ["d"] });
    const he = step({ id: "ig2e", name: "IG2E", run: "e", outputs: ["e"] });
    const hn = step({
      id: "ig2n",
      name: "IG2N",
      if: x.or(hd.outputs.d.equals("1")).and(x.or(he.outputs.e.equals("1"))),
      run: "n",
      outputs: ["n"],
    });
    const hm = step({ id: "ig2m", name: "IG2M", run: "m", outputs: ["m"] });
    const hb = step({
      id: "ig2b",
      name: "IG2B",
      if: hm.outputs.m.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const items = [
      step.if(y.and(hb.outputs.b.equals("1")))(ha),
      step.if(y.and(ha.outputs.a.equals("1")))(hd),
      step.if(x).dependsOn(hn)(hm),
      step.if(x.and(hn.outputs.n.equals("1")))(he),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. StepRef.if cycle B <-> D with narrow in-graph usage on D (and on both
  //    B and D) throws in every argument and step ordering, while wide in-graph
  //    or dependsOn counterparts resolve cleanly
  {
    const a = step({ id: "ig3a", name: "IG3A", run: "a", outputs: ["a"] });
    const b = step({
      id: "ig3b",
      name: "IG3B",
      if: x.or(a.outputs.a.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "ig3d", name: "IG3D", run: "d", outputs: ["d"] });
    const bRef = step.if(x.and(d.outputs.d.equals("1")))(b);
    const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);

    for (
      const cond of [
        x.and(bRef.outputs.b.equals("1")).and(dRef.outputs.d.equals("1")),
        x.and(dRef.outputs.d.equals("1")).and(bRef.outputs.b.equals("1")),
      ]
    ) {
      // narrow in-graph D only
      for (
        const list of [
          [step.if(x.and(z))(d), step.if(cond)(a)],
          [step.if(cond)(a), step.if(x.and(z))(d)],
        ]
      ) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // narrow in-graph B and D
      const bothNarrow = [
        step.if(x.and(z))(d),
        step.if(x.and(z))(b),
        step.if(cond)(a),
      ];
      for (const list of [bothNarrow, [...bothNarrow].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // acyclic control 1: wide in-graph step.if(x)(d) absorbs dRef's x && b.b
      const wideOut = stepsYaml([step.if(x)(d), step.if(cond)(a)]);
      assertStringIncludes(
        wideOut,
        `- name: IG3D\n        id: ig3d\n        if: matrix.x == '1'`,
      );
      assertEquals(
        wideOut.indexOf("- name: IG3D\n") < wideOut.indexOf("- name: IG3B\n") &&
          wideOut.indexOf("- name: IG3B\n") < wideOut.indexOf("- name: IG3A\n"),
        true,
      );
    }

    // acyclic control 2: narrow in-graph B with dDepRef = step.if(x).dependsOn(b)(d)
    const dDepRef = step.if(x).dependsOn(b)(d);
    for (
      const cond of [
        x.and(bRef.outputs.b.equals("1")).and(dDepRef.outputs.d.equals("1")),
        x.and(dDepRef.outputs.d.equals("1")).and(bRef.outputs.b.equals("1")),
      ]
    ) {
      const depOut = stepsYaml([step.if(x.and(z))(b), step.if(cond)(a)]);
      assertStringIncludes(
        depOut,
        `- name: IG3B\n        id: ig3b\n        if: matrix.x == '1'`,
      );
      assertEquals(
        depOut.indexOf("- name: IG3B\n") < depOut.indexOf("- name: IG3D\n") &&
          depOut.indexOf("- name: IG3D\n") < depOut.indexOf("- name: IG3A\n"),
        true,
      );
    }

    // unguarded StepRef.if cycle with narrow in-graph D still throws
    const bRefUng = step.if(d.outputs.d.equals("1"))(b);
    const dRefUng = step.if(b.outputs.b.equals("1"))(d);
    for (
      const cond of [
        bRefUng.outputs.b.equals("1").and(dRefUng.outputs.d.equals("1")),
        dRefUng.outputs.d.equals("1").and(bRefUng.outputs.b.equals("1")),
      ]
    ) {
      assertThrows(
        () => stepsYaml([step.if(z)(d), step.if(cond)(a)]),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. 3-step cycle with unabsorbable config.if back-edge (Z2A -> Z2B -> Z2C -> Z2A)
  //    throws consistently whether Z2B is un-entered or narrow in-graph [x]
  {
    const a = step({ id: "ig4a", name: "IG4A", run: "a", outputs: ["a"] });
    const c = step({
      id: "ig4c",
      name: "IG4C",
      if: a.outputs.a.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const b = step({
      id: "ig4b",
      name: "IG4B",
      if: x.or(c.outputs.c.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const iA = step.if(y.and(b.outputs.b.equals("1")))(a);
    const iB = step.if(x)(b);
    const iC = step.if(y)(c);
    for (
      const list of [
        [iC, iA, iB],
        [iC, iB, iA],
        [iA, iC, iB],
        [iA, iB, iC],
        [iB, iC, iA],
        [iB, iA, iC],
        [iC, iA],
        [iA, iC],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. acyclic Phase-2 widening through the sender absorbs preserved StepRef.if
  //    contexts cleanly (4-step dependsOn+config.if, 3-step bare+ref, cRef,
  //    sibling dependsOn forwarding, and dormant in-graph back-edge)
  {
    const w = expr("matrix.w").equals("1");
    const a = step({ id: "ig5a", name: "IG5A", run: "a", outputs: ["a"] });
    const b = step({
      id: "ig5b",
      name: "IG5B",
      if: a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "ig5d", name: "IG5D", run: "d", outputs: ["d"] });
    const e = step({
      id: "ig5e",
      name: "IG5E",
      if: d.outputs.d.equals("1"),
      run: "e",
      outputs: ["e"],
    });
    const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);

    // 4-step: A.dependsOn(E) -> E.if(d.d) widens D to x (in-graph and un-entered D)
    for (
      const list of [
        [
          step.if(x.and(z))(d),
          step.if(x.and(dRef.outputs.d.equals("1"))).dependsOn(e)(a),
        ],
        [
          step.if(x.and(dRef.outputs.d.equals("1"))).dependsOn(e)(a),
          step.if(x.and(z))(d),
        ],
        [step.if(x.and(dRef.outputs.d.equals("1"))).dependsOn(e)(a)],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5B\n"), false);
      assertStringIncludes(
        out,
        `- name: IG5D\n        id: ig5d\n        if: matrix.x == '1'`,
      );
      assertEquals(
        out.indexOf("- name: IG5D\n") < out.indexOf("- name: IG5E\n") &&
          out.indexOf("- name: IG5E\n") < out.indexOf("- name: IG5A\n"),
        true,
      );
    }

    // 4-step with in-graph B resolves to D -> E -> A -> B
    const outWithB = stepsYaml([
      step.if(x.and(z))(d),
      step.if(z)(b),
      step.if(x.and(dRef.outputs.d.equals("1"))).dependsOn(e)(a),
    ]);
    assertEquals(outWithB.includes("steps.ig5b.outputs.b"), false);
    assertEquals(
      outWithB.indexOf("- name: IG5D\n") < outWithB.indexOf("- name: IG5E\n") &&
        outWithB.indexOf("- name: IG5E\n") <
          outWithB.indexOf("- name: IG5A\n") &&
        outWithB.indexOf("- name: IG5A\n") < outWithB.indexOf("- name: IG5B\n"),
      true,
    );

    // 3-step: bare d.d alongside dRef.d on A widens D to x
    for (
      const list of [
        [
          step.if(x.and(z))(d),
          step.if(
            x.and(d.outputs.d.equals("1")).and(dRef.outputs.d.equals("1")),
          )(a),
        ],
        [
          step.if(
            x.and(d.outputs.d.equals("1")).and(dRef.outputs.d.equals("1")),
          )(a),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5B\n"), false);
      assertEquals(
        out.indexOf("- name: IG5D\n") < out.indexOf("- name: IG5A\n"),
        true,
      );
    }

    // cRef = step.if(x).dependsOn(d)(c) widens D to x
    const c = step({ id: "ig5c", name: "IG5C", run: "c", outputs: ["c"] });
    const cRef = step.if(x).dependsOn(d)(c);
    for (
      const list of [
        [
          step.if(x.and(z))(d),
          step.if(
            x.and(cRef.outputs.c.equals("1")).and(dRef.outputs.d.equals("1")),
          )(a),
        ],
        [
          step.if(
            x.and(cRef.outputs.c.equals("1")).and(dRef.outputs.d.equals("1")),
          )(a),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5B\n"), false);
      assertEquals(
        out.indexOf("- name: IG5D\n") < out.indexOf("- name: IG5C\n") &&
          out.indexOf("- name: IG5C\n") < out.indexOf("- name: IG5A\n"),
        true,
      );
    }

    // sibling dependsOn forwarding in Phase 2 absorbs guarded sibling edge
    const fs = step({ id: "ig5fs", name: "IG5FS", run: "s", outputs: ["s"] });
    const fc = step({
      id: "ig5fc",
      name: "IG5FC",
      if: fs.outputs.s.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const fb = step({
      id: "ig5fb",
      name: "IG5FB",
      if: fc.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const fd = step({ id: "ig5fd", name: "IG5FD", run: "d", outputs: ["d"] });
    const fe = step({ id: "ig5fe", name: "IG5FE", run: "e" });
    const outSibling = stepsYaml([
      step.if(z).dependsOn(
        step.if(fb.outputs.b.equals("1"))(fd),
        step.dependsOn(fd)(fe),
      )(fs),
      step.if(y)(fc),
    ]);
    assertEquals(outSibling.includes("- name: IG5FB\n"), false);
    assertEquals(
      outSibling.indexOf("- name: IG5FD\n") <
          outSibling.indexOf("- name: IG5FE\n") &&
        outSibling.indexOf("- name: IG5FE\n") <
          outSibling.indexOf("- name: IG5FS\n") &&
        outSibling.indexOf("- name: IG5FS\n") <
          outSibling.indexOf("- name: IG5FC\n"),
      true,
    );

    // dormant in-graph B ([w], if: w || a.a) stays un-widened when dRef is absorbed
    const bw = step({
      id: "ig5bw",
      name: "IG5BW",
      if: w.or(a.outputs.a.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRefW = step.if(x.and(bw.outputs.b.equals("1")))(d);
    const outDormantB = stepsYaml([
      step.if(w)(bw),
      step.if(x.and(z))(d),
      step.if(x.and(dRefW.outputs.d.equals("1"))).dependsOn(e)(a),
    ]);
    assertStringIncludes(
      outDormantB,
      `- name: IG5BW\n        id: ig5bw\n        if: matrix.w == '1'`,
    );
    assertEquals(outDormantB.includes("steps.ig5bw.outputs.b"), false);
    assertEquals(
      outDormantB.indexOf("- name: IG5D\n") <
          outDormantB.indexOf("- name: IG5E\n") &&
        outDormantB.indexOf("- name: IG5E\n") <
          outDormantB.indexOf("- name: IG5A\n"),
      true,
    );

    // 5-step diamond: upstream A fans out to guarded C -> D and unguarded
    // E -> D while B points back to ancestor A (in-graph D, un-entered D, and
    // in-graph D + B)
    const x8a = step({
      id: "ig5x8a",
      name: "IG5X8A",
      run: "a",
      outputs: ["a"],
    });
    const x8b = step({
      id: "ig5x8b",
      name: "IG5X8B",
      if: x8a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const x8d = step({
      id: "ig5x8d",
      name: "IG5X8D",
      run: "d",
      outputs: ["d"],
    });
    const x8dRef = step.if(x.and(x8b.outputs.b.equals("1")))(x8d);
    const x8c = step({
      id: "ig5x8c",
      name: "IG5X8C",
      if: x8dRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const x8e = step({
      id: "ig5x8e",
      name: "IG5X8E",
      if: x8d.outputs.d.equals("1"),
      run: "e",
      outputs: ["e"],
    });
    for (
      const list of [
        [step.if(x.and(z))(x8d), step.if(x).dependsOn(x8c, x8e)(x8a)],
        [step.if(x).dependsOn(x8c, x8e)(x8a)],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5X8B\n"), false);
      assertStringIncludes(
        out,
        `- name: IG5X8D\n        id: ig5x8d\n        if: matrix.x == '1'`,
      );
      assertEquals(
        out.indexOf("- name: IG5X8D\n") < out.indexOf("- name: IG5X8C\n") &&
          out.indexOf("- name: IG5X8D\n") < out.indexOf("- name: IG5X8E\n") &&
          out.indexOf("- name: IG5X8C\n") < out.indexOf("- name: IG5X8A\n") &&
          out.indexOf("- name: IG5X8E\n") < out.indexOf("- name: IG5X8A\n"),
        true,
      );
    }
    const outX8WithB = stepsYaml([
      step.if(x.and(z))(x8d),
      step.if(z)(x8b),
      step.if(x).dependsOn(x8c, x8e)(x8a),
    ]);
    assertEquals(outX8WithB.includes("steps.ig5x8b.outputs.b"), false);
    assertEquals(
      outX8WithB.indexOf("- name: IG5X8D\n") <
          outX8WithB.indexOf("- name: IG5X8A\n") &&
        outX8WithB.indexOf("- name: IG5X8A\n") <
          outX8WithB.indexOf("- name: IG5X8B\n"),
      true,
    );

    // single-root dependsOn diamond with an absorbable condition on root A
    // (external leaf W, in-scope W.if = e.e, and 4-step x && d.d) resolves cleanly
    const x8wLeaf = step({
      id: "ig5x8wl",
      name: "IG5X8WL",
      run: "w",
      outputs: ["w"],
    });
    const x8wInScope = step({
      id: "ig5x8wi",
      name: "IG5X8WI",
      if: x8e.outputs.e.equals("1"),
      run: "w",
      outputs: ["w"],
    });
    for (
      const list of [
        [
          step.if(x.and(x8wLeaf.outputs.w.equals("1"))).dependsOn(x8c, x8e)(
            x8a,
          ),
        ],
        [
          step.if(x.and(x8wInScope.outputs.w.equals("1"))).dependsOn(x8c, x8e)(
            x8a,
          ),
        ],
        [step.if(x.and(x8d.outputs.d.equals("1"))).dependsOn(x8c)(x8a)],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5X8B\n"), false);
      assertEquals(
        out.indexOf("- name: IG5X8D\n") < out.indexOf("- name: IG5X8C\n") &&
          out.indexOf("- name: IG5X8C\n") < out.indexOf("- name: IG5X8A\n"),
        true,
      );
    }
    const outX8SingleRootB = stepsYaml([
      step.if(z)(x8b),
      step.if(x.and(x8d.outputs.d.equals("1"))).dependsOn(x8c)(x8a),
    ]);
    assertEquals(outX8SingleRootB.includes("steps.ig5x8b.outputs.b"), false);
    assertEquals(
      outX8SingleRootB.indexOf("- name: IG5X8D\n") <
          outX8SingleRootB.indexOf("- name: IG5X8C\n") &&
        outX8SingleRootB.indexOf("- name: IG5X8C\n") <
          outX8SingleRootB.indexOf("- name: IG5X8A\n") &&
        outX8SingleRootB.indexOf("- name: IG5X8A\n") <
          outX8SingleRootB.indexOf("- name: IG5X8B\n"),
      true,
    );
    // independent listing of x8c (directly or via a 1-hop wrapper x8m) injects
    // x8b without x8a, turning x8d -> x8b -> x8a -> ... -> x8d into a real
    // cycle unless x8d's own direct listing already absorbs that branch
    const x8m = step({
      id: "ig5x8m",
      name: "IG5X8M",
      run: "m",
      outputs: ["m"],
    });
    const x8r = step({
      id: "ig5x8r",
      name: "IG5X8R",
      run: "r",
      outputs: ["r"],
    });
    const x8aRef = step.if(x).dependsOn(x8c, x8e)(x8a);
    for (
      const list of [
        [
          step.if(x)(x8c),
          step.if(x.and(x8d.outputs.d.equals("1"))).dependsOn(x8c)(x8a),
        ],
        [
          step.if(x.and(z))(x8c),
          step.if(x).dependsOn(x8c, x8e)(x8a),
        ],
        [
          step.if(x.and(z)).dependsOn(x8c)(x8m),
          step.if(x).dependsOn(x8m, x8e)(x8a),
        ],
        [
          step.if(x.and(z)).dependsOn(x8c)(x8m),
          step.if(x).dependsOn(x8c, x8m, x8e)(x8a),
        ],
        [
          step.if(x.and(z))(x8c),
          step.if(x).dependsOn(x8c, step.dependsOn(x8c, x8e)(x8a))(x8r),
        ],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
    // wrapping X8 under a processed common diamond root R (via dependsOn,
    // condition sources, or 2-hop R -> M -> C) resolves cleanly
    for (
      const list of [
        [
          step.if(y)(x8d),
          step.if(y)(x8c),
          step.if(x).dependsOn(x8c, x8e)(x8a),
        ],
        [
          step.if(x).dependsOn(x8c, step.dependsOn(x8c, x8e)(x8a))(x8r),
        ],
        [
          step.if(
            x.and(x8c.outputs.c.equals("1")).and(x8aRef.outputs.a.equals("1")),
          )(x8r),
        ],
        [
          step.if(x).dependsOn(
            step.dependsOn(x8c)(x8m),
            step.dependsOn(x8c, x8e)(x8a),
          )(x8r),
        ],
        [
          step.if(y)(x8d),
          step.if(x).dependsOn(step.if(y)(x8c))(x8m),
          step.if(x).dependsOn(step.dependsOn(x8c)(x8m), x8e)(x8a),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5X8B\n"), false);
      assertEquals(
        out.indexOf("- name: IG5X8D\n") < out.indexOf("- name: IG5X8C\n") &&
          out.indexOf("- name: IG5X8C\n") < out.indexOf("- name: IG5X8A\n"),
        true,
      );
    }
    // processed M1 whose `dependsOn(c)` comes only from P1's StepRef does not
    // attribute `m1 -> c` to M1's unrelated root (and preserves per-root conds)
    const x8mRef = step.if(x).dependsOn(x8c)(x8m);
    for (
      const list of [
        [
          step.if(x)(x8m),
          step.if(
            x.and(x8mRef.outputs.m.equals("1")).and(
              x8aRef.outputs.a.equals("1"),
            ),
          )(x8r),
        ],
        [
          step.if(y)(x8d),
          step.if(x).dependsOn(step.if(y)(x8c))(x8m),
          step.if(
            x.and(x8mRef.outputs.m.equals("1")).and(
              x8aRef.outputs.a.equals("1"),
            ),
          )(x8r),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5X8B\n"), false);
      assertEquals(
        out.indexOf("- name: IG5X8D\n") < out.indexOf("- name: IG5X8C\n") &&
          out.indexOf("- name: IG5X8C\n") < out.indexOf("- name: IG5X8A\n") &&
          out.indexOf("- name: IG5X8A\n") < out.indexOf("- name: IG5X8R\n"),
        true,
      );
    }
    // multi-root processed M preserves per-root attribution on StepRef.dependencies
    {
      const m1p2 = step({
        id: "ig5m1p2",
        name: "IG5M1P2",
        run: "p2",
        outputs: ["p2"],
      });
      const m1w = step({
        id: "ig5m1w",
        name: "IG5M1W",
        run: "w",
        outputs: ["w"],
      });
      const m1wRef = step.if(x).dependsOn(x8c)(m1w);
      const m1m = step({
        id: "ig5m1m",
        name: "IG5M1M",
        if: m1wRef.outputs.w.equals("1"),
        run: "m",
        outputs: ["m"],
      });
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(m1m.outputs.m.equals("1")))(m1p2),
            step.if(
              x.and(m1m.outputs.m.equals("1")).and(
                x8aRef.outputs.a.equals("1"),
              ),
            )(x8r),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }
    // in-scope common diamond root R (b references both a and r, keeping R in
    // scope) propagates its root to boundary node A across dependsOn & StepRef
    {
      const rIn = step({
        id: "ig5r2r",
        name: "IG5R2R",
        run: "r",
        outputs: ["r"],
      });
      const aIn = step({
        id: "ig5r2a",
        name: "IG5R2A",
        run: "a",
        outputs: ["a"],
      });
      const bIn = step({
        id: "ig5r2b",
        name: "IG5R2B",
        if: aIn.outputs.a.equals("1").and(rIn.outputs.r.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dIn = step({
        id: "ig5r2d",
        name: "IG5R2D",
        run: "d",
        outputs: ["d"],
      });
      const dInRef = step.if(x.and(bIn.outputs.b.equals("1")))(dIn);
      const cIn = step({
        id: "ig5r2c",
        name: "IG5R2C",
        if: dInRef.outputs.d.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const eIn = step({
        id: "ig5r2e",
        name: "IG5R2E",
        if: dIn.outputs.d.equals("1"),
        run: "e",
        outputs: ["e"],
      });
      const aInRef = step.if(x).dependsOn(cIn, eIn)(aIn);
      for (
        const list of [
          [
            step.if(x).dependsOn(cIn, step.dependsOn(cIn, eIn)(aIn))(rIn),
          ],
          [
            step.if(
              x.and(cIn.outputs.c.equals("1")).and(
                aInRef.outputs.a.equals("1"),
              ),
            )(rIn),
          ],
        ]
      ) {
        const out = stepsYaml(list);
        assertEquals(out.includes("- name: IG5R2B\n"), false);
        assertEquals(
          out.indexOf("- name: IG5R2D\n") < out.indexOf("- name: IG5R2C\n") &&
            out.indexOf("- name: IG5R2C\n") < out.indexOf("- name: IG5R2A\n") &&
            out.indexOf("- name: IG5R2A\n") < out.indexOf("- name: IG5R2R\n"),
          true,
        );
      }
    }
    // symmetric multi-boundary cycle (a1 & a2 mutually masking each other)
    // still detects the cycle caused by independent c (or 3rd boundary a3)
    {
      const sa1 = step({
        id: "ig5sa1",
        name: "IG5SA1",
        run: "a1",
        outputs: ["a1"],
      });
      const sa2 = step({
        id: "ig5sa2",
        name: "IG5SA2",
        run: "a2",
        outputs: ["a2"],
      });
      const sa3 = step({
        id: "ig5sa3",
        name: "IG5SA3",
        run: "a3",
        outputs: ["a3"],
      });
      const sb = step({
        id: "ig5sb",
        name: "IG5SB",
        if: sa1.outputs.a1.equals("1").and(sa2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const sd = step({
        id: "ig5sd",
        name: "IG5SD",
        run: "d",
        outputs: ["d"],
      });
      const sdRef = step.if(x.and(sb.outputs.b.equals("1")))(sd);
      const sc = step({
        id: "ig5sc",
        name: "IG5SC",
        if: sdRef.outputs.d.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const se1 = step({
        id: "ig5se1",
        name: "IG5SE1",
        if: sd.outputs.d.equals("1"),
        run: "e1",
        outputs: ["e1"],
      });
      const se2 = step({
        id: "ig5se2",
        name: "IG5SE2",
        if: sd.outputs.d.equals("1"),
        run: "e2",
        outputs: ["e2"],
      });
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(z))(sc),
            step.if(x).dependsOn(sc, se1)(sa1),
            step.if(x).dependsOn(sc, se2)(sa2),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
      const sb3 = step({
        id: "ig5sb3",
        name: "IG5SB3",
        if: sa1.outputs.a1.equals("1").and(sa2.outputs.a2.equals("1")).and(
          sa3.outputs.a3.equals("1"),
        ),
        run: "b",
        outputs: ["b"],
      });
      const sdRef3 = step.if(x.and(sb3.outputs.b.equals("1")))(sd);
      const sc3 = step({
        id: "ig5sc3",
        name: "IG5SC3",
        if: sdRef3.outputs.d.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(z)).dependsOn(sc3)(sa3),
            step.if(x).dependsOn(sc3, se1)(sa1),
            step.if(x).dependsOn(sc3, se2)(sa2),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // 2-hop sibling dependsOn forwarding through ancestor FS
    const x7fs = step({
      id: "ig5x7fs",
      name: "IG5X7FS",
      run: "s",
      outputs: ["s"],
    });
    const x7fc = step({
      id: "ig5x7fc",
      name: "IG5X7FC",
      if: x7fs.outputs.s.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const x7fb = step({
      id: "ig5x7fb",
      name: "IG5X7FB",
      if: x7fc.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const x7fd = step({
      id: "ig5x7fd",
      name: "IG5X7FD",
      run: "d",
      outputs: ["d"],
    });
    const x7fe1 = step({ id: "ig5x7fe1", name: "IG5X7FE1", run: "e1" });
    const x7fe2 = step({ id: "ig5x7fe2", name: "IG5X7FE2", run: "e2" });
    const outX7 = stepsYaml([
      step.if(z).dependsOn(
        step.dependsOn(step.if(x7fb.outputs.b.equals("1"))(x7fd))(x7fe1),
        step.dependsOn(x7fd)(x7fe2),
      )(x7fs),
      step.if(y)(x7fc),
    ]);
    assertEquals(outX7.includes("- name: IG5X7FB\n"), false);
    assertEquals(
      outX7.indexOf("- name: IG5X7FD\n") <
          outX7.indexOf("- name: IG5X7FE1\n") &&
        outX7.indexOf("- name: IG5X7FD\n") <
          outX7.indexOf("- name: IG5X7FE2\n") &&
        outX7.indexOf("- name: IG5X7FE1\n") <
          outX7.indexOf("- name: IG5X7FS\n") &&
        outX7.indexOf("- name: IG5X7FE2\n") <
          outX7.indexOf("- name: IG5X7FS\n") &&
        outX7.indexOf("- name: IG5X7FS\n") < outX7.indexOf("- name: IG5X7FC\n"),
      true,
    );

    // cascading stale Round-0 dead edge (P -> U) inside noCycleSim does not
    // permanently exclude its live victim (U -> D)
    const x9a = step({
      id: "ig5x9a",
      name: "IG5X9A",
      run: "a",
      outputs: ["a"],
    });
    const x9b = step({
      id: "ig5x9b",
      name: "IG5X9B",
      if: x9a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const x9d = step({
      id: "ig5x9d",
      name: "IG5X9D",
      run: "d",
      outputs: ["d"],
    });
    const x9u = step({
      id: "ig5x9u",
      name: "IG5X9U",
      run: "u",
      outputs: ["u"],
    });
    const x9p = step({
      id: "ig5x9p",
      name: "IG5X9P",
      run: "p",
      outputs: ["p"],
    });
    const x9q = step({
      id: "ig5x9q",
      name: "IG5X9Q",
      if: x9p.outputs.p.equals("1"),
      run: "q",
      outputs: ["q"],
    });
    const x9dRef = step.if(x.and(x9b.outputs.b.equals("1")))(x9d);
    const outX9 = stepsYaml([
      step.if(x.and(z))(x9d),
      step.if(x.and(x9dRef.outputs.d.equals("1"))).dependsOn(x9q)(x9a),
      step.if(x.and(x9u.outputs.u.equals("1")))(x9p),
      step.if(x.and(x9d.outputs.d.equals("1")))(x9u),
    ]);
    assertEquals(outX9.includes("- name: IG5X9B\n"), false);
    assertEquals(outX9.includes("steps.ig5x9u.outputs.u"), false);
    assertEquals(
      outX9.indexOf("- name: IG5X9D\n") < outX9.indexOf("- name: IG5X9U\n") &&
        outX9.indexOf("- name: IG5X9P\n") < outX9.indexOf("- name: IG5X9Q\n") &&
        outX9.indexOf("- name: IG5X9Q\n") < outX9.indexOf("- name: IG5X9A\n"),
      true,
    );

    // common ancestor KC with un-entered KA (true diamond KC -> {KA -> KD, KD})
    // absorbs KB cleanly
    const kd = step({ id: "ig5kd", name: "IG5KD", run: "d", outputs: ["d"] });
    const kc = step({ id: "ig5kc", name: "IG5KC", run: "c", outputs: ["c"] });
    const kb = step({
      id: "ig5kb",
      name: "IG5KB",
      if: kc.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const kdRef = step.if(x.and(kb.outputs.b.equals("1")))(kd);
    const ka = step({
      id: "ig5ka",
      name: "IG5KA",
      if: kdRef.outputs.d.equals("1"),
      run: "a",
      outputs: ["a"],
    });
    const outCommonAnc = stepsYaml([
      step.if(
        x.and(ka.outputs.a.equals("1")).and(kd.outputs.d.equals("1")),
      )(kc),
    ]);
    assertEquals(outCommonAnc.includes("- name: IG5KB\n"), false);
    assertEquals(
      outCommonAnc.indexOf("- name: IG5KD\n") <
          outCommonAnc.indexOf("- name: IG5KA\n") &&
        outCommonAnc.indexOf("- name: IG5KA\n") <
          outCommonAnc.indexOf("- name: IG5KC\n"),
      true,
    );

    // common ancestor KC with in-graph KB (both in-graph KD and un-entered KD,
    // plus unguarded kdRef and kc.config.if = ka.a && kd.d) resolves cleanly
    for (
      const list of [
        [
          step.if(x.and(z))(kd),
          step.if(z)(kb),
          step.if(
            x.and(ka.outputs.a.equals("1")).and(kd.outputs.d.equals("1")),
          )(kc),
        ],
        [
          step.if(z)(kb),
          step.if(
            x.and(ka.outputs.a.equals("1")).and(kd.outputs.d.equals("1")),
          )(kc),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.ig5kb.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: IG5KD\n") < out.indexOf("- name: IG5KA\n") &&
          out.indexOf("- name: IG5KA\n") < out.indexOf("- name: IG5KC\n") &&
          out.indexOf("- name: IG5KC\n") < out.indexOf("- name: IG5KB\n"),
        true,
      );
    }
    const kdRefUng = step.if(kb.outputs.b.equals("1"))(kd);
    const kaUng = step({
      id: "ig5kau",
      name: "IG5KAU",
      if: kdRefUng.outputs.d.equals("1"),
      run: "a",
      outputs: ["a"],
    });
    const outCommonAncUng = stepsYaml([
      step.if(z)(kb),
      step.if(
        x.and(kaUng.outputs.a.equals("1")).and(kd.outputs.d.equals("1")),
      )(kc),
    ]);
    assertEquals(outCommonAncUng.includes("steps.ig5kb.outputs.b"), false);
    assertEquals(
      outCommonAncUng.indexOf("- name: IG5KD\n") <
          outCommonAncUng.indexOf("- name: IG5KAU\n") &&
        outCommonAncUng.indexOf("- name: IG5KAU\n") <
          outCommonAncUng.indexOf("- name: IG5KC\n") &&
        outCommonAncUng.indexOf("- name: IG5KC\n") <
          outCommonAncUng.indexOf("- name: IG5KB\n"),
      true,
    );
    const kbCfg = step({
      id: "ig5kbc",
      name: "IG5KBC",
      run: "b",
      outputs: ["b"],
    });
    const kdRefCfg = step.if(x.and(kbCfg.outputs.b.equals("1")))(kd);
    const kaCfg = step({
      id: "ig5kac",
      name: "IG5KAC",
      if: kdRefCfg.outputs.d.equals("1"),
      run: "a",
      outputs: ["a"],
    });
    const kcCfg = step({
      id: "ig5kcc",
      name: "IG5KCC",
      if: kaCfg.outputs.a.equals("1").and(kd.outputs.d.equals("1")),
      run: "c",
      outputs: ["c"],
    });
    const outCommonAncCfg = stepsYaml([
      step.if(x.and(z))(kd),
      step.if(z.and(kcCfg.outputs.c.equals("1")))(kbCfg),
      step.if(x)(kcCfg),
    ]);
    assertEquals(outCommonAncCfg.includes("steps.ig5kbc.outputs.b"), false);
    assertEquals(
      outCommonAncCfg.indexOf("- name: IG5KD\n") <
          outCommonAncCfg.indexOf("- name: IG5KAC\n") &&
        outCommonAncCfg.indexOf("- name: IG5KAC\n") <
          outCommonAncCfg.indexOf("- name: IG5KCC\n") &&
        outCommonAncCfg.indexOf("- name: IG5KCC\n") <
          outCommonAncCfg.indexOf("- name: IG5KBC\n"),
      true,
    );

    // diamond with failure() introduced by sender.config.if, StepRef.if, or
    // 2-hop dependsOn edge resolves cleanly (unconditional, conditional, and
    // with in-graph B)
    const failure = conditions.status.failure();
    const s1a = step({
      id: "ig5s1a",
      name: "IG5S1A",
      run: "a",
      outputs: ["a"],
    });
    const s1b = step({
      id: "ig5s1b",
      name: "IG5S1B",
      if: s1a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const s1d = step({
      id: "ig5s1d",
      name: "IG5S1D",
      run: "d",
      outputs: ["d"],
    });
    const s1dRef = step.if(s1b.outputs.b.equals("1"))(s1d);
    const s1c = step({
      id: "ig5s1c",
      name: "IG5S1C",
      if: failure.and(s1dRef.outputs.d.equals("1")),
      run: "c",
      outputs: ["c"],
    });
    const s1e = step({
      id: "ig5s1e",
      name: "IG5S1E",
      if: failure.and(s1d.outputs.d.equals("1")),
      run: "e",
      outputs: ["e"],
    });
    for (
      const list of [
        [step.if(z)(s1d), step.dependsOn(s1c, s1e)(s1a)],
        [step.if(z)(s1d), step.if(x).dependsOn(s1c, s1e)(s1a)],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5S1B\n"), false);
      assertEquals(out.includes("steps.ig5s1b.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: IG5S1D\n") < out.indexOf("- name: IG5S1C\n") &&
          out.indexOf("- name: IG5S1D\n") < out.indexOf("- name: IG5S1E\n") &&
          out.indexOf("- name: IG5S1C\n") < out.indexOf("- name: IG5S1A\n") &&
          out.indexOf("- name: IG5S1E\n") < out.indexOf("- name: IG5S1A\n"),
        true,
      );
    }
    const outS1WithB = stepsYaml([
      step.if(z)(s1d),
      step.if(y)(s1b),
      step.if(x).dependsOn(s1c, s1e)(s1a),
    ]);
    assertEquals(outS1WithB.includes("steps.ig5s1b.outputs.b"), false);
    assertEquals(
      outS1WithB.indexOf("- name: IG5S1D\n") <
          outS1WithB.indexOf("- name: IG5S1A\n") &&
        outS1WithB.indexOf("- name: IG5S1A\n") <
          outS1WithB.indexOf("- name: IG5S1B\n"),
      true,
    );

    // failure() on StepRef.if in a diamond
    const s1dRefF = step.if(x.and(failure).and(s1b.outputs.b.equals("1")))(s1d);
    const s1cf = step({
      id: "ig5s1cf",
      name: "IG5S1CF",
      if: s1dRefF.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const outS1RefF = stepsYaml([
      step.if(x.and(z))(s1d),
      step.if(x).dependsOn(s1cf, s1e)(s1a),
    ]);
    assertEquals(outS1RefF.includes("- name: IG5S1B\n"), false);
    assertEquals(
      outS1RefF.indexOf("- name: IG5S1D\n") <
          outS1RefF.indexOf("- name: IG5S1CF\n") &&
        outS1RefF.indexOf("- name: IG5S1CF\n") <
          outS1RefF.indexOf("- name: IG5S1A\n"),
      true,
    );

    // 2-hop failure() diamond (both sender.config.if and depEdgeCond)
    const s1p = step({
      id: "ig5s1p",
      name: "IG5S1P",
      run: "p",
      outputs: ["p"],
    });
    const s1bp = step({
      id: "ig5s1bp",
      name: "IG5S1BP",
      if: s1p.outputs.p.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const s1dp = step({
      id: "ig5s1dp",
      name: "IG5S1DP",
      run: "d",
      outputs: ["d"],
    });
    const s1dpRef = step.if(s1bp.outputs.b.equals("1"))(s1dp);
    const s1cp = step({
      id: "ig5s1cp",
      name: "IG5S1CP",
      if: failure.and(s1dpRef.outputs.d.equals("1")),
      run: "c",
      outputs: ["c"],
    });
    const s1cp2 = step({
      id: "ig5s1cp2",
      name: "IG5S1CP2",
      if: s1dpRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const s1ep = step({
      id: "ig5s1ep",
      name: "IG5S1EP",
      if: failure.and(s1dp.outputs.d.equals("1")),
      run: "e",
      outputs: ["e"],
    });
    const s1ap = step({
      id: "ig5s1ap",
      name: "IG5S1AP",
      run: "a",
      outputs: ["a"],
    });
    for (
      const list of [
        [
          step.if(z)(s1dp),
          step.dependsOn(step.dependsOn(s1cp)(s1ap), s1ep)(s1p),
        ],
        [
          step.if(z)(s1dp),
          step.if(x).dependsOn(step.dependsOn(s1cp)(s1ap), s1ep)(s1p),
        ],
        [
          step.if(z)(s1dp),
          step.dependsOn(
            step.dependsOn(step.if(failure)(s1cp2))(s1ap),
            s1ep,
          )(s1p),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: IG5S1BP\n"), false);
      assertEquals(
        out.indexOf("- name: IG5S1DP\n") < out.indexOf("- name: IG5S1AP\n") &&
          out.indexOf("- name: IG5S1AP\n") < out.indexOf("- name: IG5S1P\n"),
        true,
      );
    }

    // unguarded dRef = step.if(b.b)(d) with in-graph B -> A -> E -> D
    const dRefUng = step.if(b.outputs.b.equals("1"))(d);
    const outWithBUng = stepsYaml([
      step.if(z)(b),
      step.if(x.and(dRefUng.outputs.d.equals("1"))).dependsOn(e)(a),
    ]);
    assertEquals(outWithBUng.includes("steps.ig5b.outputs.b"), false);
    assertEquals(
      outWithBUng.indexOf("- name: IG5D\n") <
          outWithBUng.indexOf("- name: IG5E\n") &&
        outWithBUng.indexOf("- name: IG5E\n") <
          outWithBUng.indexOf("- name: IG5A\n") &&
        outWithBUng.indexOf("- name: IG5A\n") <
          outWithBUng.indexOf("- name: IG5B\n"),
      true,
    );
  }

  // 6. multi-hop and simultaneous StepRef.if cycles are not falsely absorbed
  //    by in-cycle widening
  {
    // 3-step StepRef.if cycle B -> C -> D -> B
    const a = step({ id: "ig6a", name: "IG6A", run: "a", outputs: ["a"] });
    const b = step({
      id: "ig6b",
      name: "IG6B",
      if: x.or(a.outputs.a.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const c = step({ id: "ig6c", name: "IG6C", run: "c", outputs: ["c"] });
    const d = step({ id: "ig6d", name: "IG6D", run: "d", outputs: ["d"] });
    const bRef = step.if(x.and(c.outputs.c.equals("1")))(b);
    const cRef = step.if(x.and(d.outputs.d.equals("1")))(c);
    const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);
    const cond = x.and(bRef.outputs.b.equals("1"))
      .and(cRef.outputs.c.equals("1"))
      .and(dRef.outputs.d.equals("1"));
    for (
      const list of [
        [step.if(cond)(a)],
        [step.if(x.and(z))(d), step.if(cond)(a)],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // simultaneous double StepRef.if cycle D <-> B and D <-> C (both single
    // multi-source dRef and separate dRefB/dRefC, un-entered and in-graph D)
    const da = step({ id: "ig6da", name: "IG6DA", run: "a", outputs: ["a"] });
    const db = step({
      id: "ig6db",
      name: "IG6DB",
      if: x.or(da.outputs.a.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dc = step({
      id: "ig6dc",
      name: "IG6DC",
      if: x.or(da.outputs.a.equals("1")),
      run: "c",
      outputs: ["c"],
    });
    const dd = step({ id: "ig6dd", name: "IG6DD", run: "d", outputs: ["d"] });
    const dbRef = step.if(x.and(dd.outputs.d.equals("1")))(db);
    const dcRef = step.if(x.and(dd.outputs.d.equals("1")))(dc);
    const ddRef = step.if(
      x.and(db.outputs.b.equals("1")).and(dc.outputs.c.equals("1")),
    )(dd);
    const ddRefB = step.if(x.and(db.outputs.b.equals("1")))(dd);
    const ddRefC = step.if(x.and(dc.outputs.c.equals("1")))(dd);
    const condSingle = x.and(dbRef.outputs.b.equals("1"))
      .and(dcRef.outputs.c.equals("1"))
      .and(ddRef.outputs.d.equals("1"));
    const condSeparate = x.and(dbRef.outputs.b.equals("1"))
      .and(dcRef.outputs.c.equals("1"))
      .and(ddRefB.outputs.d.equals("1"))
      .and(ddRefC.outputs.d.equals("1"));
    for (
      const list of [
        [step.if(condSingle)(da)],
        [step.if(x.and(z))(dd), step.if(condSingle)(da)],
        [step.if(condSeparate)(da)],
        [step.if(x.and(z))(dd), step.if(condSeparate)(da)],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // common ancestor KC does not absorb independently listed KA's kdRef cycle
    // (either under matching x or under distinct y)
    const kd3 = step({
      id: "ig6kd3",
      name: "IG6KD3",
      run: "d",
      outputs: ["d"],
    });
    const kc3 = step({
      id: "ig6kc3",
      name: "IG6KC3",
      run: "c",
      outputs: ["c"],
    });
    const kb3 = step({
      id: "ig6kb3",
      name: "IG6KB3",
      if: kc3.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const kdRef3 = step.if(kb3.outputs.b.equals("1"))(kd3);
    const ka3 = step({
      id: "ig6ka3",
      name: "IG6KA3",
      if: kdRef3.outputs.d.equals("1"),
      run: "a",
      outputs: ["a"],
    });
    for (const kaCond of [x, y]) {
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(ka3.outputs.a.equals("1")).and(kd3.outputs.d.equals("1")),
            )(kc3),
            step.if(kaCond)(ka3),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // 3-step StepRef.if cycle B -> C -> D -> B split across A and S is not
    // broken by an unrelated narrow dependsOn edge C -> S (or by C -> S whose
    // x context only comes through C's own D-dependent branch)
    {
      const wa = step({ id: "ig6wa", name: "IG6WA", run: "a", outputs: ["a"] });
      const ws = step({ id: "ig6ws", name: "IG6WS", run: "s", outputs: ["s"] });
      const wb = step({
        id: "ig6wb",
        name: "IG6WB",
        if: x.or(wa.outputs.a.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const wc = step({ id: "ig6wc", name: "IG6WC", run: "c", outputs: ["c"] });
      const wd = step({ id: "ig6wd", name: "IG6WD", run: "d", outputs: ["d"] });
      const wbRef = step.if(x.and(y).and(wc.outputs.c.equals("1")))(wb);
      const wcRef = step.if(x.and(wd.outputs.d.equals("1")))(wc);
      const wdRef = step.if(x.and(wb.outputs.b.equals("1")))(wd);
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(wbRef.outputs.b.equals("1")).and(
                wcRef.outputs.c.equals("1"),
              ),
            )(wa),
            step.if(x.and(wdRef.outputs.d.equals("1")))(ws),
            step.if(x.and(z)).dependsOn(step.if(z)(ws))(wc),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // unabsorbable S.if = wdRef.d with independent step.if(x)(ws2) and
      // C.dependsOn(ws2) under x && z still throws
      const ws2 = step({
        id: "ig6ws2",
        name: "IG6WS2",
        if: wdRef.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const wm = step({ id: "ig6wm", name: "IG6WM", run: "m", outputs: ["m"] });
      const wmCond = step({
        id: "ig6wmc",
        name: "IG6WMC",
        if: ws2.outputs.s.equals("1"),
        run: "m",
        outputs: ["m"],
      });
      for (
        const list of [
          [
            step.if(
              x.and(wbRef.outputs.b.equals("1")).and(
                wcRef.outputs.c.equals("1"),
              ),
            )(wa),
            step.if(x)(ws2),
            step.if(x.and(z)).dependsOn(ws2)(wc),
          ],
          [
            step.if(
              x.and(wbRef.outputs.b.equals("1")).and(
                wcRef.outputs.c.equals("1"),
              ),
            )(wa),
            step.if(x.and(z))(ws2),
            step.if(x.and(z)).dependsOn(ws2)(wc),
          ],
          [
            step.if(
              x.and(wbRef.outputs.b.equals("1")).and(
                wcRef.outputs.c.equals("1"),
              ),
            )(wa),
            step.if(x.and(z)).dependsOn(ws2)(wm),
            step.if(x.and(z)).dependsOn(wm)(wc),
          ],
          [
            step.if(
              x.and(wbRef.outputs.b.equals("1")).and(
                wcRef.outputs.c.equals("1"),
              ),
            )(wa),
            step.if(x.and(z))(wmCond),
            step.if(x.and(z)).dependsOn(wmCond)(wc),
          ],
        ]
      ) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // processed upstream steps contributing isTrue() and failure() combine
      // into always() on directContexts without isTrue() wiping failure()
      const f1p1 = step({
        id: "ig6f1p1",
        name: "IG6F1P1",
        run: "p1",
        outputs: ["p1"],
      });
      const f1p2 = step({
        id: "ig6f1p2",
        name: "IG6F1P2",
        run: "p2",
        outputs: ["p2"],
      });
      const f1d = step({
        id: "ig6f1d",
        name: "IG6F1D",
        run: "d",
        outputs: ["d"],
      });
      const f1c = step({
        id: "ig6f1c",
        name: "IG6F1C",
        run: "c",
        outputs: ["c"],
      });
      const f1b = step({
        id: "ig6f1b",
        name: "IG6F1B",
        if: f1c.outputs.c.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const f1dRef = step.if(x.and(f1b.outputs.b.equals("1")))(f1d);
      const f1s = step({
        id: "ig6f1s",
        name: "IG6F1S",
        if: f1dRef.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const failure = conditions.status.failure();
      const always = conditions.status.always();
      for (
        const list of [
          [
            step.if(f1s.outputs.s.equals("1"))(f1p1),
            step.if(failure.and(f1s.outputs.s.equals("1")))(f1p2),
            step.if(x)(f1d),
            step.if(always.and(f1d.outputs.d.equals("1"))).dependsOn(f1s)(f1c),
          ],
          [
            step.if(failure.and(f1s.outputs.s.equals("1")))(f1p2),
            step.if(f1s.outputs.s.equals("1"))(f1p1),
            step.if(x)(f1d),
            step.if(always.and(f1d.outputs.d.equals("1"))).dependsOn(f1s)(f1c),
          ],
        ]
      ) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // same with C.config.if = d.d instead of cRef
      const wcCfg = step({
        id: "ig6wcc",
        name: "IG6WCC",
        if: wd.outputs.d.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const wbRefCfg = step.if(x.and(y).and(wcCfg.outputs.c.equals("1")))(wb);
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(wbRefCfg.outputs.b.equals("1")).and(
                wcCfg.outputs.c.equals("1"),
              ),
            )(wa),
            step.if(x.and(wdRef.outputs.d.equals("1")))(ws),
            step.if(x.and(z)).dependsOn(step.if(z)(ws))(wcCfg),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // canReachInSim preserves StepRef.if step-output contexts on startFired
    // against Phase-2 widening in initialNoFromSim (S -> D -> B -> C -> S)
    {
      const ra = step({ id: "ig6ra", name: "IG6RA", run: "a", outputs: ["a"] });
      const rs = step({ id: "ig6rs", name: "IG6RS", run: "s", outputs: ["s"] });
      const rb = step({
        id: "ig6rb",
        name: "IG6RB",
        if: x.or(ra.outputs.a.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const rc = step({
        id: "ig6rc",
        name: "IG6RC",
        if: rs.outputs.s.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const rd = step({ id: "ig6rd", name: "IG6RD", run: "d", outputs: ["d"] });
      const rbRef = step.if(x.and(rc.outputs.c.equals("1")))(rb);
      const rcRef = step.if(x.and(rd.outputs.d.equals("1")))(rc);
      const rdRef = step.if(x.and(rb.outputs.b.equals("1")))(rd);
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(rbRef.outputs.b.equals("1")).and(
                rcRef.outputs.c.equals("1"),
              ),
            )(ra),
            step.if(x.and(rdRef.outputs.d.equals("1")))(rs),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // same with condition-source edge C -> S in listing context
      const rc2 = step({
        id: "ig6rc2",
        name: "IG6RC2",
        run: "c",
        outputs: ["c"],
      });
      const rbRef2 = step.if(x.and(rc2.outputs.c.equals("1")))(rb);
      const rcRef2 = step.if(x.and(rd.outputs.d.equals("1")))(rc2);
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(rbRef2.outputs.b.equals("1")).and(
                rcRef2.outputs.c.equals("1"),
              ),
            )(ra),
            step.if(x.and(rdRef.outputs.d.equals("1")))(rs),
            step.if(x.and(z).and(rs.outputs.s.equals("1")))(rc2),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // paradoxical cycles where B -> C absorbs C -> D (or B widens C to cover an
    // independent P -> S -> D path) throw Cycle detected, while the uniquely
    // acyclic diamond where B -> C does not absorb C -> D resolves cleanly
    {
      const wa = step({
        id: "ig6w7a",
        name: "IG6W7A",
        run: "a",
        outputs: ["a"],
      });
      const wb = step({
        id: "ig6w7b",
        name: "IG6W7B",
        if: x.or(wa.outputs.a.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const wd = step({
        id: "ig6w7d",
        name: "IG6W7D",
        run: "d",
        outputs: ["d"],
      });
      const wdRef = step.if(x.and(wb.outputs.b.equals("1")))(wd);
      const ws = step({
        id: "ig6w7s",
        name: "IG6W7S",
        if: wdRef.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const wc = step({
        id: "ig6w7c",
        name: "IG6W7C",
        if: ws.outputs.s.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const wbRefNoY = step.if(x.and(wc.outputs.c.equals("1")))(wb);
      const wcRef = step.if(x.and(wd.outputs.d.equals("1")))(wc);
      // B -> C (x) absorbs C -> D (x && d.d): paradoxical cycle (both StepRef
      // and in-graph Phase-1 B)
      for (
        const list of [
          [
            step.if(
              x.and(wbRefNoY.outputs.b.equals("1")).and(
                wcRef.outputs.c.equals("1"),
              ),
            )(wa),
          ],
          [
            step.if(x.and(wc.outputs.c.equals("1")))(wb),
            step.if(x.and(wcRef.outputs.c.equals("1")))(wa),
          ],
        ]
      ) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // C.dependsOn(s) via StepRef.dependencies with B -> C (x) absorbing C -> D
      const wcDep = step({
        id: "ig6w7cd",
        name: "IG6W7CD",
        run: "c",
        outputs: ["c"],
      });
      const wcDepRef = step.if(x.and(wd.outputs.d.equals("1"))).dependsOn(ws)(
        wcDep,
      );
      const bDepNoY = step.if(x.and(wcDep.outputs.c.equals("1")))(wb);
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(bDepNoY.outputs.b.equals("1")).and(
                wcDepRef.outputs.c.equals("1"),
              ),
            )(wa),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // 2-hop C -> M -> D with B -> C (x) absorbing C -> M
      const wm = step({
        id: "ig6w11m",
        name: "IG6W11M",
        if: wd.outputs.d.equals("1"),
        run: "m",
        outputs: ["m"],
      });
      const wcRef11 = step.if(x.and(wm.outputs.m.equals("1")))(wc);
      assertThrows(
        () =>
          stepsYaml([
            step.if(
              x.and(wbRefNoY.outputs.b.equals("1")).and(
                wcRef11.outputs.c.equals("1"),
              ),
            )(wa),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // paradoxical 2-order cycle: independent P -> S (x && y) with narrow
      // cRef = x && z && d.d and bRef = x && y && c.c
      const wp = step({
        id: "ig6pxp",
        name: "IG6PXP",
        run: "p",
        outputs: ["p"],
      });
      const wdRefXY = step.if(x.and(y).and(wb.outputs.b.equals("1")))(wd);
      const wsXY = step({
        id: "ig6q1s",
        name: "IG6Q1S",
        if: wdRefXY.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const wcXY = step({
        id: "ig6q1c",
        name: "IG6Q1C",
        if: wsXY.outputs.s.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const wbRefXY = step.if(x.and(y).and(wcXY.outputs.c.equals("1")))(wb);
      const wcRefXZ = step.if(x.and(z).and(wd.outputs.d.equals("1")))(wcXY);
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(y).and(wsXY.outputs.s.equals("1")))(wp),
            step.if(
              x.and(wbRefXY.outputs.b.equals("1")).and(
                wcRefXZ.outputs.c.equals("1"),
              ),
            )(wa),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // same with in-graph Phase-1 B (absorbed B -> C has no preserved entry)
      const wbP1 = step({
        id: "ig6r2b",
        name: "IG6R2B",
        if: x.or(wp.outputs.p.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const wdRefP1 = step.if(x.and(y).and(wbP1.outputs.b.equals("1")))(wd);
      const wsP1 = step({
        id: "ig6r2s",
        name: "IG6R2S",
        if: wdRefP1.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const wcP1 = step({
        id: "ig6r2c",
        name: "IG6R2C",
        if: wsP1.outputs.s.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const wcRefP1 = step.if(x.and(z).and(wd.outputs.d.equals("1")))(wcP1);
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(y).and(wsP1.outputs.s.equals("1")))(wp),
            step.if(x.and(y).and(wcP1.outputs.c.equals("1")))(wbP1),
            step.if(x.and(wcRefP1.outputs.c.equals("1")))(wa),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // multi-hop D -> M -> B -> C (2-hop, both wbRef and in-graph B) and
      // D -> M1 -> M2 -> B -> C (3-hop) paradoxical cycles
      const wm1 = step({
        id: "ig6r1m1",
        name: "IG6R1M1",
        if: wb.outputs.b.equals("1"),
        run: "m1",
        outputs: ["m1"],
      });
      const wdRefM1 = step.if(x.and(y).and(wm1.outputs.m1.equals("1")))(wd);
      const wsM1 = step({
        id: "ig6r1s",
        name: "IG6R1S",
        if: wdRefM1.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const wcM1 = step({
        id: "ig6r1c",
        name: "IG6R1C",
        if: wsM1.outputs.s.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const wbRefM1 = step.if(x.and(y).and(wcM1.outputs.c.equals("1")))(wb);
      const wcRefM1 = step.if(x.and(z).and(wd.outputs.d.equals("1")))(wcM1);
      for (
        const list of [
          [
            step.if(x.and(y).and(wsM1.outputs.s.equals("1")))(wp),
            step.if(
              x.and(wbRefM1.outputs.b.equals("1")).and(
                wcRefM1.outputs.c.equals("1"),
              ),
            )(wa),
          ],
          [
            step.if(x.and(y).and(wsM1.outputs.s.equals("1")))(wp),
            step.if(x.and(y).and(wcM1.outputs.c.equals("1")))(wb),
            step.if(x.and(wcRefM1.outputs.c.equals("1")))(wa),
          ],
        ]
      ) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
      const wm2 = step({
        id: "ig6r3m2",
        name: "IG6R3M2",
        if: wm1.outputs.m1.equals("1"),
        run: "m2",
        outputs: ["m2"],
      });
      const wdRefM2 = step.if(x.and(y).and(wm2.outputs.m2.equals("1")))(wd);
      const wsM2 = step({
        id: "ig6r3s",
        name: "IG6R3S",
        if: wdRefM2.outputs.d.equals("1"),
        run: "s",
        outputs: ["s"],
      });
      const wcM2 = step({
        id: "ig6r3c",
        name: "IG6R3C",
        if: wsM2.outputs.s.equals("1"),
        run: "c",
        outputs: ["c"],
      });
      const wbRefM2 = step.if(x.and(y).and(wcM2.outputs.c.equals("1")))(wb);
      const wcRefM2 = step.if(x.and(z).and(wd.outputs.d.equals("1")))(wcM2);
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(y).and(wsM2.outputs.s.equals("1")))(wp),
            step.if(
              x.and(wbRefM2.outputs.b.equals("1")).and(
                wcRefM2.outputs.c.equals("1"),
              ),
            )(wa),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // Q3 + independent P -> KA: paradoxical 2-order cycle where KC can be
      // absorbed by KD -> KB -> KC while P still feeds KA (both bare P and
      // 6-step all-in-scope P with an absorbed edge KP -> KU alongside raw-live
      // KP -> KA)
      const q3p = step({
        id: "ig6q3p",
        name: "IG6Q3P",
        run: "p",
        outputs: ["p"],
      });
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(ka3.outputs.a.equals("1")))(q3p),
            step.if(z)(kb3),
            step.if(
              x.and(ka3.outputs.a.equals("1")).and(kd3.outputs.d.equals("1")),
            )(kc3),
          ]),
        Error,
        "Cycle detected in step ordering",
      );
      const q3u = step({
        id: "ig6q3u",
        name: "IG6Q3U",
        if: ka3.outputs.a.equals("1"),
        run: "u",
        outputs: ["u"],
      });
      const q3p2 = step({
        id: "ig6q3p2",
        name: "IG6Q3P2",
        if: ka3.outputs.a.equals("1"),
        run: "p",
        outputs: ["p"],
      });
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(q3u.outputs.u.equals("1")))(q3p2),
            step.if(z.or(y.and(q3p2.outputs.p.equals("1"))))(kb3),
            step.if(
              x.and(ka3.outputs.a.equals("1")).and(kd3.outputs.d.equals("1")),
            )(kc3),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // paradoxical P -> S -> D -> B -> C -> E -> D where B widens C
      const we = step({
        id: "ig6pxe",
        name: "IG6PXE",
        if: wd.outputs.d.equals("1"),
        run: "e",
        outputs: ["e"],
      });
      const wpc = step({
        id: "ig6pxc",
        name: "IG6PXC",
        run: "c",
        outputs: ["c"],
      });
      const wbRefPx = step.if(x.and(wpc.outputs.c.equals("1")))(wb);
      assertThrows(
        () =>
          stepsYaml([
            step.if(x.and(ws.outputs.s.equals("1")))(wp),
            step.if(x.and(wbRefPx.outputs.b.equals("1")))(wa),
            step.if(x.and(z)).dependsOn(we, ws)(wpc),
          ]),
        Error,
        "Cycle detected in step ordering",
      );

      // uniquely acyclic counterpart without bRef (and with narrower bRef that
      // does not absorb C -> D): resolves cleanly to D -> S -> C -> (B ->) A
      const outNoBRef = stepsYaml([
        step.if(x.and(wcRef.outputs.c.equals("1")))(wa),
      ]);
      assertEquals(outNoBRef.includes("- name: IG6W7B\n"), false);
      assertEquals(
        outNoBRef.indexOf("- name: IG6W7D\n") <
            outNoBRef.indexOf("- name: IG6W7S\n") &&
          outNoBRef.indexOf("- name: IG6W7S\n") <
            outNoBRef.indexOf("- name: IG6W7C\n") &&
          outNoBRef.indexOf("- name: IG6W7C\n") <
            outNoBRef.indexOf("- name: IG6W7A\n"),
        true,
      );
      const wbRefWithY = step.if(x.and(y).and(wc.outputs.c.equals("1")))(wb);
      const outWithY = stepsYaml([
        step.if(
          x.and(wbRefWithY.outputs.b.equals("1")).and(
            wcRef.outputs.c.equals("1"),
          ),
        )(wa),
      ]);
      assertStringIncludes(
        outWithY,
        `- name: IG6W7D\n        id: ig6w7d\n        if: matrix.x == '1'`,
      );
      assertEquals(
        outWithY.indexOf("- name: IG6W7D\n") <
            outWithY.indexOf("- name: IG6W7S\n") &&
          outWithY.indexOf("- name: IG6W7S\n") <
            outWithY.indexOf("- name: IG6W7C\n") &&
          outWithY.indexOf("- name: IG6W7C\n") <
            outWithY.indexOf("- name: IG6W7B\n") &&
          outWithY.indexOf("- name: IG6W7B\n") <
            outWithY.indexOf("- name: IG6W7A\n"),
        true,
      );
    }
  }
});

Deno.test("coversCondition splits OR and factored AND-over-OR branches for diamond ancestors", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const c = expr("matrix.c").equals("1");
  const d = expr("matrix.d").equals("1");
  const z = expr("matrix.z").equals("1");
  const failure = conditions.status.failure();

  const stepA = step({ id: "cov_a", name: "COV_A", run: "a", outputs: ["a"] });
  const stepB = step({
    id: "cov_b",
    name: "COV_B",
    if: stepA.outputs.a.equals("1"),
    run: "b",
    outputs: ["b"],
  });
  const stepD = step({ id: "cov_d", name: "COV_D", run: "d", outputs: ["d"] });
  const dRef = step.if(stepB.outputs.b.equals("1"))(stepD);
  const stepC = step({
    id: "cov_c",
    name: "COV_C",
    if: dRef.outputs.d.equals("1"),
    run: "c",
    outputs: ["c"],
  });
  const stepE = step({
    id: "cov_e",
    name: "COV_E",
    if: stepD.outputs.d.equals("1"),
    run: "e",
    outputs: ["e"],
  });

  // multi-branch OR `(a && b) || c` and factored `a && (b || c)` on root stepA
  // both cover `a && b && z` so the diamond resolves without a false cycle
  for (
    const list of [
      [
        step.if(a.and(b).and(z)).dependsOn(stepC, stepE)(stepA),
        step.if(a.and(b)).dependsOn(stepE)(stepA),
        step.if(c).dependsOn(stepE)(stepA),
      ],
      [
        step.if(a.and(b).and(z)).dependsOn(stepC, stepE)(stepA),
        step.if(a.and(b)).dependsOn(stepE)(stepA),
        step.if(a.and(c)).dependsOn(stepE)(stepA),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: COV_B\n"), false);
    assertEquals(
      out.indexOf("- name: COV_D\n") < out.indexOf("- name: COV_C\n") &&
        out.indexOf("- name: COV_D\n") < out.indexOf("- name: COV_E\n") &&
        out.indexOf("- name: COV_C\n") < out.indexOf("- name: COV_A\n") &&
        out.indexOf("- name: COV_E\n") < out.indexOf("- name: COV_A\n"),
      true,
    );
  }

  // `a || (!a && b)` covers `a && b` directly via branch absorption without
  // complement-merging `a && b` against `!a && b`
  const stepM = step({ id: "cov_m", name: "COV_M", run: "m" });
  const stepCB = step({
    id: "cov_cb",
    name: "COV_CB",
    if: b.and(dRef.outputs.d.equals("1")),
    run: "cb",
    outputs: ["cb"],
  });
  const outComp = stepsYaml([
    step.if(a).dependsOn(step.dependsOn(stepCB)(stepM), stepE)(stepA),
    step.if(a.not().and(b)).dependsOn(stepE)(stepA),
  ]);
  assertEquals(outComp.includes("- name: COV_B\n"), false);
  assertEquals(
    outComp.indexOf("- name: COV_D\n") < outComp.indexOf("- name: COV_CB\n") &&
      outComp.indexOf("- name: COV_CB\n") <
        outComp.indexOf("- name: COV_M\n") &&
      outComp.indexOf("- name: COV_M\n") < outComp.indexOf("- name: COV_A\n"),
    true,
  );

  // factored `c1` retains its unexpanded cover when narrower `c1 && bigOr`
  // exceeds expandOrBranches's branch cap (32)
  const x1 = expr("matrix.x1").equals("1");
  const y1 = expr("matrix.y1").equals("1");
  const x2 = expr("matrix.x2").equals("1");
  const y2 = expr("matrix.y2").equals("1");
  const c1 = x1.or(y1).and(x2.or(y2));
  let bigOr = expr("matrix.z0").equals("1");
  for (let i = 1; i <= 8; i++) {
    bigOr = bigOr.or(expr(`matrix.z${i}`).equals("1"));
  }
  const outCap = stepsYaml([
    step.if(c1.and(bigOr)).dependsOn(stepC, stepE)(stepA),
    step.if(c1).dependsOn(stepE)(stepA),
  ]);
  assertEquals(outCap.includes("- name: COV_B\n"), false);
  assertEquals(
    outCap.indexOf("- name: COV_D\n") < outCap.indexOf("- name: COV_C\n") &&
      outCap.indexOf("- name: COV_C\n") < outCap.indexOf("- name: COV_A\n"),
    true,
  );

  // depth-2 nested OR-in-AND via coversWithConfig: `((a && (b || c)) || d) &&
  // failure() && z` distributes recursively to cover `a && (b || c) && failure() && z`
  const stepCF = step({
    id: "cov_cf",
    name: "COV_CF",
    if: failure.and(z).and(dRef.outputs.d.equals("1")),
    run: "cf",
    outputs: ["cf"],
  });
  const stepEF = step({
    id: "cov_ef",
    name: "COV_EF",
    if: failure.and(stepD.outputs.d.equals("1")),
    run: "ef",
    outputs: ["ef"],
  });
  const outDepth2 = stepsYaml([
    step.if(a.and(b.or(c))).dependsOn(stepCF, stepEF)(stepA),
    step.if(d)(stepA),
  ]);
  assertEquals(outDepth2.includes("- name: COV_B\n"), false);
  assertEquals(
    outDepth2.indexOf("- name: COV_D\n") <
        outDepth2.indexOf("- name: COV_CF\n") &&
      outDepth2.indexOf("- name: COV_D\n") <
        outDepth2.indexOf("- name: COV_EF\n") &&
      outDepth2.indexOf("- name: COV_CF\n") <
        outDepth2.indexOf("- name: COV_A\n") &&
      outDepth2.indexOf("- name: COV_EF\n") <
        outDepth2.indexOf("- name: COV_A\n"),
    true,
  );

  // tautology simplified before AND-over-OR expansion (x && (a || b),
  // x && !(a || b), !x -> true) still covers an arbitrary narrower branch z
  const x = expr("matrix.x").equals("1");
  const ab = a.or(b);
  const outTaut = stepsYaml([
    step.if(z).dependsOn(stepC, stepE)(stepA),
    step.if(x.and(ab)).dependsOn(stepE)(stepA),
    step.if(x.and(ab.not())).dependsOn(stepE)(stepA),
    step.if(x.not()).dependsOn(stepE)(stepA),
  ]);
  assertEquals(outTaut.includes("- name: COV_B\n"), false);
  assertEquals(
    outTaut.indexOf("- name: COV_D\n") < outTaut.indexOf("- name: COV_C\n") &&
      outTaut.indexOf("- name: COV_D\n") < outTaut.indexOf("- name: COV_E\n") &&
      outTaut.indexOf("- name: COV_C\n") < outTaut.indexOf("- name: COV_A\n") &&
      outTaut.indexOf("- name: COV_E\n") < outTaut.indexOf("- name: COV_A\n"),
    true,
  );
});

Deno.test("composite nested dependsOn edges record per-sibling depEdgeEntries roots", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const s1 = step({ id: "cn_s1", name: "CN_S1", run: "s1", outputs: ["s1"] });
  const s2 = step({ id: "cn_s2", name: "CN_S2", run: "s2", outputs: ["s2"] });
  const b = step({
    id: "cn_b",
    name: "CN_B",
    if: s1.outputs.s1.equals("1"),
    run: "b",
    outputs: ["b"],
  });
  const d = step({ id: "cn_d", name: "CN_D", run: "d", outputs: ["d"] });
  const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);
  const c = step({
    id: "cn_c",
    name: "CN_C",
    if: dRef.outputs.d.equals("1"),
    run: "c",
    outputs: ["c"],
  });
  const e = step({
    id: "cn_e",
    name: "CN_E",
    if: d.outputs.d.equals("1"),
    run: "e",
    outputs: ["e"],
  });
  const mid = step({
    id: "cn_mid",
    name: "CN_MID",
    run: "mid",
    outputs: ["mid"],
  });
  const mid2 = step({
    id: "cn_mid2",
    name: "CN_MID2",
    run: "mid2",
    outputs: ["mid2"],
  });

  // sibling s2 independently drives mid -> c -> d -> b without s1/e across
  // sequential composites, parallel composites, and nested composites in deps
  for (
    const list of [
      [
        step.if(x).dependsOn(e)(s1),
        step.if(x).dependsOn(mid.dependsOn(c))(s1, s2),
      ],
      [
        step.if(x).dependsOn(e)(s1),
        step.if(x).dependsOn(mid.dependsOn(c)).parallel(s1, s2),
      ],
      [
        step.if(x).dependsOn(e)(s1),
        step.if(x).dependsOn(step.dependsOn(c)(mid, mid2))(s1, s2),
      ],
    ]
  ) {
    assertThrows(
      () => stepsYaml(list),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // siblings whose own context makes the composite's nested dep dead do not
  // receive depEdgeEntries attribution (no false cycle across dead config.if,
  // contradictory StepRef.if on mid/c, mid.config.if, parallel, or external s3)
  const y = expr("matrix.y").equals("1");
  const s2Dead = step({
    id: "cn_s2d",
    name: "CN_S2D",
    if: y.not(),
    run: "s2d",
  });
  const s3 = step({ id: "cn_s3", name: "CN_S3", run: "s3" });
  const dRefY = step.if(y.and(b.outputs.b.equals("1")))(d);
  const cY = step({
    id: "cn_cy",
    name: "CN_CY",
    if: dRefY.outputs.d.equals("1"),
    run: "cy",
  });
  const midY = step({
    id: "cn_midy",
    name: "CN_MIDY",
    if: y,
    run: "midy",
  });
  for (
    const list of [
      [
        step.if(y).dependsOn(e)(s1),
        step.if(y)(mid),
        step.if(y).dependsOn(mid.dependsOn(cY))(s1, s2Dead),
      ],
      [
        step.if(y).dependsOn(e)(s1),
        step.if(y)(mid),
        step.if(y).dependsOn(mid.dependsOn(cY)).parallel(s1, s2Dead),
      ],
      [
        step.if(y).dependsOn(e)(s1),
        step.if(y)(mid),
        step.dependsOn(step.if(y).dependsOn(cY)(mid))(
          step.if(y)(s1),
          step.if(y.not())(s2),
        ),
      ],
      [
        step.if(y).dependsOn(e)(s1),
        step.if(y)(midY),
        step.dependsOn(midY.dependsOn(cY))(
          step.if(y)(s1),
          step.if(y.not())(s2),
        ),
      ],
      [
        step.if(y).dependsOn(e)(s1),
        step.if(y)(mid),
        step.dependsOn(mid.dependsOn(step.if(y)(cY)))(
          step.if(y)(s1),
          step.if(y.not())(s2),
        ),
      ],
      [
        step.if(y).dependsOn(e)(s1),
        step.if(y).dependsOn(mid)(s3),
        step.dependsOn(step.if(y).dependsOn(cY)(mid))(
          step.if(y)(s1),
          step.if(y.not())(s2),
        ),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: CN_B\n"), false);
    assertEquals(
      out.indexOf("- name: CN_D\n") < out.indexOf("- name: CN_CY\n") &&
        out.indexOf("- name: CN_CY\n") < out.indexOf("- name: CN_S1\n"),
      true,
    );
  }
});

Deno.test("boundary pruning searches intermediate subsets for >=4 boundary nodes", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const w = expr("matrix.w").equals("1");
  const z = expr("matrix.z").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const always = conditions.status.always();

  // 4-boundary: two symmetric diamond absorbers (sa1, sa2) plus two joint
  // multi-root injectors (sa3, sa4) that must stay active together
  {
    const sa1 = step({
      id: "bp4_a1",
      name: "BP4_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const sa2 = step({
      id: "bp4_a2",
      name: "BP4_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const sa3 = step({
      id: "bp4_a3",
      name: "BP4_A3",
      run: "a3",
      outputs: ["a3"],
    });
    const sa4 = step({
      id: "bp4_a4",
      name: "BP4_A4",
      run: "a4",
      outputs: ["a4"],
    });
    const sb = step({
      id: "bp4_b",
      name: "BP4_B",
      if: z
        .and(sa1.outputs.a1.equals("1"))
        .and(sa2.outputs.a2.equals("1"))
        .and(sa3.outputs.a3.equals("1"))
        .and(sa4.outputs.a4.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const sd = step({ id: "bp4_d", name: "BP4_D", run: "d", outputs: ["d"] });
    const sdRef = step.if(x.and(sb.outputs.b.equals("1")))(sd);
    const sc = step({
      id: "bp4_c",
      name: "BP4_C",
      if: sdRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const se1 = step({
      id: "bp4_e1",
      name: "BP4_E1",
      if: sd.outputs.d.equals("1"),
      run: "e1",
    });
    const se2 = step({
      id: "bp4_e2",
      name: "BP4_E2",
      if: sd.outputs.d.equals("1"),
      run: "e2",
    });
    const se3 = step({
      id: "bp4_e3",
      name: "BP4_E3",
      if: k.and(sd.outputs.d.equals("1")),
      run: "e3",
    });
    const sm = step({ id: "bp4_m", name: "BP4_M", run: "m", outputs: ["m"] });
    const smRef = sm.dependsOn(sc);

    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se1)(sa1),
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se2)(sa2),
          step.if(x.and(k).and(smRef.outputs.m.equals("1"))).dependsOn(se3)(
            sa3,
          ),
          step.if(x.and(k.not()).and(sm.outputs.m.equals("1")))(sa4),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    // same 4-boundary cycle when sa3 and sa4 also carry narrow non-absorbing
    // paths to sd (so all 4 boundary nodes reach sd avoiding sc and pruning
    // must match [sa1, sa2] via the full-boundary combination search)
    const se4 = step({
      id: "bp4_e4",
      name: "BP4_E4",
      if: w.and(sd.outputs.d.equals("1")),
      run: "e4",
    });
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se1)(sa1),
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se2)(sa2),
          step.if(x.and(k).and(smRef.outputs.m.equals("1"))).dependsOn(se3)(
            sa3,
          ),
          step.if(x.and(k.not()).and(sm.outputs.m.equals("1"))).dependsOn(se4)(
            sa4,
          ),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 5-boundary: one absorber-path node (sa0, narrow se0 under k) is also
  // required alongside (sa3, sa4) to inject the cycle, so removing all 3
  // absorber-path nodes fails while removing [sa1, sa2] detects the cycle
  {
    const sa0 = step({
      id: "bp5_a0",
      name: "BP5_A0",
      run: "a0",
      outputs: ["a0"],
    });
    const sa1 = step({
      id: "bp5_a1",
      name: "BP5_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const sa2 = step({
      id: "bp5_a2",
      name: "BP5_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const sa3 = step({
      id: "bp5_a3",
      name: "BP5_A3",
      run: "a3",
      outputs: ["a3"],
    });
    const sa4 = step({
      id: "bp5_a4",
      name: "BP5_A4",
      run: "a4",
      outputs: ["a4"],
    });
    const sd = step({ id: "bp5_d", name: "BP5_D", run: "d", outputs: ["d"] });
    const se0 = step({
      id: "bp5_e0",
      name: "BP5_E0",
      if: k.and(sd.outputs.d.equals("1")),
      run: "e0",
    });
    const se1 = step({
      id: "bp5_e1",
      name: "BP5_E1",
      if: sd.outputs.d.equals("1"),
      run: "e1",
    });
    const se2 = step({
      id: "bp5_e2",
      name: "BP5_E2",
      if: sd.outputs.d.equals("1"),
      run: "e2",
    });
    const se3 = step({
      id: "bp5_e3",
      name: "BP5_E3",
      if: k.not().and(p).and(sd.outputs.d.equals("1")),
      run: "e3",
    });
    const sb = step({
      id: "bp5_b",
      name: "BP5_B",
      if: z
        .and(sa0.outputs.a0.equals("1"))
        .and(sa1.outputs.a1.equals("1"))
        .and(sa2.outputs.a2.equals("1"))
        .and(sa3.outputs.a3.equals("1"))
        .and(sa4.outputs.a4.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const sdRef = step.if(x.and(sb.outputs.b.equals("1")))(sd);
    const sc = step({
      id: "bp5_c",
      name: "BP5_C",
      if: sdRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const sm0 = step({
      id: "bp5_m0",
      name: "BP5_M0",
      run: "m0",
      outputs: ["m0"],
    });
    const sm = step({ id: "bp5_m", name: "BP5_M", run: "m", outputs: ["m"] });
    const sm0Ref = sm0.dependsOn(sm);
    const smRef = sm.dependsOn(sc);

    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se1)(sa1),
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se2)(sa2),
          step.if(x.and(k).and(sm0Ref.outputs.m0.equals("1"))).dependsOn(se0)(
            sa0,
          ),
          step.if(x.and(k.not()).and(p).and(smRef.outputs.m.equals("1")))
            .dependsOn(se3)(sa3),
          step.if(x.and(k.not()).and(p.not()).and(sm0.outputs.m0.equals("1")))(
            sa4,
          ),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 6-boundary: 4 absorber-path nodes where 2 (sa0, sa5) are part of the joint
  // injector and 2 (sa1, sa2) are symmetric absorbers (exercises k=2 search)
  {
    const q = expr("matrix.q").equals("1");
    const sa0 = step({
      id: "bp6_a0",
      name: "BP6_A0",
      run: "a0",
      outputs: ["a0"],
    });
    const sa5 = step({
      id: "bp6_a5",
      name: "BP6_A5",
      run: "a5",
      outputs: ["a5"],
    });
    const sa1 = step({
      id: "bp6_a1",
      name: "BP6_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const sa2 = step({
      id: "bp6_a2",
      name: "BP6_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const sa3 = step({
      id: "bp6_a3",
      name: "BP6_A3",
      run: "a3",
      outputs: ["a3"],
    });
    const sa4 = step({
      id: "bp6_a4",
      name: "BP6_A4",
      run: "a4",
      outputs: ["a4"],
    });
    const sd = step({ id: "bp6_d", name: "BP6_D", run: "d", outputs: ["d"] });
    const se0 = step({
      id: "bp6_e0",
      name: "BP6_E0",
      if: k.and(sd.outputs.d.equals("1")),
      run: "e0",
    });
    const se5 = step({
      id: "bp6_e5",
      name: "BP6_E5",
      if: k.not().and(p).and(sd.outputs.d.equals("1")),
      run: "e5",
    });
    const se1 = step({
      id: "bp6_e1",
      name: "BP6_E1",
      if: sd.outputs.d.equals("1"),
      run: "e1",
    });
    const se2 = step({
      id: "bp6_e2",
      name: "BP6_E2",
      if: sd.outputs.d.equals("1"),
      run: "e2",
    });
    const se3 = step({
      id: "bp6_e3",
      name: "BP6_E3",
      if: k.not().and(p.not()).and(q).and(sd.outputs.d.equals("1")),
      run: "e3",
    });
    const sb = step({
      id: "bp6_b",
      name: "BP6_B",
      if: z
        .and(sa0.outputs.a0.equals("1"))
        .and(sa5.outputs.a5.equals("1"))
        .and(sa1.outputs.a1.equals("1"))
        .and(sa2.outputs.a2.equals("1"))
        .and(sa3.outputs.a3.equals("1"))
        .and(sa4.outputs.a4.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const sdRef = step.if(x.and(sb.outputs.b.equals("1")))(sd);
    const sc = step({
      id: "bp6_c",
      name: "BP6_C",
      if: sdRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const sm5 = step({
      id: "bp6_m5",
      name: "BP6_M5",
      run: "m5",
      outputs: ["m5"],
    });
    const sm0 = step({
      id: "bp6_m0",
      name: "BP6_M0",
      run: "m0",
      outputs: ["m0"],
    });
    const sm = step({ id: "bp6_m", name: "BP6_M", run: "m", outputs: ["m"] });
    const sm5Ref = sm5.dependsOn(sm0);
    const sm0Ref = sm0.dependsOn(sm);
    const smRef = sm.dependsOn(sc);

    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se1)(sa1),
          step.if(x.and(sc.outputs.c.equals("1"))).dependsOn(se2)(sa2),
          step.if(x.and(k).and(sm0Ref.outputs.m0.equals("1"))).dependsOn(se0)(
            sa0,
          ),
          step.if(x.and(k.not()).and(p).and(sm5Ref.outputs.m5.equals("1")))
            .dependsOn(se5)(sa5),
          step.if(
            x.and(k.not()).and(p.not()).and(q).and(smRef.outputs.m.equals("1")),
          ).dependsOn(se3)(sa3),
          step.if(
            x.and(k.not()).and(p.not()).and(q.not()).and(
              sm5.outputs.m5.equals("1"),
            ),
          )(sa4),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // acyclic 4-boundary diamond control: all four boundary nodes are genuine
  // diamond ancestors, so no subset is pruned and SB is omitted cleanly
  {
    const sa1 = step({
      id: "bpa_a1",
      name: "BPA_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const sa2 = step({
      id: "bpa_a2",
      name: "BPA_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const sa3 = step({
      id: "bpa_a3",
      name: "BPA_A3",
      run: "a3",
      outputs: ["a3"],
    });
    const sa4 = step({
      id: "bpa_a4",
      name: "BPA_A4",
      run: "a4",
      outputs: ["a4"],
    });
    const sd = step({ id: "bpa_d", name: "BPA_D", run: "d", outputs: ["d"] });
    const se1 = step({
      id: "bpa_e1",
      name: "BPA_E1",
      if: always.and(sd.outputs.d.equals("1")),
      run: "e1",
    });
    const se2 = step({
      id: "bpa_e2",
      name: "BPA_E2",
      if: always.and(sd.outputs.d.equals("1")),
      run: "e2",
    });
    const se3 = step({
      id: "bpa_e3",
      name: "BPA_E3",
      if: always.and(sd.outputs.d.equals("1")),
      run: "e3",
    });
    const se4 = step({
      id: "bpa_e4",
      name: "BPA_E4",
      if: always.and(sd.outputs.d.equals("1")),
      run: "e4",
    });
    const sb = step({
      id: "bpa_b",
      name: "BPA_B",
      if: z
        .and(sa1.outputs.a1.equals("1"))
        .and(sa2.outputs.a2.equals("1"))
        .and(sa3.outputs.a3.equals("1"))
        .and(sa4.outputs.a4.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const sdRef = step.if(always.and(x).and(sb.outputs.b.equals("1")))(sd);
    const sc = step({
      id: "bpa_c",
      name: "BPA_C",
      if: always.and(sdRef.outputs.d.equals("1")),
      run: "c",
      outputs: ["c"],
    });

    const out = stepsYaml([
      step.if(always.and(x).and(k).and(sc.outputs.c.equals("1"))).dependsOn(
        se1,
      )(sa1),
      step.if(always.and(x).and(k).and(sc.outputs.c.equals("1"))).dependsOn(
        se2,
      )(sa2),
      step.if(always.and(x).and(k.not()).and(sc.outputs.c.equals("1")))
        .dependsOn(se3)(sa3),
      step.if(always.and(x).and(k.not()).and(sc.outputs.c.equals("1")))
        .dependsOn(se4)(sa4),
    ]);
    assertEquals(out.includes("- name: BPA_B\n"), false);
    assertEquals(
      out.indexOf("- name: BPA_D\n") < out.indexOf("- name: BPA_C\n") &&
        out.indexOf("- name: BPA_C\n") < out.indexOf("- name: BPA_A1\n"),
      true,
    );
  }
});

Deno.test("Phase-1 conditional dependsOn diamond edges resolve acyclically without dropping genuine cycles", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const w = expr("matrix.w").equals("1");
  const failure = conditions.status.failure();

  const a = step({ id: "p1_a", name: "P1_A", run: "a", outputs: ["a"] });
  const b = step({
    id: "p1_b",
    name: "P1_B",
    if: a.outputs.a.equals("1"),
    run: "b",
    outputs: ["b"],
  });
  const d = step({ id: "p1_d", name: "P1_D", run: "d", outputs: ["d"] });
  const e = step({
    id: "p1_e",
    name: "P1_E",
    if: d.outputs.d.equals("1"),
    run: "e",
  });
  const m = step({ id: "p1_m", name: "P1_M", run: "m" });
  const m2 = step({ id: "p1_m2", name: "P1_M2", run: "m2" });
  const a2 = step({ id: "p1_a2", name: "P1_A2", run: "a2" });
  const ext = step({ id: "p1_ext", name: "P1_EXT", run: "ext" });
  const extCond = step({
    id: "p1_extc",
    name: "P1_EXTC",
    if: z.and(a.outputs.a.equals("1")),
    run: "extc",
  });
  const bw = step({
    id: "p1_bw",
    name: "P1_BW",
    if: w.or(a.outputs.a.equals("1")),
    run: "bw",
    outputs: ["b"],
  });

  // acyclic diamonds where Phase-2 `e -> d` absorbs Phase-1 `a -> (if b.b) d`
  // (unconditional, conditional, multi-hop, mixed cond+uncond, unrelated
  // listing on `a`, external widening, composite, OR edgeCond, failure())
  for (
    const list of [
      [step.dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a)],
      [step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a)],
      [
        step.if(x).dependsOn(
          step.dependsOn(step.if(b.outputs.b.equals("1"))(d))(m),
          e,
        )(a),
      ],
      [
        step.if(x).dependsOn(
          step.if(y).dependsOn(step.if(b.outputs.b.equals("1"))(d))(m),
          e,
        )(a),
      ],
      [
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
        step.if(y).dependsOn(d)(a),
      ],
      [
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
        step.if(y)(a),
      ],
      [
        extCond,
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a, a2),
      ],
      [
        step.if(x).dependsOn(
          step.dependsOn(step.if(b.outputs.b.equals("1"))(d))(m, m2),
          e,
        )(a),
      ],
      [
        step.if(x).dependsOn(step.if(y.or(b.outputs.b.equals("1")))(d), e)(a),
      ],
      [
        step.if(failure).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: P1_B\n"), false);
    assertEquals(
      out.indexOf("- name: P1_D\n") < out.indexOf("- name: P1_E\n") &&
        out.indexOf("- name: P1_E\n") < out.indexOf("- name: P1_A\n"),
      true,
    );
  }

  // in-graph B (including mixed cond+uncond a -> d) resolves to D -> E -> A -> B
  for (
    const list of [
      [
        step.if(x.and(z))(d),
        step.if(z)(b),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(z)(b),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
        step.if(y).dependsOn(d)(a),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("steps.p1_b.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: P1_D\n") < out.indexOf("- name: P1_E\n") &&
        out.indexOf("- name: P1_E\n") < out.indexOf("- name: P1_A\n") &&
        out.indexOf("- name: P1_A\n") < out.indexOf("- name: P1_B\n"),
      true,
    );
  }

  // dormant in-graph B stays un-widened at matrix.w == '1'
  const outDormant = stepsYaml([
    step.if(w)(bw),
    step.if(x).dependsOn(step.if(bw.outputs.b.equals("1"))(d), e)(a),
  ]);
  assertStringIncludes(
    outDormant,
    `- name: P1_BW\n        id: p1_bw\n        if: matrix.w == '1'`,
  );
  assertEquals(outDormant.includes("steps.p1_bw.outputs.b"), false);

  // genuine cycle counterparts must still throw
  const aOther = step({
    id: "p1_ao",
    name: "P1_AO",
    run: "ao",
    outputs: ["ao"],
  });
  const eOther = step({
    id: "p1_eo",
    name: "P1_EO",
    if: d.outputs.d.equals("1"),
    run: "eo",
  });
  const bBoth = step({
    id: "p1_bb",
    name: "P1_BB",
    if: a.outputs.a.equals("1").and(aOther.outputs.ao.equals("1")),
    run: "bb",
    outputs: ["b"],
  });
  const r = step({ id: "p1_r", name: "P1_R", run: "r" });
  const r1 = step({ id: "p1_r1", name: "P1_R1", run: "r1" });
  const r2 = step({ id: "p1_r2", name: "P1_R2", run: "r2" });
  const a1Dead = step({
    id: "p1_a1d",
    name: "P1_A1D",
    if: y.not(),
    run: "a1d",
    outputs: ["a1"],
  });
  const a2Dead = step({
    id: "p1_a2d",
    name: "P1_A2D",
    if: y.not(),
    run: "a2d",
  });
  const bDead = step({
    id: "p1_bd",
    name: "P1_BD",
    if: a1Dead.outputs.a1.equals("1"),
    run: "bd",
    outputs: ["b"],
  });
  const rOut = step({
    id: "p1_ro",
    name: "P1_RO",
    run: "ro",
    outputs: ["r"],
  });
  const qWiden = step({
    id: "p1_qw",
    name: "P1_QW",
    if: x.and(rOut.outputs.r.equals("1")),
    run: "qw",
  });

  // acyclic: contradictory composite dep/child, dead sibling alongside live
  // sibling, unrelated listing on processed ext alongside absorbed (b)d,
  // processed root r above Phase-1 diamond (cond, uncond, in-graph B, Phase-2
  // widened rOut), and 2-root distinct-guard Phase-1 diamonds
  for (
    const list of [
      [
        step.if(x).dependsOn(
          step.if(x.not().and(b.outputs.b.equals("1")))(d),
          e,
        )(a, a2),
      ],
      [
        step.if(y).dependsOn(step.if(bDead.outputs.b.equals("1"))(d), e)(
          a1Dead,
          a2,
        ),
      ],
      [
        step.if(y).dependsOn(e)(a),
        step.if(y).dependsOn(step.if(b.outputs.b.equals("1"))(d))(a, a2Dead),
      ],
      [
        step.if(y).dependsOn(step.if(bDead.outputs.b.equals("1"))(d), e)(
          a1Dead,
          a2Dead,
        ),
      ],
      [
        step.if(y)(d),
        step.if(y).dependsOn(step.if(b.outputs.b.equals("1"))(d))(ext),
        step.if(x.and(z))(ext),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(r),
      ],
      [
        step.dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(r),
      ],
      [
        step.if(z)(b),
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(r),
      ],
      [
        qWiden,
        step.if(y).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(rOut),
      ],
      [
        step.if(x).dependsOn(step.if(bBoth.outputs.b.equals("1"))(d), e)(a),
        step.if(y).dependsOn(step.if(bBoth.outputs.b.equals("1"))(d), eOther)(
          aOther,
        ),
      ],
      [
        step.if(y).dependsOn(
          step.if(bBoth.outputs.b.equals("1"))(d),
          step.dependsOn(eOther)(aOther),
        )(r),
        step.if(x).dependsOn(step.if(bBoth.outputs.b.equals("1"))(d), e)(a),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(
      out.includes("steps.p1_b.outputs.b") ||
        out.includes("steps.p1_bd.outputs.b") ||
        out.includes("steps.p1_bb.outputs.b"),
      false,
    );
  }

  const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);
  const cPhase2 = step({
    id: "p1_c2",
    name: "P1_C2",
    if: dRef.outputs.d.equals("1"),
    run: "c2",
  });
  for (
    const list of [
      [
        step.if(x.and(b.outputs.b.equals("1")))(d),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x.and(z).and(b.outputs.b.equals("1")))(d),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x.and(z)).dependsOn(step.if(b.outputs.b.equals("1"))(d))(ext),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x.and(z)).dependsOn(step.if(b.outputs.b.equals("1"))(d))(ext),
        step.if(y).dependsOn(d)(ext),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x.and(z)).dependsOn(step.if(b.outputs.b.equals("1"))(d))(ext),
        step.if(y).dependsOn(d)(ext),
        step.if(x).dependsOn(cPhase2, e)(a),
      ],
      [
        step.if(x)(cPhase2),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x).dependsOn(step.if(bBoth.outputs.b.equals("1"))(d))(a),
        step.if(x).dependsOn(e)(aOther),
      ],
      [
        step.if(x).dependsOn(step.if(bBoth.outputs.b.equals("1"))(d), e)(a),
        step.if(y).dependsOn(step.if(bBoth.outputs.b.equals("1"))(d))(aOther),
      ],
      [
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d))(r),
        step.if(x).dependsOn(e)(a),
      ],
      [
        step.if(x).dependsOn(
          step.dependsOn(step.if(b.outputs.b.equals("1"))(d))(r),
        )(r1),
        step.if(x).dependsOn(step.dependsOn(step.dependsOn(e)(a))(r))(r2),
      ],
      [
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d))(r),
        step.if(y).dependsOn(step.dependsOn(e)(a))(r),
        step.if(x).dependsOn(e)(a),
      ],
      [
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(r),
        step.if(x.and(z)).dependsOn(step.if(b.outputs.b.equals("1"))(d))(r2),
      ],
      [
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.if(z)(e),
        )(a),
      ],
      [
        extCond,
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.if(x)(e),
        )(a),
      ],
      [
        step.if(y)(b),
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.if(x)(e),
        )(a),
      ],
      [
        step.if(x).dependsOn(
          step.if(failure.and(b.outputs.b.equals("1")))(d),
          e,
        )(a),
      ],
      [
        step.if(x.and(b.outputs.b.equals("1")).or(w))(d),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), e)(a),
      ],
      [
        step.if(x.and(z).and(b.outputs.b.equals("1")))(d),
        step.if(x).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(r),
      ],
      [
        step.if(x).dependsOn(
          step.dependsOn(step.if(b.outputs.b.equals("1"))(d))(r),
        )(r1),
        step.if(y).dependsOn(a)(r1),
        step.if(x).dependsOn(step.dependsOn(step.dependsOn(e)(a))(r))(r2),
      ],
      [
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), a)(r),
        step.if(y).dependsOn(step.dependsOn(e)(a))(r),
        step.if(x).dependsOn(e)(a),
      ],
      [
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d), a)(r),
        step.if(x).dependsOn(e)(a),
      ],
      [
        qWiden,
        step.if(y).dependsOn(step.if(b.outputs.b.equals("1"))(d), a)(rOut),
        step.if(x).dependsOn(e)(a),
      ],
      [
        step.if(x).dependsOn(e)(a),
        step.if(x).dependsOn(step.if(b.outputs.b.equals("1"))(d))(a, a2),
      ],
    ]
  ) {
    assertThrows(
      () => stepsYaml(list),
      Error,
      "Cycle detected in step ordering",
    );
  }
});

Deno.test("unconditional target blocks Phase-2 status-check forwarding in propagatedDirect and directContexts", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const failure = conditions.status.failure();

  const a = step({ id: "u_a", name: "U_A", run: "a", outputs: ["a"] });
  const b = step({
    id: "u_b",
    name: "U_B",
    if: a.outputs.a.equals("1"),
    run: "b",
    outputs: ["b"],
  });
  const d = step({ id: "u_d", name: "U_D", run: "d", outputs: ["d"] });
  const e = step({
    id: "u_e",
    name: "U_E",
    if: y.and(d.outputs.d.equals("1")),
    run: "e",
  });
  const ePlain = step({
    id: "u_ep",
    name: "U_EP",
    if: d.outputs.d.equals("1"),
    run: "ep",
  });
  const rOut = step({ id: "u_ro", name: "U_RO", run: "ro", outputs: ["r"] });
  const u = step({ id: "u_u", name: "U_U", run: "u" });
  const qFail = step({
    id: "u_qf",
    name: "U_QF",
    if: failure.and(rOut.outputs.r.equals("1")),
    run: "qf",
  });
  const qWiden = step({
    id: "u_qw",
    name: "U_QW",
    if: x.and(rOut.outputs.r.equals("1")),
    run: "qw",
  });
  const qA = step({
    id: "u_qa",
    name: "U_QA",
    if: x.and(a.outputs.a.equals("1")),
    run: "qa",
  });
  const q1 = step({ id: "u_q1", name: "U_Q1", run: "q1" });
  const q2 = step({ id: "u_q2", name: "U_Q2", run: "q2" });
  const midPre = step({ id: "u_mp", name: "U_MP", run: "mp" });

  // acyclic: unconditional rOut blocks qFail's failure() and unrelated
  // propagatedDirect forwarding (including across multi-hop conditional
  // intermediaries), while same-root non-status-check Phase-2 widening on
  // unconditional steps still resolves diamonds cleanly
  for (
    const list of [
      [
        qFail,
        step.dependsOn(
          step.if(y.and(b.outputs.b.equals("1")))(d),
          step.dependsOn(e)(a),
        )(rOut),
      ],
      [
        step.if(x).dependsOn(qFail)(q1),
        step.if(y).dependsOn(qFail)(q2),
        step.dependsOn(
          step.if(y.and(b.outputs.b.equals("1")))(d),
          step.dependsOn(e)(a),
        )(rOut),
      ],
      [
        qWiden,
        step.dependsOn(rOut)(u),
        step.if(y).dependsOn(
          step.if(b.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(rOut),
      ],
      [
        step.dependsOn(
          step.if(y).dependsOn(
            step.if(b.outputs.b.equals("1"))(d),
            step.dependsOn(e)(a),
          )(rOut),
        )(qWiden),
        step.dependsOn(rOut)(u),
      ],
      [
        step.dependsOn(
          step.if(y).dependsOn(
            step.dependsOn(
              step.if(b.outputs.b.equals("1"))(d),
              step.dependsOn(e)(a),
            )(midPre),
          )(rOut),
        )(qWiden),
        step.dependsOn(rOut)(u),
      ],
      [
        step.dependsOn(
          step.if(x.and(b.outputs.b.equals("1")))(d),
          step.if(y).dependsOn(
            step.dependsOn(step.dependsOn(ePlain)(a))(midPre),
          )(rOut),
        )(qWiden),
        step.dependsOn(rOut)(u),
        step.dependsOn(ePlain)(a),
      ],
      [
        step.dependsOn(
          step.if(x.and(b.outputs.b.equals("1")))(d),
          step.if(y).dependsOn(ePlain)(a),
        )(qA),
        step.dependsOn(ePlain)(a),
      ],
      [
        step.dependsOn(
          step.if(x.and(b.outputs.b.equals("1")))(d),
          step.if(y).dependsOn(step.dependsOn(ePlain)(a))(rOut),
        )(qWiden),
        step.dependsOn(step.dependsOn(ePlain)(a))(rOut),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: U_B\n"), false);
    assertEquals(out.includes("steps.u_b.outputs.b"), false);
  }

  // acyclic: blocked status-check branches delivered via applyWithConds,
  // initialDepDeliveries, or Phase-1 listing before unconditional transition
  // do not leak through an unconditional step's singles loop into downstream
  // propagatedDirect
  {
    const s = step({ id: "u_s", name: "U_S", run: "s", outputs: ["s"] });
    const rS = step({
      id: "u_rs",
      name: "U_RS",
      if: s.outputs.s.equals("1"),
      run: "rs",
    });
    const mid = step({
      id: "u_mid",
      name: "U_MID",
      run: "mid",
      outputs: ["m"],
    });
    const qMidFail = step({
      id: "u_qmf",
      name: "U_QMF",
      if: failure.and(mid.outputs.m.equals("1")),
      run: "qmf",
    });
    const qFailPlain = step({
      id: "u_qfp",
      name: "U_QFP",
      if: failure,
      run: "qfp",
    });
    const qWrap = step({ id: "u_qw2", name: "U_QW2", run: "qw2" });
    for (
      const list of [
        [
          step.dependsOn(qMidFail, step.if(x).dependsOn(rS)(mid))(qWrap),
          rS,
          step.if(y).dependsOn(
            step.if(y.and(b.outputs.b.equals("1")))(d),
            step.dependsOn(e)(a),
          )(s),
          step.dependsOn(e)(a),
        ],
        [
          step.dependsOn(rS)(qFailPlain),
          rS,
          step.if(y).dependsOn(
            step.if(y.and(b.outputs.b.equals("1")))(d),
            step.dependsOn(e)(a),
          )(s),
          step.dependsOn(e)(a),
        ],
        [
          step.dependsOn(rS)(qFailPlain),
          step.if(conditions.isTrue())(rS),
          step.if(y).dependsOn(
            step.if(y.and(b.outputs.b.equals("1")))(d),
            step.dependsOn(e)(a),
          )(s),
          step.dependsOn(e)(a),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: U_B\n"), false);
      assertEquals(out.includes("steps.u_b.outputs.b"), false);
    }

    // unconditional dependsOn does not block direct-leaf failure() on rS
    assertThrows(
      () =>
        stepsYaml([
          step.if(failure)(rS),
          step.dependsOn(rS)(u),
          step.if(y).dependsOn(
            step.if(y.and(b.outputs.b.equals("1")))(d),
            step.dependsOn(e)(a),
          )(s),
          step.dependsOn(e)(a),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // cyclic counterparts: unconditional aOut blocks failure() across direct
  // applyToTarget, applyWithConds, initialDepDeliveries, and in-SCC onlyRoots
  // simulation, so aOut -> e2 -> d2 cannot absorb failure() && b2.b on d2
  {
    const d2 = step({ id: "u_d2", name: "U_D2", run: "d2", outputs: ["d"] });
    const e2 = step({
      id: "u_e2",
      name: "U_E2",
      if: d2.outputs.d.equals("1"),
      run: "e2",
      outputs: ["e"],
    });
    const aOut = step({
      id: "u_ao",
      name: "U_AO",
      if: e2.outputs.e.equals("1"),
      run: "ao",
      outputs: ["a"],
    });
    const b2 = step({
      id: "u_b2",
      name: "U_B2",
      if: aOut.outputs.a.equals("1"),
      run: "b2",
      outputs: ["b"],
    });
    const qFail2 = step({
      id: "u_qf2",
      name: "U_QF2",
      if: failure.and(aOut.outputs.a.equals("1")),
      run: "qf2",
    });
    const mid2 = step({
      id: "u_mid2",
      name: "U_MID2",
      run: "mid2",
      outputs: ["m"],
    });
    const qMidFail2 = step({
      id: "u_qmf2",
      name: "U_QMF2",
      if: failure.and(mid2.outputs.m.equals("1")),
      run: "qmf2",
    });
    const r1 = step({ id: "u_r1", name: "U_R1", run: "r1" });
    const rFail = step({
      id: "u_rf",
      name: "U_RF",
      if: failure,
      run: "rf",
    });
    const bMid = step({
      id: "u_bm",
      name: "U_BM",
      if: mid2.outputs.m.equals("1"),
      run: "bm",
      outputs: ["b"],
    });
    const midCondFail = step({
      id: "u_mcf",
      name: "U_MCF",
      if: failure.and(aOut.outputs.a.equals("1")),
      run: "mcf",
      outputs: ["m"],
    });
    const bMidCond = step({
      id: "u_bmc",
      name: "U_BMC",
      if: midCondFail.outputs.m.equals("1"),
      run: "bmc",
      outputs: ["b"],
    });
    for (
      const list of [
        [
          step.dependsOn(step.if(failure.and(b2.outputs.b.equals("1")))(d2))(
            qFail2,
          ),
          aOut,
        ],
        [
          step.dependsOn(
            qMidFail2,
            step.if(x).dependsOn(aOut)(mid2),
            step.if(failure.and(b2.outputs.b.equals("1")))(d2),
          )(r1),
          aOut,
        ],
        [
          step.dependsOn(
            aOut,
            step.if(failure.and(b2.outputs.b.equals("1")))(d2),
          )(rFail),
          aOut,
        ],
        [
          step.dependsOn(
            step.dependsOn(aOut)(mid2),
            step.if(failure.and(bMid.outputs.b.equals("1")))(d2),
          )(rFail),
          aOut,
        ],
        [
          step.dependsOn(
            midCondFail,
            step.if(failure.and(bMidCond.outputs.b.equals("1")))(d2),
          )(r1),
          aOut,
        ],
      ]
    ) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("coversCondition handles expression-wide status checks and compound always()", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const c = expr("matrix.c").equals("1");
  const y = expr("matrix.y").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();
  const always = conditions.status.always();

  const stepA = step({ id: "csa_a", name: "CSA_A", run: "a", outputs: ["a"] });
  const stepB = step({
    id: "csa_b",
    name: "CSA_B",
    if: stepA.outputs.a.equals("1"),
    run: "b",
    outputs: ["b"],
  });
  const stepD = step({ id: "csa_d", name: "CSA_D", run: "d", outputs: ["d"] });
  const dRef = step.if(stepB.outputs.b.equals("1"))(stepD);
  const stepC = step({
    id: "csa_c",
    name: "CSA_C",
    if: dRef.outputs.d.equals("1"),
    run: "c",
    outputs: ["c"],
  });
  const stepE = step({
    id: "csa_e",
    name: "CSA_E",
    if: stepD.outputs.d.equals("1"),
    run: "e",
    outputs: ["e"],
  });

  // 32-branch factored conjunction so `bigAnd && (always() || b)` exceeds
  // expandOrBranches's 32-branch cap and exercises disjunctive tautology stripping
  let bigAnd = expr("matrix.p0").equals("1").or(expr("matrix.q0").equals("1"));
  for (let i = 1; i < 5; i++) {
    bigAnd = bigAnd.and(
      expr(`matrix.p${i}`).equals("1").or(expr(`matrix.q${i}`).equals("1")),
    );
  }

  // acyclic:
  // 1. a || (b && failure()) covers a && failure() via unabsorbed status check
  // 2. (a && failure()) || (a && !failure()) -> always() && a covers a && failure()
  // 3. (a && cancelled()) || (a && !cancelled()) -> always() && a covers a && cancelled()
  // 4. (a && !failure()) || (a && failure()) -> always() && a covers a && !failure()
  // 5. (c && a && failure()) || (c && !a && failure()) || (c && !failure()) ->
  //    always() && c covers narrower c && a && failure()
  // 6. bare always() (from complement merge) covers a && failure()
  // 7. over-cap bigAnd && (always() || b) strips disjunctive tautology conjunct
  //    to cover bigAnd && a && failure()
  const stepCPlain = step({
    id: "csa_cp",
    name: "CSA_CP",
    if: dRef.outputs.d.equals("1"),
    run: "cp",
  });
  for (
    const list of [
      [
        step.if(a.and(failure)).dependsOn(stepC, stepE)(stepA),
        step.if(a).dependsOn(stepE)(stepA),
        step.if(b.and(failure)).dependsOn(stepE)(stepA),
      ],
      [
        step.if(a.and(failure)).dependsOn(stepC, stepE)(stepA),
        step.if(a.and(failure.not()))(stepA),
      ],
      [
        step.if(a.and(cancelled)).dependsOn(stepC, stepE)(stepA),
        step.if(a.and(cancelled.not()))(stepA),
      ],
      [
        step.if(a.and(failure.not())).dependsOn(stepC, stepE)(stepA),
        step.if(a.and(failure))(stepA),
      ],
      [
        step.if(c.and(a).and(failure)).dependsOn(stepC, stepE)(stepA),
        step.if(c.and(a.not()).and(failure))(stepA),
        step.if(c.and(failure.not()))(stepA),
      ],
      [
        step.if(a.and(failure)).dependsOn(stepC, stepE)(stepA),
        step.if(a.not().and(failure))(stepA),
        step.if(failure.not())(stepA),
      ],
      [
        step.if(bigAnd.and(a).and(failure)).dependsOn(stepCPlain, stepE)(stepA),
        step.if(bigAnd.and(always.or(b)))(stepA),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: CSA_B\n"), false);
    assertEquals(out.includes("steps.csa_b.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: CSA_D\n") < out.indexOf("- name: CSA_E\n") &&
        out.indexOf("- name: CSA_E\n") < out.indexOf("- name: CSA_A\n"),
      true,
    );
  }

  // non-vacuous cyclic counterparts: `stepB` drives `stepM -> {stepC, stepE}`
  // under `a && failure()` while `stepA` is a candidate predecessor of `stepM`
  // whose condition does NOT cover `a && failure()` (so `coversCondition` is
  // evaluated and must return false to keep `stepA` and `stepE` in avoidCycle)
  const stepM = step({ id: "csa_m", name: "CSA_M", run: "m" });
  for (
    const rootCond of [
      a.and(always.not()),
      a.and(cancelled),
      always.and(b),
    ]
  ) {
    assertThrows(
      () =>
        stepsYaml([
          step.if(a.and(failure)).dependsOn(step.dependsOn(stepC)(stepM))(
            stepB,
          ),
          step.if(rootCond).dependsOn(stepM)(stepA),
          step.if(y).dependsOn(stepE)(stepA),
          step.if(a.and(failure))(stepE),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // over-cap OR-covered absorbed status checks: each status branch exceeds
  // expandOrBranches's 32-branch cap on its own so it reaches
  // `isSubsumedByNonStatus` unexpanded (depth-1 `bigAnd && (z0 || z1) && failure()`,
  // depth-2 `bigAnd && (z0 || ((z1 || z2) && k)) && failure()`, multi-disjunct
  // `bigAnd && (d0 || d1) && (b || c) && failure()`, strict-subset
  // `bigAnd6 && failure()` under `bigAnd6`, and complement-merged common-factor
  // status branches) and must set hasUnabsorbedStatusCover = false so `a` does
  // not cover `a && failure()`
  const z0 = expr("matrix.z0").equals("1");
  const z1 = expr("matrix.z1").equals("1");
  const z2 = expr("matrix.z2").equals("1");
  const d0 = expr("matrix.d0").equals("1");
  const d1 = expr("matrix.d1").equals("1");
  const k = expr("matrix.k").equals("1");
  const extraBranches = [
    step.if(z0)(stepA),
    step.if(z1)(stepA),
    step.if(z2)(stepA),
  ];
  for (let i = 3; i < 32; i++) {
    extraBranches.push(step.if(expr(`matrix.z${i}`).equals("1"))(stepA));
  }
  const commonX = expr("matrix.cx").equals("1");
  const commonFactorBranches = [
    step.if(commonX.and(k).and(z0))(stepA),
    step.if(commonX.and(k.not()).and(z0))(stepA),
  ];
  for (let i = 1; i < 32; i++) {
    commonFactorBranches.push(
      step.if(commonX.and(expr(`matrix.z${i}`).equals("1")))(stepA),
    );
  }
  const bigAnd6 = bigAnd.and(
    expr("matrix.p5").equals("1").or(expr("matrix.q5").equals("1")),
  );
  for (
    const absorbedStatusList of [
      [
        step.if(a.and(failure)).dependsOn(step.dependsOn(stepC)(stepM))(stepB),
        step.if(a).dependsOn(stepM)(stepA),
        ...extraBranches,
        step.if(bigAnd.and(z0.or(z1)).and(failure))(stepA),
        step.if(y).dependsOn(stepE)(stepA),
        step.if(a.and(failure))(stepE),
      ],
      [
        step.if(a.and(failure)).dependsOn(step.dependsOn(stepC)(stepM))(stepB),
        step.if(a).dependsOn(stepM)(stepA),
        ...extraBranches,
        step.if(bigAnd.and(z0.or(z1.or(z2).and(k))).and(failure))(stepA),
        step.if(y).dependsOn(stepE)(stepA),
        step.if(a.and(failure))(stepE),
      ],
      [
        step.if(a.and(failure)).dependsOn(step.dependsOn(stepC)(stepM))(stepB),
        step.if(a).dependsOn(stepM)(stepA),
        ...extraBranches,
        step.if(d0.and(b))(stepA),
        step.if(d0.and(c))(stepA),
        step.if(d1)(stepA),
        step.if(bigAnd.and(d0.or(d1)).and(b.or(c)).and(failure))(stepA),
        step.if(y).dependsOn(stepE)(stepA),
        step.if(a.and(failure))(stepE),
      ],
      [
        step.if(a.and(failure)).dependsOn(step.dependsOn(stepC)(stepM))(stepB),
        step.if(bigAnd6)(stepA),
        step.if(a).dependsOn(stepM)(stepA),
        step.if(bigAnd6.and(failure))(stepA),
        step.if(y).dependsOn(stepE)(stepA),
        step.if(a.and(failure))(stepE),
      ],
      [
        step.if(commonX.and(z1).and(failure)).dependsOn(
          step.dependsOn(stepC)(stepM),
        )(stepB),
        step.if(commonX.and(z1)).dependsOn(stepM)(stepA),
        ...commonFactorBranches,
        step.if(commonX.and(z0).and(failure))(stepA),
        step.if(commonX.and(y)).dependsOn(stepE)(stepA),
        step.if(commonX.and(z1).and(failure))(stepE),
      ],
      [
        step.if(bigAnd6.and(z1).and(failure)).dependsOn(
          step.dependsOn(stepC)(stepM),
        )(stepB),
        step.if(bigAnd6.and(z1)).dependsOn(stepM)(stepA),
        step.if(bigAnd6.and(k).and(z0))(stepA),
        step.if(bigAnd6.and(k.not()).and(z0))(stepA),
        step.if(bigAnd6.and(z0).and(failure))(stepA),
        step.if(bigAnd6.and(y)).dependsOn(stepE)(stepA),
        step.if(bigAnd6.and(z1).and(failure))(stepE),
      ],
    ]
  ) {
    assertThrows(
      () => stepsYaml(absorbedStatusList),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // unrelated partial-match branches (`p0 && u`..`p5 && u`) do not cause
  // `orderedDisjunctIndices` to exhaust the budget expanding `bigAnd6` ahead
  // of `z0 || z1` (where every branch matches a known term)
  {
    const u = expr("matrix.u").equals("1");
    const partialListings = [];
    for (let i = 0; i < 6; i++) {
      partialListings.push(
        step.if(expr(`matrix.p${i}`).equals("1").and(u))(stepA),
      );
    }
    const out = stepsYaml([
      step.if(bigAnd6.and(z0.or(z1))).dependsOn(step.dependsOn(stepC)(stepM))(
        stepB,
      ),
      step.if(k).dependsOn(stepM)(stepA),
      step.if(z0.and(k.not()))(stepA),
      step.if(z1)(stepA),
      ...partialListings,
      step.if(y).dependsOn(stepE)(stepA),
      step.if(z0)(stepE),
      step.if(z1)(stepE),
    ]);
    assertEquals(out.includes("steps.csa_b.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: CSA_D\n") < out.indexOf("- name: CSA_E\n") &&
        out.indexOf("- name: CSA_E\n") < out.indexOf("- name: CSA_A\n") &&
        out.indexOf("- name: CSA_A\n") < out.indexOf("- name: CSA_B\n"),
      true,
    );
  }

  // over-cap nested disjunction in `need` (`isBranchCovered` recursive fallback,
  // regardless of conjunct ordering with `bigAnd`) resolves acyclically
  const m = expr("matrix.m").equals("1");
  for (
    const overCapNeed of [
      z0.or(z1.or(z2).and(m)).and(bigAnd),
      bigAnd.and(z0.or(z1.or(z2).and(m))),
    ]
  ) {
    const out = stepsYaml([
      step.if(overCapNeed).dependsOn(step.dependsOn(stepC)(stepM))(stepB),
      step.if(k).dependsOn(stepM)(stepA),
      step.if(z0.and(k.not()))(stepA),
      step.if(z1)(stepA),
      step.if(z2)(stepA),
      step.if(y).dependsOn(stepE)(stepA),
      step.if(z0)(stepE),
      step.if(z1)(stepE),
      step.if(z2)(stepE),
    ]);
    assertEquals(out.includes("steps.csa_b.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: CSA_D\n") < out.indexOf("- name: CSA_E\n") &&
        out.indexOf("- name: CSA_E\n") < out.indexOf("- name: CSA_A\n") &&
        out.indexOf("- name: CSA_A\n") < out.indexOf("- name: CSA_B\n"),
      true,
    );
  }

  // over-cap multi-ancestor nested disjunction (`bigAnd && z0/z1/z2` covering
  // `(z2 || ((z0 || z1) && k)) && bigAnd` in both conjunct orders)
  {
    const w = expr("matrix.w").equals("1");
    let bigAnd4 = expr("matrix.p0").equals("1").or(
      expr("matrix.q0").equals("1"),
    );
    for (let i = 1; i < 4; i++) {
      bigAnd4 = bigAnd4.and(
        expr(`matrix.p${i}`).equals("1").or(expr(`matrix.q${i}`).equals("1")),
      );
    }
    const a1 = step({
      id: "csa_a1",
      name: "CSA_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const a2 = step({
      id: "csa_a2",
      name: "CSA_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const a3 = step({
      id: "csa_a3",
      name: "CSA_A3",
      run: "a3",
      outputs: ["a3"],
    });
    const b3 = step({
      id: "csa_b3",
      name: "CSA_B3",
      if: a1.outputs.a1.equals("1")
        .and(a2.outputs.a2.equals("1"))
        .and(a3.outputs.a3.equals("1")),
      run: "b3",
      outputs: ["b"],
    });
    const d3 = step({
      id: "csa_d3",
      name: "CSA_D3",
      run: "d3",
      outputs: ["d"],
    });
    const d3Ref = step.if(b3.outputs.b.equals("1"))(d3);
    const c3 = step({
      id: "csa_c3",
      name: "CSA_C3",
      if: d3Ref.outputs.d.equals("1"),
      run: "c3",
    });
    const e1 = step({
      id: "csa_e1",
      name: "CSA_E1",
      if: d3.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: "csa_e2",
      name: "CSA_E2",
      if: d3.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: "csa_e3",
      name: "CSA_E3",
      if: d3.outputs.d.equals("1"),
      run: "e3",
    });
    const m3 = step({ id: "csa_m3", name: "CSA_M3", run: "m3" });
    for (
      const bigCond of [
        z2.or(z0.or(z1).and(k)).and(bigAnd4),
        bigAnd4.and(z2.or(z0.or(z1).and(k))),
      ]
    ) {
      const out = stepsYaml([
        step.if(bigCond).dependsOn(m3.dependsOn(c3))(b3),
        step.if(bigAnd4.and(z0)).dependsOn(m3, e1)(a1),
        step.if(bigAnd4.and(z1)).dependsOn(m3, e2)(a2),
        step.if(bigAnd4.and(z2)).dependsOn(m3, e3)(a3),
        step.if(w)(m3),
      ]);
      assertEquals(out.includes("steps.csa_b3.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CSA_D3\n") < out.indexOf("- name: CSA_M3\n") &&
          out.indexOf("- name: CSA_M3\n") < out.indexOf("- name: CSA_B3\n"),
        true,
      );
    }
  }
});

Deno.test("causalStopNodes restricts contributing predecessor needs to essential branches", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const w = expr("matrix.w").equals("1");
  const failure = conditions.status.failure();

  const a1 = step({ id: "cn1_a1", name: "CN1_A1", run: "a1", outputs: ["a1"] });
  const a2 = step({ id: "cn1_a2", name: "CN1_A2", run: "a2", outputs: ["a2"] });
  const b = step({
    id: "cn1_b",
    name: "CN1_B",
    if: a1.outputs.a1.equals("1").and(a2.outputs.a2.equals("1")),
    run: "b",
    outputs: ["b"],
  });
  const d = step({ id: "cn1_d", name: "CN1_D", run: "d", outputs: ["d"] });
  const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);
  const c = step({
    id: "cn1_c",
    name: "CN1_C",
    if: dRef.outputs.d.equals("1"),
    run: "c",
  });
  const e1 = step({
    id: "cn1_e1",
    name: "CN1_E1",
    if: d.outputs.d.equals("1"),
    run: "e1",
  });
  const e2 = step({
    id: "cn1_e2",
    name: "CN1_E2",
    if: d.outputs.d.equals("1"),
    run: "e2",
  });
  const m1 = step({ id: "cn1_m1", name: "CN1_M1", run: "m1" });
  const m2 = step({ id: "cn1_m2", name: "CN1_M2", run: "m2" });

  // acyclic: unrelated listing on contributing intermediate `m1` (plain w,
  // factored w && k, subsuming k, or complement-merging !x && k) does not drop
  // diamond root `a1` during `causalStopNodes`
  for (
    const list of [
      [
        step.if(x.and(k)).dependsOn(m1.dependsOn(step.if(x.and(k))(c)), e1)(a1),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
        step.if(w)(m1),
      ],
      [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
        step.if(w)(m1),
      ],
      [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
        step.if(w.and(k))(m1),
      ],
      [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
        step.if(k)(m1),
      ],
      [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
        step.if(x.not().and(k))(m1),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: CN1_B\n"), false);
    assertEquals(out.includes("steps.cn1_b.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: CN1_D\n") < out.indexOf("- name: CN1_C\n") &&
        out.indexOf("- name: CN1_C\n") < out.indexOf("- name: CN1_M1\n") &&
        out.indexOf("- name: CN1_M1\n") < out.indexOf("- name: CN1_A1\n"),
      true,
    );
  }

  // acyclic: excluded blockedTarget `b -> m1 -> c` must not leak through
  // `m1`'s unrelated `{m1}` listing during boundary pruning (`deliveryQueue`)
  {
    const out = stepsYaml([
      step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
      step.if(x.not())(m1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(c))(b),
    ]);
    assertEquals(out.includes("steps.cn1_b.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: CN1_D\n") < out.indexOf("- name: CN1_C\n") &&
        out.indexOf("- name: CN1_C\n") < out.indexOf("- name: CN1_M1\n") &&
        out.indexOf("- name: CN1_M1\n") < out.indexOf("- name: CN1_A1\n") &&
        out.indexOf("- name: CN1_A1\n") < out.indexOf("- name: CN1_B\n"),
      true,
    );
  }

  // acyclic: edge-supplied status check (`failure()`) on contributing
  // predecessor `m1 -> c` (with or without unrelated `w && failure()` on `m1`)
  // strips the edge status check when computing `m1`'s need
  {
    const dRefF = step.if(x.and(failure).and(b.outputs.b.equals("1")))(d);
    const cF = step({
      id: "cn1_cf",
      name: "CN1_CF",
      if: dRefF.outputs.d.equals("1"),
      run: "cf",
    });
    for (
      const extra of [
        [],
        [step.if(w.and(failure))(m1)],
      ]
    ) {
      const out = stepsYaml([
        step.if(x.and(k)).dependsOn(
          m1.dependsOn(step.if(failure)(cF)),
          step.if(failure)(e1),
        )(a1),
        step.if(x.and(k.not()).and(failure)).dependsOn(m2.dependsOn(cF), e2)(
          a2,
        ),
        ...extra,
      ]);
      assertEquals(out.includes("- name: CN1_B\n"), false);
      assertEquals(out.includes("steps.cn1_b.outputs.b"), false);
    }
  }

  // acyclic: incomparable alternative single-branch covers (`a && k` vs
  // `x && k`) on `m1` enqueue each alternative independent of branch order
  {
    const dRefAX = step.if(a.and(x).and(b.outputs.b.equals("1")))(d);
    const cAX = step({
      id: "cn1_cax",
      name: "CN1_CAX",
      if: dRefAX.outputs.d.equals("1"),
      run: "cax",
    });
    const out = stepsYaml([
      step.if(a.and(k))(m1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(cAX), e1)(a1),
      step.if(a.and(x).and(k.not())).dependsOn(m2.dependsOn(cAX), e2)(a2),
    ]);
    assertEquals(out.includes("- name: CN1_B\n"), false);
    assertEquals(out.includes("steps.cn1_b.outputs.b"), false);
  }

  // acyclic: `testBoundaryGroup` (`!onlyRoots`) skips `dc.unwidened` entries in
  // `propagatedDirect` while still forwarding genuine pre-SCC `propagatedDirect`
  {
    const aSingle = step({
      id: "cn1_as",
      name: "CN1_AS",
      run: "as",
      outputs: ["a"],
    });
    const bSingle = step({
      id: "cn1_bs",
      name: "CN1_BS",
      if: aSingle.outputs.a.equals("1"),
      run: "bs",
      outputs: ["b"],
    });
    const dSingle = step({
      id: "cn1_ds",
      name: "CN1_DS",
      run: "ds",
      outputs: ["d"],
    });
    const eY = step({
      id: "cn1_ey",
      name: "CN1_EY",
      if: y.and(dSingle.outputs.d.equals("1")),
      run: "ey",
    });
    const eW = step({
      id: "cn1_ew",
      name: "CN1_EW",
      if: w.and(dSingle.outputs.d.equals("1")),
      run: "ew",
    });
    const p = step({ id: "cn1_p", name: "CN1_P", run: "p" });
    const rOut = step({
      id: "cn1_ro",
      name: "CN1_RO",
      run: "ro",
      outputs: ["r"],
    });
    const u = step({ id: "cn1_u", name: "CN1_U", run: "u" });
    const qWiden = step({
      id: "cn1_qw",
      name: "CN1_QW",
      if: x.and(rOut.outputs.r.equals("1")),
      run: "qw",
    });
    const outUnwidened = stepsYaml([
      step.if(y).dependsOn(
        p.dependsOn(step.if(bSingle.outputs.b.equals("1"))(dSingle)),
        eY,
      )(aSingle),
      step.dependsOn(rOut)(u),
      step.dependsOn(
        step.if(w).dependsOn(
          p.dependsOn(step.if(bSingle.outputs.b.equals("1"))(dSingle), eW),
        )(rOut),
      )(qWiden),
    ]);
    assertEquals(outUnwidened.includes("- name: CN1_BS\n"), false);
    assertEquals(outUnwidened.includes("steps.cn1_bs.outputs.b"), false);

    // multi-hop `unwidened` `propagatedDirect` onto a conditional in-SCC step
    // still forwards under `onlyRoots` (`testExternalRootSet`)
    const ePlainSingle = step({
      id: "cn1_eps",
      name: "CN1_EPS",
      if: dSingle.outputs.d.equals("1"),
      run: "eps",
    });
    const midPreSingle = step({
      id: "cn1_mps",
      name: "CN1_MPS",
      run: "mps",
    });
    const outUnwidenedCond = stepsYaml([
      step.dependsOn(
        step.if(x.and(bSingle.outputs.b.equals("1")))(dSingle),
        step.if(y).dependsOn(
          step.dependsOn(step.dependsOn(ePlainSingle)(aSingle))(midPreSingle),
        )(rOut),
      )(qWiden),
      step.dependsOn(rOut)(u),
      step.if(x).dependsOn(ePlainSingle)(aSingle),
    ]);
    assertEquals(outUnwidenedCond.includes("- name: CN1_BS\n"), false);
    assertEquals(outUnwidenedCond.includes("steps.cn1_bs.outputs.b"), false);

    // genuine pre-SCC Phase-2 `propagatedDirect` still propagates during
    // boundary pruning (`!onlyRoots`) to detect an independent external
    // injector cycle `qExt -> pOut -> c -> (b)d` alongside diamond `aSingle`
    const pOut = step({
      id: "cn1_po",
      name: "CN1_PO",
      run: "po",
      outputs: ["p"],
    });
    const dSingleRef = step.if(bSingle.outputs.b.equals("1"))(dSingle);
    const cSingle = step({
      id: "cn1_cs",
      name: "CN1_CS",
      if: dSingleRef.outputs.d.equals("1"),
      run: "cs",
    });
    const qExt = step({
      id: "cn1_qe",
      name: "CN1_QE",
      if: y.and(pOut.outputs.p.equals("1")),
      run: "qe",
    });
    assertThrows(
      () =>
        stepsYaml([
          qExt,
          step.if(w).dependsOn(cSingle)(pOut),
          step.if(y).dependsOn(step.dependsOn(cSingle)(pOut), eY)(aSingle),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // cyclic counterpart: `a1` only delivers unrelated `w` to `m1`, while `m1`
  // independently supplies `x && k` to `c` without `a1` covering `x && k`
  assertThrows(
    () =>
      stepsYaml([
        step.if(w).dependsOn(m1)(a1),
        step.if(x.and(k)).dependsOn(e1)(a1),
        step.if(x.and(k)).dependsOn(c)(m1),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
      ]),
    Error,
    "Cycle detected in step ordering",
  );
});

Deno.test("composite nested Phase-1 dependsOn aligns phase1StepDepContexts with per-sibling deliveries", () => {
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const k = expr("matrix.k").equals("1");

  const a = step({ id: "cp1_a", name: "CP1_A", run: "a", outputs: ["a"] });
  const a2 = step({ id: "cp1_a2", name: "CP1_A2", run: "a2", outputs: ["a2"] });
  const bSingle = step({
    id: "cp1_bs",
    name: "CP1_BS",
    if: a.outputs.a.equals("1"),
    run: "bs",
    outputs: ["b"],
  });
  const bPair = step({
    id: "cp1_bp",
    name: "CP1_BP",
    if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
    run: "bp",
    outputs: ["b"],
  });
  const d = step({ id: "cp1_d", name: "CP1_D", run: "d", outputs: ["d"] });
  const dRef = step.if(bPair.outputs.b.equals("1"))(d);
  const c2 = step({
    id: "cp1_c2",
    name: "CP1_C2",
    if: dRef.outputs.d.equals("1"),
    run: "c2",
  });
  const e = step({
    id: "cp1_e",
    name: "CP1_E",
    if: d.outputs.d.equals("1"),
    run: "e",
  });
  const e2 = step({
    id: "cp1_e2",
    name: "CP1_E2",
    if: d.outputs.d.equals("1"),
    run: "e2",
  });
  const mid = step({ id: "cp1_mid", name: "CP1_MID", run: "mid" });
  const mid2 = step({ id: "cp1_mid2", name: "CP1_MID2", if: k, run: "mid2" });
  const m1 = step({ id: "cp1_m1", name: "CP1_M1", run: "m1" });
  const m2 = step({ id: "cp1_m2", name: "CP1_M2", run: "m2" });
  const r1 = step({ id: "cp1_r1", name: "CP1_R1", run: "r1" });
  const r2 = step({ id: "cp1_r2", name: "CP1_R2", run: "r2" });

  // top-level composite with nested `mid -> (b)d` under siblings `x` and `y`,
  // and under complementary siblings `x` and `!x` whose aggregate simplifies to `true`
  for (
    const list of [
      [
        step.dependsOn(
          mid.dependsOn(step.if(bSingle.outputs.b.equals("1"))(d)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
      ],
      [
        step.dependsOn(
          mid.dependsOn(step.if(bSingle.outputs.b.equals("1"))(d)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(x.not())(r2)),
      ],
      [
        step.dependsOn(
          mid.dependsOn(step.if(bSingle.outputs.b.equals("1"))(d)),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(x).dependsOn(step.dependsOn(e)(a))(r1),
        step.if(y).dependsOn(step.dependsOn(e)(a))(r2),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: CP1_BS\n"), false);
    assertEquals(out.includes("steps.cp1_bs.outputs.b"), false);
    assertEquals(
      out.indexOf("- name: CP1_D\n") < out.indexOf("- name: CP1_MID\n"),
      true,
    );
    assertEquals(
      out.indexOf("- name: CP1_D\n") < out.indexOf("- name: CP1_E\n"),
      true,
    );
    assertEquals(
      out.indexOf("- name: CP1_E\n") < out.indexOf("- name: CP1_A\n"),
      true,
    );
  }

  // aggregate Phase-1 contexts from flat, nested, and 3-level composites
  // alongside an independent in-scope sender `c2`
  for (
    const list of [
      [
        step.dependsOn(
          mid.dependsOn(step.if(bPair.outputs.b.equals("1"))(d)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.dependsOn(
          mid.dependsOn(step.if(bPair.outputs.b.equals("1"))(d)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(x.not())(r2)),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.dependsOn(
          step.dependsOn(step.if(bPair.outputs.b.equals("1"))(d))(
            step.if(p)(m1),
            step.if(q)(m2),
          ),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.if(x).dependsOn(
          step.dependsOn(step.if(bPair.outputs.b.equals("1"))(d))(
            step.if(p)(m1),
            step.if(q)(m2),
          ),
          step.dependsOn(e)(a),
        )(r1),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.dependsOn(
          step.if(bPair.outputs.b.equals("1"))(d),
          step.dependsOn(e)(a),
        )(step.if(p)(m1), step.if(q)(m2)),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.dependsOn(
          step.dependsOn(
            mid2.dependsOn(step.if(bPair.outputs.b.equals("1"))(d)),
          )(step.if(p)(m1), step.if(q)(m2)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      // sibling contradicting `dep`'s StepRef guard must not inherit another
      // live sibling's aggregate delivery in top-level or nested composites
      [
        step.dependsOn(
          step.if(x.not().and(bPair.outputs.b.equals("1")))(d),
          step.dependsOn(e)(a),
        )(step.if(x)(a2), step.if(y)(r2)),
        step.if(z).dependsOn(e2)(a2),
      ],
      [
        step.dependsOn(
          step.if(x.not().and(bPair.outputs.b.equals("1")))(d),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.if(k).dependsOn(
          step.dependsOn(
            step.if(x.not().and(bPair.outputs.b.equals("1")))(d),
          )(step.if(x)(a2), step.if(y)(m2)),
          step.dependsOn(e)(a),
        )(r1),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
    ]
  ) {
    const out = stepsYaml(list);
    assertEquals(out.includes("- name: CP1_BP\n"), false);
    assertEquals(out.includes("steps.cp1_bp.outputs.b"), false);
  }

  // cyclic counterparts: unabsorbed sibling `r2`, or independent unabsorbed
  // external/in-scope sender delivering the exact same aggregate expression
  const sBadExt = step({ id: "cp1_sbe", name: "CP1_SBE", run: "sbe" });
  const sBadIn = step({ id: "cp1_sbi", name: "CP1_SBI", run: "sbi" });
  for (
    const list of [
      [
        step.dependsOn(
          mid.dependsOn(step.if(bSingle.outputs.b.equals("1"))(d)),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(x).dependsOn(step.dependsOn(e)(a))(r1),
      ],
      [
        step.dependsOn(
          mid.dependsOn(step.if(bPair.outputs.b.equals("1"))(d)),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(x).dependsOn(step.dependsOn(e)(a))(r1),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.dependsOn(
          mid.dependsOn(step.if(bPair.outputs.b.equals("1"))(d)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(x.or(y)).dependsOn(step.if(bPair.outputs.b.equals("1"))(d))(
          sBadExt,
        ),
        step.if(z).dependsOn(c2, e2)(a2),
      ],
      [
        step.dependsOn(
          mid.dependsOn(step.if(bPair.outputs.b.equals("1"))(d)),
          step.dependsOn(e)(a),
        )(step.if(x)(r1), step.if(y)(r2)),
        step.if(x.or(y)).dependsOn(step.if(bPair.outputs.b.equals("1"))(d))(
          sBadIn,
        ),
        step.if(z).dependsOn(c2, e2, sBadIn)(a2),
      ],
    ]
  ) {
    assertThrows(
      () => stepsYaml(list),
      Error,
      "Cycle detected in step ordering",
    );
  }
});

Deno.test("canReachInSim detects status-check resurrection cycles across simEntry and cumulative incoming branches", () => {
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const k = expr("matrix.k").equals("1");
  const failure = conditions.status.failure();

  // 4-step cycle: refB delivering `y` to `n` absorbs `y && failure()` and
  // resurrects Phase-1 `x && failure() && d.d` on `n`
  {
    const a = step({ id: "sr_a", name: "SR_A", run: "a", outputs: ["a"] });
    const d = step({ id: "sr_d", name: "SR_D", run: "d", outputs: ["d"] });
    const b = step({ id: "sr_b", name: "SR_B", run: "b", outputs: ["b"] });
    const n = step({ id: "sr_n", name: "SR_N", run: "n", outputs: ["n"] });
    const refB = step.dependsOn(n)(b);
    const items = [
      step.if(y.and(refB.outputs.b.equals("1")))(a),
      step.if(y.and(a.outputs.a.equals("1")))(d),
      step.if(x)(n),
      step.if(y.and(failure))(n),
      step.if(x.and(failure).and(d.outputs.d.equals("1")))(n),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // 6-step variant: `y && k` and `y && !k` arrive via separate branches and
    // complement-merge to `y` on `n`, triggering resurrection
    const m1 = step({
      id: "sr_m1",
      name: "SR_M1",
      if: n.outputs.n.equals("1"),
      run: "m1",
    });
    const m2 = step({
      id: "sr_m2",
      name: "SR_M2",
      if: n.outputs.n.equals("1"),
      run: "m2",
    });
    const refBSplit = step.dependsOn(step.if(k)(m1), step.if(k.not())(m2))(b);
    const splitItems = [
      step.if(y.and(refBSplit.outputs.b.equals("1")))(a),
      step.if(y.and(a.outputs.a.equals("1")))(d),
      step.if(x)(n),
      step.if(y.and(failure))(n),
      step.if(x.and(failure).and(d.outputs.d.equals("1")))(n),
    ];
    for (const list of [splitItems, [...splitItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // Phase-2 StepRef.if variant: `q` is inside the SCC via absorbed `n -> q`,
    // delivers `x && failure() && d.d` via live Phase-2 edge `q -> n`, and
    // resurrects when `m1` + `m2` merge to `y`
    const refN = step.if(failure.and(d.outputs.d.equals("1")))(n);
    const q = step({
      id: "sr_q",
      name: "SR_Q",
      if: x.and(refN.outputs.n.equals("1")),
      run: "q",
      outputs: ["q"],
    });
    const phase2Items = [
      step.if(y.and(refBSplit.outputs.b.equals("1")))(a),
      step.if(y.and(a.outputs.a.equals("1")))(d),
      q,
      step.if(x)(n),
      step.if(x.and(q.outputs.q.equals("1")))(n),
      step.if(y.and(failure))(n),
    ];
    for (const list of [phase2Items, [...phase2Items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // `x && failure()` + `x && !failure()` merges to `always() && x`, which
    // dominates `success() && x` and absorbs `x && failure() && d.d` cleanly
    const compOrderItems = [
      step.if(y.and(refB.outputs.b.equals("1")))(a),
      step.if(y.and(a.outputs.a.equals("1")))(d),
      step.if(x)(n),
      step.if(x.and(failure))(n),
      step.if(x.and(failure.not()))(n),
      step.if(x.and(failure).and(d.outputs.d.equals("1")))(n),
      step.if(y.and(failure))(n),
    ];
    for (const list of [compOrderItems, [...compOrderItems].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.sr_d.outputs.d"), false);
      assertStringIncludes(out, "always() && matrix.x == '1'");
    }

    // un-entered intermediate step does not drop `x && y` under `x`, preserving
    // the `x && y` + `!x && y` -> `y` merge on `n`
    const w = expr("matrix.w").equals("1");
    const nMid = step({ id: "sr_nm", name: "SR_NM", run: "nm" });
    const refNMid = step.dependsOn(n)(nMid);
    const refBUnentered = step.dependsOn(
      step.if(x)(refNMid),
      step.if(x.and(y))(refNMid),
      step.if(x.not().and(y))(refNMid),
    )(b);
    const unenteredItems = [
      step.if(refBUnentered.outputs.b.equals("1"))(a),
      step.if(a.outputs.a.equals("1"))(d),
      step.if(z)(n),
      step.if(y.and(failure))(n),
      step.if(z.and(failure).and(d.outputs.d.equals("1")))(n),
    ];
    for (const list of [unenteredItems, [...unenteredItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // merged incoming branches forward down dependsOn/config.if intersections:
    // `y` + `!y` merges to `true` before intersecting `y || z`, delivering
    // `y` and `z` to `n` to absorb both `y && failure()` and `z && failure()`
    const p = expr("matrix.p").equals("1");
    const mGate = step({
      id: "sr_mg",
      name: "SR_MG",
      if: y.or(z),
      run: "mg",
    });
    const refMGate = step.dependsOn(n)(mGate);
    const refBMergeFwd = step.dependsOn(
      step.if(y)(refMGate),
      step.if(y.not())(refMGate),
    )(b);
    const mergeFwdItems = [
      step.if(refBMergeFwd.outputs.b.equals("1"))(a),
      step.if(a.outputs.a.equals("1"))(d),
      step.if(p)(n),
      step.if(y.and(failure))(n),
      step.if(z.and(failure))(n),
      step.if(p.and(failure).and(d.outputs.d.equals("1")))(n),
    ];
    for (const list of [mergeFwdItems, [...mergeFwdItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // 1. separate non-status `x` does not borrow `failure()` from `z && failure()`,
    //    so `x && failure() && d.d` stays live and the cycle throws
    assertThrows(
      () =>
        stepsYaml([
          step.if(y.and(refB.outputs.b.equals("1")))(a),
          step.if(y.and(a.outputs.a.equals("1")))(d),
          step.if(x)(n),
          step.if(y.and(failure))(n),
          step.if(z.and(failure))(n),
          step.if(x.and(failure).and(d.outputs.d.equals("1")))(n),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    // 2. non-vacuous acyclic controls
    const ok = conditions.status.success();
    const notOk = ok.not();
    const always = conditions.status.always();
    const u = step({ id: "sr_u", name: "SR_U", run: "u", outputs: ["u"] });
    const v = step({ id: "sr_v", name: "SR_V", run: "v", outputs: ["v"] });
    const fa = step({ id: "sr_fa", name: "SR_FA", run: "a", outputs: ["a"] });
    const fb = step({ id: "sr_fb", name: "SR_FB", run: "b", outputs: ["b"] });
    const fb2 = step({
      id: "sr_fb2",
      name: "SR_FB2",
      run: "b2",
      outputs: ["b2"],
    });
    const fc = step({ id: "sr_fc", name: "SR_FC", run: "c", outputs: ["c"] });
    const fd = step({ id: "sr_fd", name: "SR_FD", run: "d", outputs: ["d"] });

    // 2a. non-step complement merge `p && u.u || p && !u.u` -> `p` drops `SR_U`
    //     while `always() && x` on `fb` and `always() && w` on `fc` keep the graph acyclic
    const nMerge = step({ id: "sr_nm2", name: "SR_NM2", run: "nm2" });
    const outNonStepMerge = stepsYaml([
      step.if(x.and(notOk).and(fb.outputs.b.equals("1")))(fa),
      step.if(z.and(fb.outputs.b.equals("1")))(fa),
      step.if(x.and(ok)).dependsOn(nMerge)(fb),
      step.if(x.and(ok).and(fd.outputs.d.equals("1")))(fb),
      step.if(p.and(u.outputs.u.equals("1")))(nMerge),
      step.if(p.and(u.outputs.u.equals("1").not()))(nMerge),
      step.if(y.and(failure))(nMerge),
      step.if(p.and(failure).and(fd.outputs.d.equals("1")))(nMerge),
      step.if(w.and(ok))(fc),
      step.if(w.and(ok).and(fa.outputs.a.equals("1")))(fc),
      step.if(x.and(notOk))(fc),
      step.if(z)(fc),
      step.if(w.and(notOk).and(fc.outputs.c.equals("1")))(fd),
    ]);
    assertEquals(outNonStepMerge.includes("- name: SR_U\n"), false);
    assertEquals(
      outNonStepMerge.indexOf("- name: SR_FC\n") <
          outNonStepMerge.indexOf("- name: SR_FD\n") &&
        outNonStepMerge.indexOf("- name: SR_FD\n") <
          outNonStepMerge.indexOf("- name: SR_NM2\n"),
      true,
    );

    // 2b. tautologies with absorbed status checks (`k || !k || (failure() && u.u)`,
    //     `true || (failure() && u.u)`, and `u.u || !u.u || (failure() && v.v)`)
    //     on `nAlways` (`always() || fd.d`) drop `u`, `v`, and `fd.d` cleanly
    const nAlways = step({
      id: "sr_na",
      name: "SR_NA",
      if: always.or(fd.outputs.d.equals("1")),
      run: "na",
    });
    for (
      const tautologyBase of [
        [
          step.if(k)(nAlways),
          step.if(k.not())(nAlways),
          step.if(failure.and(u.outputs.u.equals("1")))(nAlways),
        ],
        [
          step.if(conditions.isTrue())(nAlways),
          step.if(failure.and(u.outputs.u.equals("1")))(nAlways),
        ],
        [
          step.if(u.outputs.u.equals("1"))(nAlways),
          step.if(u.outputs.u.equals("1").not())(nAlways),
          step.if(failure.and(v.outputs.v.equals("1")))(nAlways),
        ],
      ]
    ) {
      const outAlways = stepsYaml([
        step.if(y.and(fb.outputs.b.equals("1")))(fa),
        step.if(p).dependsOn(nAlways, step.if(x.and(notOk))(fb2))(fb),
        step.if(y.and(x).and(ok))(fb2),
        step.if(y.and(x).and(ok).and(fd.outputs.d.equals("1")))(fb2),
        ...tautologyBase,
        step.if(w.and(ok))(fc),
        step.if(w.and(ok).and(fa.outputs.a.equals("1")))(fc),
        step.if(y)(fc),
        step.if(w.and(notOk).and(fc.outputs.c.equals("1")))(fd),
      ]);
      assertEquals(outAlways.includes("- name: SR_U\n"), false);
      assertEquals(outAlways.includes("- name: SR_V\n"), false);
      assertEquals(outAlways.includes("steps.sr_fd.outputs.d"), false);
      assertEquals(
        outAlways.indexOf("- name: SR_FC\n") <
          outAlways.indexOf("- name: SR_FD\n"),
        true,
      );
    }

    // 2c. pre-merge `[x && ok, x && !ok]` stays intact alongside absorbed
    //     `always() && x && u.u`, so duplicate incoming `x && !ok` deduplicates
    //     to `always() && x` and keeps `fm.config.if` (`always() || fd.d`) absorbed
    const fm = step({
      id: "sr_fm",
      name: "SR_FM",
      if: always.or(fd.outputs.d.equals("1")),
      run: "fm",
      outputs: ["m"],
    });
    const refFM = step.dependsOn(fd)(fm);
    const outPreMerge = stepsYaml([
      step.if(x.and(notOk).and(fb.outputs.b.equals("1")))(fa),
      step.if(x.and(ok)).dependsOn(fm)(fb),
      step.if(x.and(ok).and(refFM.outputs.m.equals("1")))(fb),
      step.if(x.and(notOk))(fm),
      step.if(always.and(x).and(u.outputs.u.equals("1")))(fm),
      step.if(w.and(ok))(fc),
      step.if(w.and(ok).and(fa.outputs.a.equals("1")))(fc),
      step.if(x.and(notOk))(fc),
      step.if(w.and(notOk).and(fc.outputs.c.equals("1")))(fd),
    ]);
    assertEquals(outPreMerge.includes("- name: SR_U\n"), false);
    assertEquals(outPreMerge.includes("steps.sr_fd.outputs.d"), false);
    assertEquals(
      outPreMerge.indexOf("- name: SR_FB\n") <
          outPreMerge.indexOf("- name: SR_FA\n") &&
        outPreMerge.indexOf("- name: SR_FC\n") <
          outPreMerge.indexOf("- name: SR_FD\n"),
      true,
    );

    // 2d. `always() && x` on `fb2` absorbs both `x && ok && fd.d` and
    //     `x && !ok && z && fd.d`, dropping `fd.d` cleanly
    const refFB = step.dependsOn(
      fb2,
      step.if(z.and(fd.outputs.d.equals("1")))(fb2),
    )(fb);
    const outNoPhantom = stepsYaml([
      step.if(x.and(notOk).and(refFB.outputs.b.equals("1")))(fa),
      step.if(z)(fb2),
      step.if(x.and(ok))(fb2),
      step.if(x.and(ok).and(fd.outputs.d.equals("1")))(fb2),
      step.if(w.and(ok))(fc),
      step.if(w.and(ok).and(fa.outputs.a.equals("1")))(fc),
      step.if(x.and(notOk))(fc),
      step.if(w.and(notOk).and(fc.outputs.c.equals("1")))(fd),
    ]);
    assertEquals(outNoPhantom.includes("steps.sr_fd.outputs.d"), false);
    assertEquals(
      outNoPhantom.indexOf("- name: SR_FC\n") <
        outNoPhantom.indexOf("- name: SR_FD\n"),
      true,
    );

    // 2e. complement merge across pre-existing `sim.propagatedOf(step)` (`y`
    //     from `q`) and incoming `!y` from `refB` unlocks `mGate.config.if`
    //     (`y || z`) and resurrects `n -> d`, both when `mGate -> n` is already
    //     in `simEntry.deps` and when attached dynamically via `extraDeps`
    {
      const sa = step({ id: "sr_sa", name: "SR_SA", run: "a", outputs: ["a"] });
      const sd = step({ id: "sr_sd", name: "SR_SD", run: "d", outputs: ["d"] });
      const sb = step({ id: "sr_sb", name: "SR_SB", run: "b", outputs: ["b"] });
      const sn = step({ id: "sr_sn", name: "SR_SN", run: "n" });
      const mGate = step({
        id: "sr_smg",
        name: "SR_SMG",
        if: y.or(z),
        run: "mg",
        outputs: ["m"],
      });
      const refMGate = step.dependsOn(sn)(mGate);
      const qWithDep = step({
        id: "sr_sq1",
        name: "SR_SQ1",
        if: y.and(refMGate.outputs.m.equals("1")),
        run: "q",
      });
      const qPlain = step({
        id: "sr_sq2",
        name: "SR_SQ2",
        if: y.and(mGate.outputs.m.equals("1")),
        run: "q",
      });
      const refSB = step.dependsOn(step.if(y.not())(refMGate))(sb);
      for (const qStep of [qWithDep, qPlain]) {
        const items = [
          step.if(refSB.outputs.b.equals("1"))(sa),
          step.if(sa.outputs.a.equals("1"))(sd),
          qStep,
          step.if(p)(sn),
          step.if(y.and(failure))(sn),
          step.if(z.and(failure))(sn),
          step.if(p.and(failure).and(sd.outputs.d.equals("1")))(sn),
        ];
        for (const list of [items, [...items].reverse()]) {
          assertThrows(
            () => stepsYaml(list),
            Error,
            "Cycle detected in step ordering",
          );
        }
      }

      // factoring parity (`mergeIncomingBranches` mirrors `forwardStep`):
      // unfactored -> factored (`ca && cb` + `ca && cc` -> `ca && (cb || cc)`)
      // and factored -> unfactored (`[ca && cb, ca && cc]` + `cd` -> `ca && cb`)
      const ca = expr("matrix.ca").equals("1");
      const cb = expr("matrix.cb").equals("1");
      const cc = expr("matrix.cc").equals("1");
      const cd = expr("matrix.cd").equals("1");
      {
        const fa1 = step({
          id: "sr_fa1",
          name: "SR_FA1",
          run: "a",
          outputs: ["a"],
        });
        const fd1 = step({
          id: "sr_fd1",
          name: "SR_FD1",
          run: "d",
          outputs: ["d"],
        });
        const fb1 = step({
          id: "sr_fb1",
          name: "SR_FB1",
          run: "b",
          outputs: ["b"],
        });
        const fn1 = step({ id: "sr_fn1", name: "SR_FN1", run: "n" });
        const fm1 = step({
          id: "sr_fm1",
          name: "SR_FM1",
          run: "m",
          outputs: ["m"],
        });
        const fq1 = step({
          id: "sr_fq1",
          name: "SR_FQ1",
          if: ca.and(cb).and(fm1.outputs.m.equals("1")),
          run: "q",
        });
        const refFB1 = step.dependsOn(step.if(ca.and(cc))(fm1))(fb1);
        const items = [
          step.if(refFB1.outputs.b.equals("1"))(fa1),
          step.if(fa1.outputs.a.equals("1"))(fd1),
          fq1,
          step.if(k).dependsOn(fn1)(fm1),
          step.if(p)(fn1),
          step.if(ca.and(cb.or(cc).not()))(fn1),
          step.if(ca.and(failure))(fn1),
          step.if(p.and(failure).and(fd1.outputs.d.equals("1")))(fn1),
        ];
        for (const list of [items, [...items].reverse()]) {
          assertThrows(
            () => stepsYaml(list),
            Error,
            "Cycle detected in step ordering",
          );
        }
      }
      {
        const fa2 = step({
          id: "sr_fa2",
          name: "SR_FA2",
          run: "a",
          outputs: ["a"],
        });
        const fd2 = step({
          id: "sr_fd2",
          name: "SR_FD2",
          run: "d",
          outputs: ["d"],
        });
        const fb2 = step({
          id: "sr_fb2",
          name: "SR_FB2",
          run: "b",
          outputs: ["b"],
        });
        const fn2 = step({ id: "sr_fn2", name: "SR_FN2", run: "n" });
        const fm2 = step({
          id: "sr_fm2",
          name: "SR_FM2",
          run: "m",
          outputs: ["m"],
        });
        const fq2a = step({
          id: "sr_fq2a",
          name: "SR_FQ2A",
          if: ca.and(cb).and(fm2.outputs.m.equals("1")),
          run: "qa",
        });
        const fq2b = step({
          id: "sr_fq2b",
          name: "SR_FQ2B",
          if: ca.and(cc).and(fm2.outputs.m.equals("1")),
          run: "qb",
        });
        const refFB2 = step.dependsOn(step.if(cd)(fm2))(fb2);
        const items = [
          step.if(refFB2.outputs.b.equals("1"))(fa2),
          step.if(fa2.outputs.a.equals("1"))(fd2),
          fq2a,
          fq2b,
          step.if(k).dependsOn(fn2)(fm2),
          step.if(p)(fn2),
          step.if(ca.not().and(cb))(fn2),
          step.if(cb.and(failure))(fn2),
          step.if(p.and(failure).and(fd2.outputs.d.equals("1")))(fn2),
        ];
        for (const list of [items, [...items].reverse()]) {
          assertThrows(
            () => stepsYaml(list),
            Error,
            "Cycle detected in step ordering",
          );
        }
      }

      // non-vacuous acyclic controls hung off an in-SCC phantom-cycle scaffold
      // (`d -> sd -> r -> m -> d`, triggered if stale `sa -> sb` is not
      // excluded), plus their positive counterpart proving the scaffold throws
      // whenever `canReachInSim` returns true
      const qCond = expr("matrix.q").equals("1");
      const vCond = expr("matrix.v").equals("1");
      const u1 = expr("matrix.u1").equals("1");
      const u2 = expr("matrix.u2").equals("1");
      const buildControlItems = (
        idPrefix: string,
        mode: "positive" | "noMerge" | "uncond",
      ) => {
        const cSa = step({
          id: `${idPrefix}_sa`,
          name: "SR_CSA",
          run: "a",
          outputs: ["a"],
        });
        const cSb = step({
          id: `${idPrefix}_sb`,
          name: "SR_CSB",
          run: "b",
          outputs: ["b"],
        });
        const cSd = step({
          id: `${idPrefix}_sd`,
          name: "SR_CSD",
          run: "sd",
          outputs: ["d"],
        });
        const cSq = step({
          id: `${idPrefix}_sq`,
          name: "SR_CSQ",
          run: "sq",
          outputs: ["q"],
        });
        const cD = step({ id: `${idPrefix}_d`, name: "SR_CD", run: "d" });
        const cM = step({
          id: `${idPrefix}_m`,
          name: "SR_CM",
          run: "m",
          outputs: ["m"],
        });
        const cR = step({
          id: `${idPrefix}_r`,
          name: "SR_CR",
          if: u2.and(cM.outputs.m.equals("1")),
          run: "r",
          outputs: ["r"],
        });
        const cSn = step({ id: `${idPrefix}_sn`, name: "SR_CSN", run: "sn" });
        const cMg = step({
          id: `${idPrefix}_mg`,
          name: "SR_CMG",
          if: y.or(z),
          run: "mg",
          outputs: ["mg"],
        });
        const cRefMg = step.dependsOn(cSn)(cMg);
        const cQ = step({
          id: `${idPrefix}_q`,
          name: "SR_CQ",
          if: y.and(cRefMg.outputs.mg.equals("1")),
          run: "q",
        });
        const cRefSb = step.dependsOn(
          step.if(mode === "noMerge" ? qCond : y.not())(cRefMg),
          step.if(w)(cD),
        )(cSb);
        return [
          step.if(cRefSb.outputs.b.equals("1"))(cSa),
          step.if(cSa.outputs.a.equals("1"))(cSq),
          step.if(cR.outputs.r.equals("1"))(cSd),
          step.if(u1).dependsOn(cD, cSn)(cM),
          step.if(x)(cD),
          step.if(w.and(failure))(cD),
          step.if(x.and(failure).and(cSd.outputs.d.equals("1")))(cD),
          mode === "uncond" ? cMg : cQ,
          step.if(p.and(k))(cSn),
          step.if(y.and(vCond.or(z)).and(failure))(cSn),
          step.if(z.and(failure))(cSn),
          step.if(p.and(k).and(failure).and(cSq.outputs.q.equals("1")))(cSn),
        ];
      };

      const posItems = buildControlItems("sr_pos", "positive");
      for (const list of [posItems, [...posItems].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }

      // separate non-status `x` on `cD` and `p && k` on `cSn` do not borrow
      // `failure()`, so both controls detect genuine cycles
      for (
        const [prefix, mode] of [
          ["sr_nm", "noMerge"],
          ["sr_um", "uncond"],
        ] as const
      ) {
        const items = buildControlItems(prefix, mode);
        for (const list of [items, [...items].reverse()]) {
          assertThrows(
            () => stepsYaml(list),
            Error,
            "Cycle detected in step ordering",
          );
        }
      }

      // separate non-status `x` on `sD` does not borrow `failure()` from
      // `w && failure()`, so `x && failure() && sSd.d` stays live and throws
      {
        const sSa = step({
          id: "sr_sha",
          name: "SR_SHA",
          run: "a",
          outputs: ["a"],
        });
        const sSb = step({
          id: "sr_shb",
          name: "SR_SHB",
          run: "b",
          outputs: ["b"],
        });
        const sSd = step({
          id: "sr_shd",
          name: "SR_SHD",
          run: "sd",
          outputs: ["d"],
        });
        const sSq = step({
          id: "sr_shq",
          name: "SR_SHQ",
          run: "sq",
          outputs: ["q"],
        });
        const sD = step({ id: "sr_shx", name: "SR_SHX", run: "d" });
        const sM = step({
          id: "sr_shm",
          name: "SR_SHM",
          run: "m",
          outputs: ["m"],
        });
        const sR = step({
          id: "sr_shr",
          name: "SR_SHR",
          if: y.and(sM.outputs.m.equals("1")),
          run: "r",
          outputs: ["r"],
        });
        const sRefM = step.dependsOn(step.if(sSq.outputs.q.equals("1"))(sD))(
          sM,
        );
        const sRefSb = step.dependsOn(step.if(x)(sRefM), step.if(w)(sD))(sSb);
        const items = [
          step.if(sRefSb.outputs.b.equals("1"))(sSa),
          step.if(sSa.outputs.a.equals("1"))(sSq),
          step.if(sR.outputs.r.equals("1"))(sSd),
          step.if(z).dependsOn(sD)(sM),
          step.if(x)(sD),
          step.if(w.and(failure))(sD),
          step.if(x.and(failure).and(sSd.outputs.d.equals("1")))(sD),
        ];
        for (const list of [items, [...items].reverse()]) {
          assertThrows(
            () => stepsYaml(list),
            Error,
            "Cycle detected in step ordering",
          );
        }
      }
    }
  }
});

Deno.test("findOrCover absorbs nested and multi-disjunct OR-in-AND branches while preserving status checks and sources", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const failure = conditions.status.failure();

  // 1. depth-2 nested disjunction ((z || ((x || y) && k)) && b.b) absorbed by x || y || z
  {
    const b = step({ id: "foc_b", name: "FOC_B", run: "b", outputs: ["b"] });
    const d = step({ id: "foc_d", name: "FOC_D", run: "d" });
    const out = stepsYaml([
      step.if(x)(d),
      step.if(y)(d),
      step.if(z)(d),
      step.if(z.or(x.or(y).and(k)).and(b.outputs.b.equals("1")))(d),
    ]);
    assertEquals(out.includes("- name: FOC_B\n"), false);
    assertStringIncludes(
      out,
      "if: matrix.x == '1' || matrix.y == '1' || matrix.z == '1'",
    );
  }

  // 2. multi-disjunct conjunction (x || y) && (p || q) && b.b absorbed by x && p, x && q, y
  {
    const b = step({ id: "foc_b2", name: "FOC_B2", run: "b", outputs: ["b"] });
    const d = step({ id: "foc_d2", name: "FOC_D2", run: "d" });
    const out = stepsYaml([
      step.if(x.and(p))(d),
      step.if(x.and(q))(d),
      step.if(y)(d),
      step.if(x.or(y).and(p.or(q)).and(b.outputs.b.equals("1")))(d),
    ]);
    assertEquals(out.includes("- name: FOC_B2\n"), false);
    assertStringIncludes(
      out,
      "if: (matrix.x == '1' && matrix.p == '1') || (matrix.x == '1' && matrix.q == '1') || matrix.y == '1'",
    );
  }

  // 3. status-check preservation across nested disjunctions (with plain sibling
  //    present so pass1 drops status checks and forces preserveStatusChecks = true)
  {
    const b = step({ id: "foc_b3", name: "FOC_B3", run: "b", outputs: ["b"] });
    const d = step({ id: "foc_d3", name: "FOC_D3", run: "d" });

    // no covering sibling carries a status check: failure() must stay
    const kept = stepsYaml([
      step.if(x)(d),
      step.if(y)(d),
      step.if(z)(d),
      step.if(z.or(x.or(y).and(failure)).and(b.outputs.b.equals("1")))(d),
    ]);
    assertEquals(kept.includes("failure()"), true);
    assertEquals(kept.includes("- name: FOC_B3\n"), true);

    // explicit status covers (`always() && z`, `always() && x`, `y && failure()`)
    // absorb the nested disjunction while separate non-status encounters keep b live
    const always = conditions.status.always();
    const dropped = stepsYaml([
      step.if(always.and(x))(d),
      step.if(y)(d),
      step.if(y.and(failure))(d),
      step.if(always.and(z))(d),
      step.if(z.or(x.or(y).and(failure)).and(b.outputs.b.equals("1")))(d),
    ]);
    assertEquals(dropped.includes("- name: FOC_B3\n"), false);
    assertEquals(dropped.includes("failure()"), true);

    const separateKept = stepsYaml([
      step.if(x)(d),
      step.if(y)(d),
      step.if(y.and(failure))(d),
      step.if(z)(d),
      step.if(z.or(x.or(y).and(failure)).and(b.outputs.b.equals("1")))(d),
    ]);
    assertEquals(separateKept.includes("- name: FOC_B3\n"), true);
    assertEquals(separateKept.includes("failure()"), true);

    // deeper branch supplies the status-check cover across nested disjunctions
    const deepStatus = stepsYaml([
      step.if(z.and(failure))(d),
      step.if(x.and(failure))(d),
      step.if(q)(d),
      step.if(q.and(failure))(d),
      step.if(z.or(p.or(q).and(x)).and(failure).and(b.outputs.b.equals("1")))(
        d,
      ),
    ]);
    assertEquals(deepStatus.includes("- name: FOC_B3\n"), false);
    assertEquals(deepStatus.includes("failure()"), true);

    // fallback path across `(x || y) && (p || q) && failure() && b.b`
    const fallbackStatus = stepsYaml([
      step.if(x.and(failure))(d),
      step.if(y.and(failure))(d),
      step.if(p)(d),
      step.if(q)(d),
      step.if(x.or(y).and(p).and(failure))(d),
      step.if(x.or(y).and(p.or(q)).and(failure).and(b.outputs.b.equals("1")))(
        d,
      ),
    ]);
    assertEquals(fallbackStatus.includes("- name: FOC_B3\n"), false);
    assertEquals(fallbackStatus.includes("failure()"), true);

    // deferred statusSub across `bigAnd4 && (p || ((q || r) && k)) && failure() && b.b`
    const r = expr("matrix.r").equals("1");
    let bigAnd4 = expr("matrix.p0").equals("1").or(
      expr("matrix.q0").equals("1"),
    );
    for (let i = 1; i < 4; i++) {
      bigAnd4 = bigAnd4.and(
        expr(`matrix.p${i}`).equals("1").or(expr(`matrix.q${i}`).equals("1")),
      );
    }
    const deferredStatus = stepsYaml([
      step.if(bigAnd4.and(p).and(failure))(d),
      step.if(bigAnd4.and(q).and(failure))(d),
      step.if(bigAnd4.and(r))(d),
      step.if(bigAnd4.and(r).and(failure))(d),
      step.if(
        bigAnd4.and(p.or(q.or(r).and(k))).and(failure).and(
          b.outputs.b.equals("1"),
        ),
      )(d),
    ]);
    assertEquals(deferredStatus.includes("- name: FOC_B3\n"), false);
    assertEquals(deferredStatus.includes("failure()"), true);

    // direct covers skipped during deeper statusSub expansion (depth 1) and
    // non-status strict-subset covers at root (depth 0) still inherit sources
    const p1 = step({
      id: "foc_p1",
      name: "FOC_P1",
      run: "p1",
      outputs: ["p"],
    });
    const untypedP1 = expr("steps.foc_p1.outputs.p").equals("1");
    const outDirectDepth1 = stepsYaml([
      step.if(z.and(failure))(d),
      step.if(untypedP1.or(q).and(failure))(d),
      step.if(x.and(failure))(d),
      step.if(q)(d),
      step.if(q.and(failure))(d),
      step.if(
        z.or(p1.outputs.p.equals("1").or(q).and(x)).and(failure).and(
          b.outputs.b.equals("1"),
        ),
      )(d),
    ]);
    assertEquals(outDirectDepth1.includes("- name: FOC_B3\n"), false);
    assertEquals(outDirectDepth1.includes("failure()"), true);
    assertEquals(outDirectDepth1.includes("- name: FOC_P1\n"), true);
    assertEquals(
      outDirectDepth1.indexOf("- name: FOC_P1\n") <
        outDirectDepth1.indexOf("- name: FOC_D3\n"),
      true,
    );

    const p0 = step({
      id: "foc_p0",
      name: "FOC_P0",
      run: "p0",
      outputs: ["p"],
    });
    const untypedP0 = expr("steps.foc_p0.outputs.p").equals("1");
    const outDirectDepth0 = stepsYaml([
      step.if(untypedP0.or(q).and(failure))(d),
      step.if(x.and(failure))(d),
      step.if(q)(d),
      step.if(q.and(failure))(d),
      step.if(
        p0.outputs.p.equals("1").or(q).and(x).and(failure).and(
          b.outputs.b.equals("1"),
        ),
      )(d),
    ]);
    assertEquals(outDirectDepth0.includes("- name: FOC_B3\n"), false);
    assertEquals(outDirectDepth0.includes("failure()"), true);
    assertEquals(outDirectDepth0.includes("- name: FOC_P0\n"), true);
    assertEquals(
      outDirectDepth0.indexOf("- name: FOC_P0\n") <
        outDirectDepth0.indexOf("- name: FOC_D3\n"),
      true,
    );
  }

  // 4. depth-2 source propagation carries StepRef sources onto covering siblings
  //    (including across duplicate disjuncts), while wrapper-only sources on an
  //    inner disjunct block dropping it
  {
    const extra = step({ id: "foc_ex", name: "FOC_EX", run: "ex" });
    const s1 = step({
      id: "foc_s1",
      name: "FOC_S1",
      run: "s1",
      outputs: ["v"],
    });
    const s1Ref = step.dependsOn(extra)(s1);
    const b = step({ id: "foc_b4", name: "FOC_B4", run: "b", outputs: ["b"] });
    const d = step({ id: "foc_d4", name: "FOC_D4", run: "d" });
    const out = stepsYaml([
      step.if(s1.outputs.v.equals("1"))(d),
      step.if(y)(d),
      step.if(z)(d),
      step.if(
        z.or(s1Ref.outputs.v.equals("1").or(y).and(k)).and(
          b.outputs.b.equals("1"),
        ),
      )(d),
    ]);
    assertEquals(out.includes("- name: FOC_B4\n"), false);
    assertEquals(out.includes("- name: FOC_EX\n"), true);
    assertEquals(
      out.indexOf("- name: FOC_EX\n") < out.indexOf("- name: FOC_S1\n") &&
        out.indexOf("- name: FOC_S1\n") < out.indexOf("- name: FOC_D4\n"),
      true,
    );

    // duplicate disjunct `(s1.v || y)` where outer copy is plain and inner copy
    // carries `s1Ref`'s dependency `extra`
    const outDupDisjunct = stepsYaml([
      step.if(z)(d),
      step.if(s1.outputs.v.equals("1").and(k))(d),
      step.if(y.and(k))(d),
      step.if(
        z.or(s1Ref.outputs.v.equals("1").or(y).and(k)).and(
          s1.outputs.v.equals("1").or(y),
        ),
      )(d),
    ]);
    assertEquals(outDupDisjunct.includes("- name: FOC_EX\n"), true);
    assertEquals(
      outDupDisjunct.indexOf("- name: FOC_EX\n") <
          outDupDisjunct.indexOf("- name: FOC_S1\n") &&
        outDupDisjunct.indexOf("- name: FOC_S1\n") <
          outDupDisjunct.indexOf("- name: FOC_D4\n"),
      true,
    );

    const wrappedInner = x.or(y)[internal.withSources](new Set([extra]));
    const outWrapped = stepsYaml([
      step.if(x)(d),
      step.if(y)(d),
      step.if(z)(d),
      step.if(z.or(wrappedInner.and(k)).and(b.outputs.b.equals("1")))(d),
    ]);
    assertEquals(outWrapped.includes("- name: FOC_EX\n"), true);
    assertEquals(outWrapped.includes("- name: FOC_B4\n"), true);
  }

  // 5. acyclic composite diamonds producing depth-2 nested disjunctions resolve
  //    cleanly without false cycles
  {
    const a = step({ id: "foc_a", name: "FOC_A", run: "a", outputs: ["a"] });
    const b = step({
      id: "foc_b5",
      name: "FOC_B5",
      if: a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "foc_d5", name: "FOC_D5", run: "d", outputs: ["d"] });
    const e = step({
      id: "foc_e",
      name: "FOC_E",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const r1 = step({ id: "foc_r1", name: "FOC_R1", run: "r1" });
    const r2 = step({ id: "foc_r2", name: "FOC_R2", run: "r2" });
    const a2 = step({
      id: "foc_a2",
      name: "FOC_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const e2 = step({
      id: "foc_e2",
      name: "FOC_E2",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c2 = step({
      id: "foc_c2",
      name: "FOC_C2",
      if: dRef.outputs.d.equals("1"),
      run: "c2",
    });

    for (
      const list of [
        [
          step.dependsOn(
            step.if(k.and(b.outputs.b.equals("1")))(d),
            step.dependsOn(e)(a),
          )(step.if(x)(r1), step.if(y)(r2)),
          step.if(z).dependsOn(c2, e2)(a2),
        ],
        [
          step.dependsOn(
            step.if(x.not().and(b.outputs.b.equals("1")))(d),
            step.dependsOn(e)(a),
          )(step.if(x)(a2), step.if(y)(r2)),
          step.if(z).dependsOn(c2, e2)(a2),
        ],
      ]
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: FOC_B5\n"), false);
      assertEquals(out.includes("steps.foc_b5.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: FOC_D5\n") < out.indexOf("- name: FOC_E\n") &&
          out.indexOf("- name: FOC_E\n") < out.indexOf("- name: FOC_A\n"),
        true,
      );
    }
  }
});

Deno.test("shared external and in-scope diamond roots absorb preserved edges without hiding genuine cycles", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const pCond = expr("matrix.p").equals("1");
  const u1 = expr("matrix.u1").equals("1");
  const u2 = expr("matrix.u2").equals("1");
  const failure = conditions.status.failure();

  const a = step({ id: "esr_a", name: "ESR_A", run: "a", outputs: ["a"] });
  const a2 = step({ id: "esr_a2", name: "ESR_A2", run: "a2", outputs: ["a2"] });
  const a3 = step({ id: "esr_a3", name: "ESR_A3", run: "a3", outputs: ["a3"] });
  const b = step({
    id: "esr_b",
    name: "ESR_B",
    if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
    run: "b",
    outputs: ["b"],
  });
  const b3 = step({
    id: "esr_b3",
    name: "ESR_B3",
    if: a.outputs.a.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(a3.outputs.a3.equals("1")),
    run: "b3",
    outputs: ["b"],
  });
  const d = step({ id: "esr_d", name: "ESR_D", run: "d", outputs: ["d"] });
  const e = step({
    id: "esr_e",
    name: "ESR_E",
    if: d.outputs.d.equals("1"),
    run: "e",
  });
  const e2 = step({
    id: "esr_e2",
    name: "ESR_E2",
    if: d.outputs.d.equals("1"),
    run: "e2",
  });
  const r = step({ id: "esr_r", name: "ESR_R", run: "r" });
  const r2 = step({ id: "esr_r2", name: "ESR_R2", run: "r2" });
  const r3 = step({ id: "esr_r3", name: "ESR_R3", run: "r3" });
  const r4 = step({ id: "esr_r4", name: "ESR_R4", run: "r4" });
  const dRef = step.if(b.outputs.b.equals("1"))(d);
  const c2 = step({
    id: "esr_c2",
    name: "ESR_C2",
    if: dRef.outputs.d.equals("1"),
    run: "c2",
  });
  const dRef3 = step.if(b3.outputs.b.equals("1"))(d);
  const c3 = step({
    id: "esr_c3",
    name: "ESR_C3",
    if: dRef3.outputs.d.equals("1"),
    run: "c3",
  });
  const dRefSplit = step.if(x.and(b3.outputs.b.equals("1")))(d);
  const cSplit = step({
    id: "esr_cs",
    name: "ESR_CS",
    if: dRefSplit.outputs.d.equals("1"),
    run: "cs",
  });
  const dRefConj = step.if(
    pCond.and(failure).and(b3.outputs.b.equals("1")),
  )(d);
  const rIn = step({
    id: "esr_rin",
    name: "ESR_RIN",
    run: "rin",
    outputs: ["r"],
  });
  const bIn = step({
    id: "esr_bin",
    name: "ESR_BIN",
    if: rIn.outputs.r.equals("1")
      .and(a.outputs.a.equals("1"))
      .and(a2.outputs.a2.equals("1")),
    run: "bin",
    outputs: ["b"],
  });
  const rOut = step({
    id: "esr_rout",
    name: "ESR_ROUT",
    run: "rout",
    outputs: ["r"],
  });
  const qWiden = step({
    id: "esr_qw",
    name: "ESR_QW",
    if: x.and(rOut.outputs.r.equals("1")),
    run: "qw",
  });

  // acyclic shared-root diamonds:
  // 1. unconditional and conditional external root `r` sharing `a2` + `a -> e`
  // 2. Phase-2 `StepRef.if` `c2` under `a2`
  // 3. in-scope shared root `rIn` whose sibling arm `a` is hit directly by `bIn`
  // 4. external `qWiden -> rOut` widening into both arms
  // 5. two external diamonds sharing `a2 -> c3` under distinct conditions `x` and `y`
  // 6. split multi-root external diamond (`x && k` + `x && !k`), including with
  //    a bare Phase-1 `a2` listing that does not attach `cSplit`
  // 7. direct external diamond on `d` paired with an in-scope shared-root
  //    diamond (`skipFromDirectToExprs`)
  // 8. conjunctive multi-root status resurrection (`necessary.length >= 2`)
  const acyclicCases: { items: StepLike[]; dropped: string; bId: string }[] = [
    {
      items: [
        step.dependsOn(
          a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
          a.dependsOn(e),
        )(r),
      ],
      dropped: "ESR_B",
      bId: "esr_b",
    },
    {
      items: [
        step.if(x).dependsOn(
          a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
          a.dependsOn(e),
        )(r),
      ],
      dropped: "ESR_B",
      bId: "esr_b",
    },
    {
      items: [
        step.if(x).dependsOn(a2.dependsOn(c2), a.dependsOn(e))(r),
      ],
      dropped: "ESR_B",
      bId: "esr_b",
    },
    {
      items: [
        step.dependsOn(
          a2.dependsOn(step.if(bIn.outputs.b.equals("1"))(d)),
          a.dependsOn(e),
        )(rIn),
      ],
      dropped: "ESR_BIN",
      bId: "esr_bin",
    },
    {
      items: [
        qWiden,
        step.if(y).dependsOn(
          a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
          a.dependsOn(e),
        )(rOut),
      ],
      dropped: "ESR_B",
      bId: "esr_b",
    },
    {
      items: [
        step.if(x).dependsOn(a2.dependsOn(c3), a.dependsOn(e))(r),
        step.if(y).dependsOn(a2.dependsOn(c3), a3.dependsOn(e2))(r2),
      ],
      dropped: "ESR_B3",
      bId: "esr_b3",
    },
    {
      items: [
        step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r),
        step.if(x.and(k.not())).dependsOn(
          a2.dependsOn(cSplit),
          a3.dependsOn(e2),
        )(r2),
      ],
      dropped: "ESR_B3",
      bId: "esr_b3",
    },
    {
      items: [
        step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r),
        step.if(x.and(k.not())).dependsOn(
          a2.dependsOn(cSplit),
          a3.dependsOn(e2),
        )(r2),
        step.if(x.and(k)).dependsOn(a2)(r3),
      ],
      dropped: "ESR_B3",
      bId: "esr_b3",
    },
    {
      items: [
        step.if(x).dependsOn(
          a2.dependsOn(step.if(b3.outputs.b.equals("1"))(d)),
          a.dependsOn(e),
        )(r),
        step.if(y).dependsOn(
          step.if(b3.outputs.b.equals("1"))(d),
          a3.dependsOn(e2),
        )(r2),
      ],
      dropped: "ESR_B3",
      bId: "esr_b3",
    },
  ];
  for (const { items, dropped, bId } of acyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${dropped}\n`), false);
      assertEquals(out.includes(`steps.${bId}.outputs.b`), false);
      assertEquals(
        out.indexOf("- name: ESR_D\n") < out.indexOf("- name: ESR_E\n") &&
          out.indexOf("- name: ESR_E\n") < out.indexOf("- name: ESR_A\n"),
        true,
      );
    }
  }

  // independent direct-leaf `pCond && failure() && dRefConj.d` is live on `a2`
  // without `r`/`r2` because bare `pCond` only covers `success() && pCond`
  for (
    const list of [
      [
        step.if(pCond)(a2),
        step.if(u1.and(failure))(a2),
        step.if(u2.and(failure))(a2),
        step.if(pCond.and(failure).and(dRefConj.outputs.d.equals("1")))(a2),
        step.dependsOn(
          step.if(u1)(a2),
          step.if(pCond.and(k).and(failure))(a.dependsOn(e)),
        )(r),
        step.dependsOn(
          step.if(u2)(a2),
          step.if(pCond.and(k.not()).and(failure))(a3.dependsOn(e2)),
        )(r2),
      ],
      [
        step.dependsOn(
          step.if(u2)(a2),
          step.if(pCond.and(k.not()).and(failure))(a3.dependsOn(e2)),
        )(r2),
        step.dependsOn(
          step.if(u1)(a2),
          step.if(pCond.and(k).and(failure))(a.dependsOn(e)),
        )(r),
        step.if(pCond.and(failure).and(dRefConj.outputs.d.equals("1")))(a2),
        step.if(u2.and(failure))(a2),
        step.if(u1.and(failure))(a2),
        step.if(pCond)(a2),
      ],
    ]
  ) {
    assertThrows(
      () => stepsYaml(list),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // cyclic counterparts that must continue throwing:
  // independent external roots, shared root paired with an independent injector
  // on `a2` or `c2`, mismatched conditions under the same root, absorbing arm
  // hidden behind `blockedTargets` (`b`), split diamond plus an unabsorbed
  // third root or Phase-2 widening (`q3`), separate `a2 -> c2` vs `a2 + a -> e`
  // roots, cycle member `w` absorbing `rBad` through `sender` (`a2Ref`),
  // disjunctive multi-root `allPropRoots` / `allRoots` bundling `rAbsorb`, and
  // conjunctive resurrection missing one absorbing arm
  const a2RefD = step.dependsOn(d)(a2);
  const wSpoiler = step({
    id: "esr_w",
    name: "ESR_W",
    if: a2RefD.outputs.a2.equals("1"),
    run: "w",
    outputs: ["w"],
  });
  const bW = step({
    id: "esr_bw",
    name: "ESR_BW",
    if: a.outputs.a.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(wSpoiler.outputs.w.equals("1")),
    run: "bw",
    outputs: ["b"],
  });
  const qBorrow = step({
    id: "esr_qb3",
    name: "ESR_QB3",
    if: x.and(k).and(a2.outputs.a2.equals("1")),
    run: "qb3",
  });
  const cX = step({
    id: "esr_cx",
    name: "ESR_CX",
    if: x.and(dRef.outputs.d.equals("1")),
    run: "cx",
  });
  const cX3 = step({
    id: "esr_cx3",
    name: "ESR_CX3",
    if: x.and(dRef3.outputs.d.equals("1")),
    run: "cx3",
  });
  const a2RefX = step.dependsOn(step.if(x.and(b.outputs.b.equals("1")))(d))(a2);
  const pMid = step({
    id: "esr_pm",
    name: "ESR_PM",
    if: a2RefX.outputs.a2.equals("1"),
    run: "pm",
  });
  const z = expr("matrix.z").equals("1");
  const wInj1 = step({
    id: "esr_wi1",
    name: "ESR_WI1",
    run: "wi1",
    outputs: ["w1"],
  });
  const wInj2 = step({
    id: "esr_wi2",
    name: "ESR_WI2",
    run: "wi2",
    outputs: ["w2"],
  });
  const bW2 = step({
    id: "esr_bw2",
    name: "ESR_BW2",
    if: a.outputs.a.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(wSpoiler.outputs.w.equals("1"))
      .and(wInj1.outputs.w1.equals("1"))
      .and(wInj2.outputs.w2.equals("1"))
      .and(rIn.outputs.r.equals("1")),
    run: "bw2",
    outputs: ["b"],
  });
  const qInj1 = step({
    id: "esr_qi1",
    name: "ESR_QI1",
    if: x.and(k).and(wInj1.outputs.w1.equals("1")),
    run: "qi1",
  });
  const qInj2 = step({
    id: "esr_qi2",
    name: "ESR_QI2",
    if: x.and(k.not()).and(wInj2.outputs.w2.equals("1")),
    run: "qi2",
  });
  const uAbs = step({
    id: "esr_ua",
    name: "ESR_UA",
    run: "ua",
    outputs: ["u"],
  });
  const b4 = step({
    id: "esr_b4",
    name: "ESR_B4",
    if: a.outputs.a.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(a3.outputs.a3.equals("1"))
      .and(uAbs.outputs.u.equals("1")),
    run: "b4",
    outputs: ["b"],
  });
  const cSplit4 = step({
    id: "esr_cs4",
    name: "ESR_CS4",
    if: step.if(x.and(b4.outputs.b.equals("1")))(d).outputs.d.equals("1"),
    run: "cs4",
  });
  const cY3 = step({
    id: "esr_cy3",
    name: "ESR_CY3",
    if: y.and(dRef3.outputs.d.equals("1")),
    run: "cy3",
  });
  const qWiden1 = step({
    id: "esr_qw1",
    name: "ESR_QW1",
    if: x.and(k).and(rOut.outputs.r.equals("1")),
    run: "qw1",
  });
  const qWiden2 = step({
    id: "esr_qw2",
    name: "ESR_QW2",
    if: x.and(k.not()).and(rOut.outputs.r.equals("1")),
    run: "qw2",
  });
  const qAbsZ = step({
    id: "esr_qaz",
    name: "ESR_QAZ",
    if: z.and(rOut.outputs.r.equals("1")),
    run: "qaz",
  });
  const a2RefConj = step.dependsOn(
    step.if(pCond.and(failure).and(b.outputs.b.equals("1")))(d),
  )(a2);
  const pConj = step({ id: "esr_pc", name: "ESR_PC", run: "pc" });
  const uDual = step({
    id: "esr_ud",
    name: "ESR_UD",
    run: "ud",
    outputs: ["ud"],
  });
  const bU = step({
    id: "esr_bu",
    name: "ESR_BU",
    if: a.outputs.a.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(uDual.outputs.ud.equals("1")),
    run: "bu",
    outputs: ["b"],
  });
  const a2RefU = step.dependsOn(step.if(bU.outputs.b.equals("1"))(d))(a2);
  const aRefE = step.dependsOn(e)(a);
  const uAbs2 = step({
    id: "esr_ua2",
    name: "ESR_UA2",
    if: x.and(k.not().or(aRefE.outputs.a.equals("1"))),
    run: "ua2",
    outputs: ["u"],
  });
  const b4b = step({
    id: "esr_b4b",
    name: "ESR_B4B",
    if: a.outputs.a.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(a3.outputs.a3.equals("1"))
      .and(uAbs2.outputs.u.equals("1")),
    run: "b4b",
    outputs: ["b"],
  });
  const cSplit4b = step({
    id: "esr_cs4b",
    name: "ESR_CS4B",
    if: step.if(x.and(b4b.outputs.b.equals("1")))(d).outputs.d.equals("1"),
    run: "cs4b",
  });
  const cyclicCases: StepLike[][] = [
    [
      step.if(x).dependsOn(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(
        r2,
      ),
      step.if(x).dependsOn(a.dependsOn(e))(r),
    ],
    [
      step.if(x).dependsOn(
        a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
        a.dependsOn(e),
      )(r),
      step.if(x).dependsOn(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(
        r2,
      ),
    ],
    [
      step.if(x).dependsOn(a2.dependsOn(c2), a.dependsOn(e))(r),
      step.if(x)(c2),
    ],
    [
      step.dependsOn(
        step.if(x)(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d))),
        step.if(y)(a.dependsOn(e)),
      )(r),
    ],
    [
      step.if(x).dependsOn(
        a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
        a.dependsOn(e),
      )(r),
      step.dependsOn(
        step.if(x)(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d))),
        step.if(y)(a.dependsOn(e)),
      )(r2),
    ],
    [
      step.dependsOn(
        a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
        b.dependsOn(a.dependsOn(e)),
      )(r),
    ],
    [
      step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit),
        a3.dependsOn(e2),
      )(r2),
      step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit))(r3),
    ],
    [
      step.if(x).dependsOn(a2.dependsOn(c2))(r),
      step.if(x).dependsOn(a2, a.dependsOn(e))(r2),
    ],
    [
      step.if(x).dependsOn(a2.dependsOn(step.if(bW.outputs.b.equals("1"))(d)))(
        r,
      ),
      step.if(x).dependsOn(wSpoiler)(r2),
      step.if(x).dependsOn(a2, a.dependsOn(e))(r3),
    ],
    [
      qInj1,
      qInj2,
      step.if(y)(d),
      step.if(y).dependsOn(
        a2.dependsOn(step.if(bW2.outputs.b.equals("1"))(d)),
      )(wInj1),
      step.if(y).dependsOn(a2)(wInj2),
      step.if(x).dependsOn(wSpoiler)(r2),
      step.if(x).dependsOn(
        a2.dependsOn(step.if(bW2.outputs.b.equals("1"))(d)),
        a.dependsOn(e),
      )(rIn),
    ],
    [
      step.if(x).dependsOn(a2, a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit),
        a3.dependsOn(e2),
      )(r2),
      qBorrow,
    ],
    [
      step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit),
        a3.dependsOn(e2),
      )(r2),
      qBorrow,
    ],
    [
      step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r),
      step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r4),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit),
        a3.dependsOn(e2),
      )(r2),
      qBorrow,
    ],
    [
      step.if(x).dependsOn(a2, a.dependsOn(e))(r4),
      step.if(x.and(k)).dependsOn(a2.dependsOn(cSplit), a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit),
        a3.dependsOn(e2),
      )(r2),
      qBorrow,
    ],
    [
      step.if(x).dependsOn(a2, a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit4),
        a3.dependsOn(e2),
      )(r2),
      step.dependsOn(step.if(x)(a2), step.if(x.and(k))(a.dependsOn(e)))(uAbs),
      qBorrow,
    ],
    [
      qWiden,
      step.if(x.not()).dependsOn(a2)(rOut),
      step.if(x.not()).dependsOn(a2.dependsOn(cX))(r2),
      step.dependsOn(step.if(x.not())(rOut), step.if(x)(a.dependsOn(e)))(r3),
    ],
    [
      qWiden,
      step.if(x.not()).dependsOn(pMid)(rOut),
      step.dependsOn(step.if(x.not())(pMid), step.if(x)(a.dependsOn(e)))(r3),
    ],
    [
      qWiden,
      step.if(x.not()).dependsOn(a2)(rOut),
      step.dependsOn(
        step.if(x.not())(a2.dependsOn(cX3)),
        step.if(x.and(k.not()))(a3.dependsOn(e2)),
      )(r2),
      step.dependsOn(
        step.if(x.not())(rOut),
        step.if(x.and(k))(a.dependsOn(e)),
      )(r3),
    ],
    [
      qWiden,
      step.dependsOn(step.if(x)(a.dependsOn(e)))(qAbsZ),
      step.if(y).dependsOn(
        a2.dependsOn(cY3),
        step.if(y)(a3.dependsOn(e2)),
      )(rOut),
      step.if(x.not()).dependsOn(a2.dependsOn(cX3))(r2),
    ],
    [
      qWiden1,
      qWiden2,
      step.dependsOn(step.if(x)(a.dependsOn(e)))(qAbsZ),
      step.if(y).dependsOn(
        a2.dependsOn(cY3),
        step.if(y)(a3.dependsOn(e2)),
      )(rOut),
      step.if(x.not()).dependsOn(a2.dependsOn(cX3))(r2),
    ],
    [
      step.if(pCond)(pConj),
      step.if(u1.and(failure))(pConj),
      step.if(u2.and(failure))(pConj),
      step.if(pCond.and(failure).and(a2RefConj.outputs.a2.equals("1")))(pConj),
      step.if(u1).dependsOn(pConj)(r),
      step.if(u2).dependsOn(pConj)(r2),
      step.dependsOn(
        step.if(y)(pConj),
        step.if(pCond.and(failure))(a.dependsOn(e)),
      )(r3),
      step.dependsOn(
        step.if(z)(pConj),
        step.if(pCond.and(failure))(a.dependsOn(e)),
      )(r4),
    ],
    [
      step.if(pCond)(pConj),
      step.if(u1.and(failure))(pConj),
      step.if(u2.and(failure))(pConj),
      step.if(pCond.and(failure).and(a2RefConj.outputs.a2.equals("1")))(pConj),
      step.dependsOn(
        step.if(u1)(pConj),
        step.if(pCond.and(failure))(a.dependsOn(e)),
      )(r),
      step.if(u1).dependsOn(pConj)(r2),
      step.if(u2).dependsOn(pConj)(r3),
      step.dependsOn(
        step.if(u2)(pConj),
        step.if(pCond.and(failure))(a.dependsOn(e)),
      )(r4),
    ],
    [
      step.if(x).dependsOn(a2, a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit),
        a3.dependsOn(e2),
      )(r2),
      step.dependsOn(step.if(y)(a.dependsOn(e)))(qBorrow),
      step.if(x.and(k)).dependsOn(a.dependsOn(e))(r3),
    ],
    [
      step.if(x).dependsOn(
        a2.dependsOn(step.if(bU.outputs.b.equals("1"))(d)),
        a.dependsOn(e),
      )(r),
      step.if(x.and(a2RefU.outputs.a2.equals("1"))).dependsOn(
        step.if(y)(a.dependsOn(e)),
      )(uDual),
    ],
    [
      step.if(x).dependsOn(a2, a.dependsOn(e))(r),
      step.if(x.and(k.not())).dependsOn(
        a2.dependsOn(cSplit4b),
        a3.dependsOn(e2),
      )(r2),
      step.dependsOn(step.if(x)(a2))(uAbs2),
      qBorrow,
    ],
    [
      step.if(pCond)(a2),
      step.if(u1.and(failure))(a2),
      step.if(u2.and(failure))(a2),
      step.if(pCond.and(failure).and(dRefConj.outputs.d.equals("1")))(a2),
      step.dependsOn(
        step.if(u1)(a2),
        step.if(pCond.and(k).and(failure))(a.dependsOn(e)),
      )(r),
      step.dependsOn(step.if(u2)(a2))(r2),
    ],
  ];
  for (const items of cyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("causalStopNodes separates direct self Phase-1 contexts from in-scope dependsOn deliveries", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");

  const a1 = step({ id: "csp_a1", name: "CSP_A1", run: "a1", outputs: ["a1"] });
  const b = step({
    id: "csp_b",
    name: "CSP_B",
    if: a1.outputs.a1.equals("1"),
    run: "b",
    outputs: ["b"],
  });
  const d = step({ id: "csp_d", name: "CSP_D", run: "d", outputs: ["d"] });
  const dRef = step.if(b.outputs.b.equals("1"))(d);
  const c = step({
    id: "csp_c",
    name: "CSP_C",
    if: dRef.outputs.d.equals("1"),
    run: "c",
  });
  const e1 = step({
    id: "csp_e1",
    name: "CSP_E1",
    if: d.outputs.d.equals("1"),
    run: "e1",
  });
  const e2 = step({
    id: "csp_e2",
    name: "CSP_E2",
    if: d.outputs.d.equals("1"),
    run: "e2",
  });
  const e3 = step({
    id: "csp_e3",
    name: "CSP_E3",
    if: d.outputs.d.equals("1"),
    run: "e3",
  });
  const ext = step({ id: "csp_ext", name: "CSP_EXT", run: "ext" });
  const m = step({ id: "csp_m", name: "CSP_M", run: "m", outputs: ["m"] });
  const dRefBM = step.if(
    b.outputs.b.equals("1").and(m.outputs.m.equals("1")),
  )(d);
  const cBM = step({
    id: "csp_cbm",
    name: "CSP_CBM",
    if: dRefBM.outputs.d.equals("1"),
    run: "cbm",
  });
  const uBlocked = step({
    id: "csp_ub",
    name: "CSP_UB",
    if: a1.outputs.a1.equals("1"),
    run: "ub",
    outputs: ["u"],
  });
  const dRefBU = step.if(
    b.outputs.b.equals("1").and(uBlocked.outputs.u.equals("1")),
  )(d);
  const cBU = step({
    id: "csp_cbu",
    name: "CSP_CBU",
    if: dRefBU.outputs.d.equals("1"),
    run: "cbu",
  });

  // Phase-1 + Phase-2 split on intermediate `c2` (and 3-way split with `c2`'s
  // own direct listing)
  const c2 = step({ id: "csp_c2", name: "CSP_C2", run: "c2", outputs: ["c"] });
  const a2c = step({
    id: "csp_a2c",
    name: "CSP_A2C",
    if: x.and(k.not()).and(c2.outputs.c.equals("1")),
    run: "a2c",
    outputs: ["a2"],
  });
  const b2 = step({
    id: "csp_b2",
    name: "CSP_B2",
    if: a1.outputs.a1.equals("1").and(a2c.outputs.a2.equals("1")),
    run: "b2",
    outputs: ["b"],
  });
  const dRef2 = step.if(x.and(b2.outputs.b.equals("1")))(d);
  const c3 = step({
    id: "csp_c3",
    name: "CSP_C3",
    if: dRef2.outputs.d.equals("1"),
    run: "c3",
  });

  const acyclicCases: { items: StepLike[]; dropped: string; bId: string }[] = [
    // `curHasPhase1 === true`: direct listing on `c` joins with in-scope `a1`
    {
      items: [
        step.if(x.and(k)).dependsOn(c, e1)(a1),
        step.if(x.and(k.not())).dependsOn(e2)(c),
      ],
      dropped: "CSP_B",
      bId: "csp_b",
    },
    // `sender` (`c` / `cBU`) also carries a `blockedTargets`-referencing direct
    // branch absorbed by `a1`: `selfPhase1Contexts` and `testBoundaryGroup`
    // skip the absorbed blocked branch so `a1` stays necessary in `stopNodes`
    {
      items: [
        step.if(x.and(k)).dependsOn(c, e1)(a1),
        step.if(x.and(k.not())).dependsOn(e2)(c),
        step.if(x.and(k).and(b.outputs.b.equals("1")))(c),
      ],
      dropped: "CSP_B",
      bId: "csp_b",
    },
    {
      items: [
        step.if(x.and(k)).dependsOn(cBU, e1)(a1),
        step.if(x.and(k.not())).dependsOn(e2)(cBU),
        step.if(x.and(k).and(uBlocked.outputs.u.equals("1")))(cBU),
      ],
      dropped: "CSP_B",
      bId: "csp_b",
    },
    // `curHasPhase1 === true`: external root `ext` joins with in-scope `a1`
    {
      items: [
        step.if(x.and(k)).dependsOn(c, e1)(a1),
        step.if(x.and(k.not())).dependsOn(c, e2)(ext),
      ],
      dropped: "CSP_B",
      bId: "csp_b",
    },
    // `curHasPhase1 === true` on intermediate `cur !== sender` (`m`)
    {
      items: [
        step.if(x.and(k)).dependsOn(m.dependsOn(c), e1)(a1),
        step.if(x.and(k.not())).dependsOn(c, e2)(m),
      ],
      dropped: "CSP_B",
      bId: "csp_b",
    },
    // `cur !== sender` (`m`) is itself in `blockedTargets` (already admitted
    // into `visited`), so `m`'s own `{m}` direct listing stays in `curSelfPhase1`
    {
      items: [
        step.if(x.and(k)).dependsOn(m.dependsOn(cBM), e1)(a1),
        step.if(x.and(k.not())).dependsOn(cBM)(m),
        step.if(x.and(k.not()))(e2),
      ],
      dropped: "CSP_B",
      bId: "csp_b",
    },
    // `curHasPhase1 === false`: in-scope Phase-1 parent `m` joins with Phase-2 `a2c`
    {
      items: [
        step.if(x.and(k)).dependsOn(m.dependsOn(c2.dependsOn(c3)), e1)(a1),
        step.dependsOn(e2)(a2c),
      ],
      dropped: "CSP_B2",
      bId: "csp_b2",
    },
    // `curHasPhase1 === false`: 3-way split across Phase-1 `m`, Phase-2 `a2c`,
    // and `c2`'s own direct Phase-1 listing
    {
      items: [
        step.if(x.and(k).and(p)).dependsOn(m.dependsOn(c2.dependsOn(c3)), e1)(
          a1,
        ),
        step.if(x.and(k).and(p.not())).dependsOn(
          c3,
          step.if(k.and(p.not()))(e3),
        )(
          c2,
        ),
        step.dependsOn(e2)(a2c),
      ],
      dropped: "CSP_B2",
      bId: "csp_b2",
    },
  ];
  for (const { items, dropped, bId } of acyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${dropped}\n`), false);
      assertEquals(out.includes(`steps.${bId}.outputs.b`), false);
      assertEquals(
        out.indexOf("- name: CSP_D\n") < out.indexOf("- name: CSP_E1\n") &&
          out.indexOf("- name: CSP_E1\n") < out.indexOf("- name: CSP_A1\n"),
        true,
      );
    }
  }

  // cyclic counterparts: missing absorbing arm on direct `c` or `m`, and
  // non-vacuous `avoidCycle` probes where `e1` under `x` would wrongly absorb
  // `d -> b` if `blockedTargets` (`b` via `dependsOn` or `b.b` on `c`) leaked
  // into `curSelfPhase1` and admitted `a1` into `stopNodes`
  const cyclicCases: StepLike[][] = [
    [
      step.if(x.and(k)).dependsOn(c, e1)(a1),
      step.if(x.and(k.not()))(c),
    ],
    [
      step.if(x.and(k)).dependsOn(m.dependsOn(c), e1)(a1),
      step.if(x.and(k.not())).dependsOn(c)(m),
    ],
    [
      step.if(x.and(k)).dependsOn(c)(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x)(e1),
      step.if(x.and(k.not())).dependsOn(c)(b),
    ],
    [
      step.if(x.and(k)).dependsOn(c)(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x)(e1),
      step.if(x.and(k.not()).and(b.outputs.b.equals("1")))(c),
    ],
  ];
  for (const items of cyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("causalStopNodes keeps overlapping contributing predecessors via minimal covers while excluding irrelevant ones", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const w = expr("matrix.w").equals("1");
  const z = expr("matrix.z").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  const a1 = step({ id: "cso_a1", name: "CSO_A1", run: "a1", outputs: ["a1"] });
  const a2 = step({ id: "cso_a2", name: "CSO_A2", run: "a2", outputs: ["a2"] });
  const a3 = step({ id: "cso_a3", name: "CSO_A3", run: "a3", outputs: ["a3"] });
  const b = step({
    id: "cso_b",
    name: "CSO_B",
    if: a1.outputs.a1.equals("1").and(a2.outputs.a2.equals("1")),
    run: "b",
    outputs: ["b"],
  });
  const b1 = step({
    id: "cso_b1",
    name: "CSO_B1",
    if: a1.outputs.a1.equals("1"),
    run: "b1",
    outputs: ["b"],
  });
  const d = step({ id: "cso_d", name: "CSO_D", run: "d", outputs: ["d"] });
  const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);
  const c = step({
    id: "cso_c",
    name: "CSO_C",
    if: dRef.outputs.d.equals("1"),
    run: "c",
  });
  const dRef1 = step.if(x.and(b1.outputs.b.equals("1")))(d);
  const c1 = step({
    id: "cso_c1",
    name: "CSO_C1",
    if: dRef1.outputs.d.equals("1"),
    run: "c1",
  });
  const dRefF = step.if(x.and(failure).and(b.outputs.b.equals("1")))(d);
  const cF = step({
    id: "cso_cf",
    name: "CSO_CF",
    if: dRefF.outputs.d.equals("1"),
    run: "cf",
  });
  const e1 = step({
    id: "cso_e1",
    name: "CSO_E1",
    if: d.outputs.d.equals("1"),
    run: "e1",
  });
  const e2 = step({
    id: "cso_e2",
    name: "CSO_E2",
    if: d.outputs.d.equals("1"),
    run: "e2",
  });
  const e3 = step({
    id: "cso_e3",
    name: "CSO_E3",
    if: d.outputs.d.equals("1"),
    run: "e3",
  });
  const m0 = step({ id: "cso_m0", name: "CSO_M0", run: "m0", outputs: ["o"] });
  const m1 = step({ id: "cso_m1", name: "CSO_M1", run: "m1", outputs: ["o"] });
  const m1a = step({ id: "cso_m1a", name: "CSO_M1A", run: "m1a" });
  const m1b = step({ id: "cso_m1b", name: "CSO_M1B", run: "m1b" });
  const m2 = step({ id: "cso_m2", name: "CSO_M2", run: "m2", outputs: ["o"] });
  const m3 = step({ id: "cso_m3", name: "CSO_M3", run: "m3" });
  const m4 = step({ id: "cso_m4", name: "CSO_M4", run: "m4", outputs: ["o"] });
  const m5 = step({ id: "cso_m5", name: "CSO_M5", run: "m5", outputs: ["o"] });
  const m6 = step({ id: "cso_m6", name: "CSO_M6", run: "m6", outputs: ["o"] });
  const mUnused = step({ id: "cso_mu", name: "CSO_MU", run: "mu" });
  const rBad = step({ id: "cso_rb", name: "CSO_RB", run: "rb" });
  const p1 = step({ id: "cso_p1", name: "CSO_P1", run: "p1", outputs: ["o"] });
  const p2 = step({ id: "cso_p2", name: "CSO_P2", run: "p2", outputs: ["o"] });

  // builds a non-vacuous status-need scaffold: `n -> (edgeNeed) c -> dRef(b)`
  // without putting status checks on `dRef` so `resolveBranchSenderNeed`
  // delivers exact `edgeNeed` to `n` and `b` keeps all `bRoots` inside `scope`
  const makeStatusScaffold = (
    tag: string,
    bRoots: (typeof a1 | typeof m0)[],
    cCond: ReturnType<typeof x.and>,
    edgeNeed: ReturnType<typeof x.and>,
    nIf?: ReturnType<typeof x.and>,
  ) => {
    const outExpr = (s: typeof a1 | typeof m0) =>
      "a1" in s.outputs
        ? s.outputs.a1.equals("1")
        : (s as typeof m0).outputs.o.equals("1");
    let bIf = outExpr(bRoots[0]);
    for (let i = 1; i < bRoots.length; i++) {
      bIf = bIf.and(outExpr(bRoots[i]));
    }
    const bStep = step({
      id: `cso_b_${tag}`,
      name: `CSO_B_${tag}`,
      if: bIf,
      run: "b",
      outputs: ["b"],
    });
    const dRefStep = step.if(cCond.and(bStep.outputs.b.equals("1")))(d);
    const cStep = step({
      id: `cso_c_${tag}`,
      name: `CSO_C_${tag}`,
      if: dRefStep.outputs.d.equals("1"),
      run: "c",
    });
    const nStep = step({
      id: `cso_n_${tag}`,
      name: `CSO_N_${tag}`,
      ...(nIf ? { if: nIf } : {}),
      run: "n",
    });
    return {
      bId: `cso_b_${tag}`,
      bName: `CSO_B_${tag}`,
      nRef: nStep.dependsOn(step.if(edgeNeed)(cStep)),
    };
  };

  const sM1 = makeStatusScaffold("m1", [a1], x, x.and(failure));
  const sP4 = makeStatusScaffold("p4", [a1, p1, p2, m4, m5], x, x.and(failure));
  const sH1 = makeStatusScaffold("h1", [a1, p1, p2, m4], x, x.and(failure));
  const sH2 = makeStatusScaffold(
    "h2",
    [a1, p1, p2, m4, m5],
    x.and(p),
    x.and(p).and(cancelled),
    p.or(p.and(failure)),
  );
  const sH3 = makeStatusScaffold("h3", [a1, p1, p2, m5], x, x.and(failure));
  const sM2 = makeStatusScaffold(
    "m2",
    [a1, m0, m1, m2, m5, m6],
    x,
    x.and(failure),
  );
  const sR2 = makeStatusScaffold("r2", [a1, m5, m6], x, x.and(failure));

  // acyclic overlapping contributors:
  // 1. `m1` (`x && k`) and `m1b` (`(x && k) || w`) alongside `m2` (`x && !k`)
  // 2. 3-way overlap (`m1` = `x && k`, `m1a` = `x && k && p`, `m1b` = `(x && k && !p) || w`)
  // 3. overlapping `m1` and `m1b` paired with `c1`'s own direct Phase-1 context (`x && !k`)
  // 4. overlapping status-check contributors (`x && k && failure()` vs `(x && k && failure()) || (w && failure())`)
  // 5. `curSelfPhase1` (`x && (!k || (k && p))`) overlapping contributor `m1` (`x && k && p`)
  // 6. alternative 2-branch covers on `predBranches` (`(x && k) || (w && failure())` vs `(x && k) || (z && failure())`)
  const acyclicCases: { items: StepLike[]; dropped: string; bId: string }[] = [
    {
      items: [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c), m1b.dependsOn(c), e1)(a1),
        step.if(w)(m1b),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
      ],
      dropped: "CSO_B",
      bId: "cso_b",
    },
    {
      items: [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
        step.if(x.and(k).and(p)).dependsOn(m1a.dependsOn(c), e1)(a1),
        step.if(x.and(k).and(p.not())).dependsOn(m1b.dependsOn(c), e1)(a1),
        step.if(w)(m1b),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
      ],
      dropped: "CSO_B",
      bId: "cso_b",
    },
    {
      items: [
        step.if(x.and(k)).dependsOn(m1.dependsOn(c1), m1b.dependsOn(c1), e1)(
          a1,
        ),
        step.if(w)(m1b),
        step.if(x.and(k.not())).dependsOn(e2)(c1),
      ],
      dropped: "CSO_B1",
      bId: "cso_b1",
    },
    {
      items: [
        step.if(x.and(k).and(failure)).dependsOn(
          m1.dependsOn(cF),
          m1b.dependsOn(cF),
          e1,
        )(a1),
        step.if(w.and(failure))(m1b),
        step.if(x.and(k.not()).and(failure)).dependsOn(m2.dependsOn(cF), e2)(
          a2,
        ),
      ],
      dropped: "CSO_B",
      bId: "cso_b",
    },
    {
      items: [
        step.if(x.and(k).and(p)).dependsOn(m1.dependsOn(c), e1)(a1),
        step.if(x.and(k).and(p.not())).dependsOn(m2.dependsOn(c), e2)(a2),
        step.if(x.and(k.not())).dependsOn(e3)(c),
        step.if(x.and(k).and(p)).dependsOn(e1)(c),
      ],
      dropped: "CSO_B",
      bId: "cso_b",
    },
    {
      items: [
        step.if(x.and(k).and(failure)).dependsOn(m1.dependsOn(sM1.nRef), e1)(
          a1,
        ),
        step.if(w.and(failure)).dependsOn(m1.dependsOn(sM1.nRef), e1)(a1),
        step.if(x.and(k).and(failure)).dependsOn(m1.dependsOn(sM1.nRef), e1)(
          a3,
        ),
        step.if(z.and(failure)).dependsOn(m1.dependsOn(sM1.nRef), e1)(a3),
        step.if(x.and(k.not()).and(failure)).dependsOn(
          m2.dependsOn(sM1.nRef),
          e2,
        )(a2),
        step.if(p.and(failure))(e2),
      ],
      dropped: sM1.bName,
      bId: sM1.bId,
    },
  ];
  for (const { items, dropped, bId } of acyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${dropped}\n`), false);
      assertEquals(out.includes(`steps.${bId}.outputs.b`), false);
      assertEquals(
        out.indexOf("- name: CSO_D\n") < out.indexOf("- name: CSO_E1\n") &&
          out.indexOf("- name: CSO_E1\n") < out.indexOf("- name: CSO_A1\n"),
        true,
      );
    }
  }

  // non-status `x && k` and `x && !k` do not borrow `failure()` from
  // `w && failure()` / `z && failure()` / `p && failure()`
  for (
    const list of [
      [
        step.if(x.and(k)).dependsOn(m1.dependsOn(sM1.nRef), e1)(a1),
        step.if(w.and(failure)).dependsOn(m1.dependsOn(sM1.nRef), e1)(a1),
        step.if(x.and(k)).dependsOn(m1.dependsOn(sM1.nRef), e1)(a3),
        step.if(z.and(failure)).dependsOn(m1.dependsOn(sM1.nRef), e1)(a3),
        step.if(x.and(k.not())).dependsOn(m2.dependsOn(sM1.nRef), e2)(a2),
        step.if(p.and(failure))(e2),
      ],
    ]
  ) {
    assertThrows(
      () => stepsYaml(list),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // cyclic counterparts:
  // 1. unabsorbed independent root `rBad` feeding overlapping `m1b`
  // 2. non-vacuous probe: irrelevant contributor `mUnused` (`z`) stays out of
  //    minimal covers so `a1` and `e1` stay in `avoidCycle`
  // 3-8. non-vacuous in-scope probes: subsumed status-check contributor `m3`
  //    stays out of minimal covers (keeping `a1` and `e1` in `avoidCycle`) when
  //    subsumed by plain `m4`, factored mixed status `m4`, mixed `curCfg`
  //    (`p || (p && failure())`), direct `step.if(w)(n)`, non-destructive
  //    in-scope complement resolution (`q && p`, `!q && p`, `q && !p` -> `q`),
  //    or subsumed-complement resolution on drained `directContexts` (`p` +
  //    `q && !p` -> `q`)
  const cyclicCases: StepLike[][] = [
    [
      step.if(x.and(k)).dependsOn(m1.dependsOn(c), e1)(a1),
      step.if(x.and(k)).dependsOn(m1b.dependsOn(c))(rBad),
      step.if(w)(m1b),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(c), e2)(a2),
    ],
    [
      step.if(z).dependsOn(mUnused.dependsOn(c1))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x)(e1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(c1))(p1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(c1))(p2),
    ],
    [
      step.if(w.and(failure)).dependsOn(m3.dependsOn(sP4.nRef))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x.and(failure))(e1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(sP4.nRef))(p1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(sP4.nRef))(p2),
      step.if(w).dependsOn(sP4.nRef)(m4),
      step.if(z.and(failure)).dependsOn(sP4.nRef)(m5),
    ],
    [
      step.if(w.and(p).and(failure)).dependsOn(m3.dependsOn(sH1.nRef))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x.and(failure))(e1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(sH1.nRef))(p1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(sH1.nRef))(p2),
      step.if(w.and(p)).dependsOn(sH1.nRef)(m4),
      step.if(w.and(z).and(failure)).dependsOn(sH1.nRef)(m4),
    ],
    [
      step.if(w.and(failure)).dependsOn(m3.dependsOn(sH2.nRef))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x.and(p).and(cancelled))(e1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(sH2.nRef))(p1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(sH2.nRef))(p2),
      step.if(w).dependsOn(sH2.nRef)(m4),
      step.if(z.and(failure)).dependsOn(sH2.nRef)(m5),
    ],
    [
      step.if(w.and(failure)).dependsOn(m3.dependsOn(sH3.nRef))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x.and(failure))(e1),
      step.if(x.and(k)).dependsOn(m1.dependsOn(sH3.nRef))(p1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(sH3.nRef))(p2),
      step.if(w)(sH3.nRef),
      step.if(z.and(failure)).dependsOn(sH3.nRef)(m5),
    ],
    [
      step.if(q.and(failure)).dependsOn(m3.dependsOn(sM2.nRef))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x.and(failure))(e1),
      step.if(q.and(p)).dependsOn(sM2.nRef)(m0),
      step.if(q.not().and(p)).dependsOn(sM2.nRef)(m1),
      step.if(q.and(p.not())).dependsOn(sM2.nRef)(m2),
      step.if(z.and(failure)).dependsOn(sM2.nRef)(m5),
      step.if(x).dependsOn(sM2.nRef)(m6),
    ],
    [
      step.if(q.and(failure)).dependsOn(m3.dependsOn(sR2.nRef))(a1),
      step.if(y).dependsOn(e1)(a1),
      step.if(x.and(failure))(e1),
      step.if(q.and(p)).dependsOn(sR2.nRef)(m0),
      step.if(q.not().and(p)).dependsOn(sR2.nRef)(m1),
      step.if(q.and(p.not())).dependsOn(sR2.nRef)(m2),
      step.if(z.and(failure)).dependsOn(sR2.nRef)(m5),
      step.if(x).dependsOn(sR2.nRef)(m6),
    ],
  ];
  for (const items of cyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("simplifyOrConditions simplifies nested disjunctions, factored remainders, and disjunctive covers", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const w = expr("matrix.w").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. factored nested-OR remainder `(k && !p) || !k` simplifies with `k && p`
  //    to eliminate an absorbed cyclic branch, with or without an unrelated branch `w`
  for (const addW of [false, true]) {
    const c = step({ id: "nor_c1", name: "NOR_C1", run: "c", outputs: ["c"] });
    const b = step({
      id: "nor_b1",
      name: "NOR_B1",
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const e3 = step.dependsOn(c)({ id: "nor_e3", name: "NOR_E3", run: "e3" });
    const items: StepLike[] = [
      step.if(x.and(k).and(p))(c),
      step.if(x.and(k).and(p.not()))(e3),
      step.if(x.and(k.not()))(e3),
      step.if(x.and(b.outputs.b.equals("1")))(c),
    ];
    if (addW) items.push(step.if(w)(c));
    for (
      const [list, expectedIf] of [
        [
          items,
          addW ? "matrix.x == '1' || matrix.w == '1'" : "matrix.x == '1'",
        ],
        [
          [...items].reverse(),
          addW ? "matrix.w == '1' || matrix.x == '1'" : "matrix.x == '1'",
        ],
      ] as const
    ) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: NOR_B1\n"), false);
      assertEquals(out.includes("steps.nor_b1.outputs.b"), false);
      assertStringIncludes(
        out,
        `- name: NOR_C1\n        id: nor_c1\n        if: ${expectedIf}`,
      );
    }

    // without `x && k && p`, the cycle `C -> B -> C` is genuine and throws
    const cyclicItems: StepLike[] = [
      step.if(x.and(k).and(p.not()))(e3),
      step.if(x.and(k.not()))(e3),
      step.if(x.and(b.outputs.b.equals("1")))(c),
    ];
    if (addW) cyclicItems.push(step.if(w)(c));
    assertThrows(
      () => stepsYaml(cyclicItems),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 2. top-level OR branch `(x && !k) || (x && k && b.b)` simplifies with `x && k`
  {
    const c = step({ id: "nor_c2", name: "NOR_C2", run: "c", outputs: ["c"] });
    const b = step({
      id: "nor_b2",
      name: "NOR_B2",
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const items: StepLike[] = [
      step.if(x.and(k))(c),
      step.if(x.and(k.not()).or(x.and(k).and(b.outputs.b.equals("1"))))(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: NOR_B2\n"), false);
      assertEquals(out.includes("steps.nor_b2.outputs.b"), false);
      assertStringIncludes(
        out,
        `- name: NOR_C2\n        id: nor_c2\n        if: matrix.x == '1'`,
      );
    }
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(k.not()).or(x.and(k).and(b.outputs.b.equals("1"))))(c),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 3. disjunctive-child absorption: `x && (k || p)` absorbs `x && k && b.b`
  //    even alongside an unrelated sibling `w`, preserves typed sources on
  //    untyped matches, and protects status-check branches
  {
    const c = step({ id: "nor_c3", name: "NOR_C3", run: "c", outputs: ["c"] });
    const b = step({
      id: "nor_b3",
      name: "NOR_B3",
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const items: StepLike[] = [
      step.if(x.and(k.or(p)))(c),
      step.if(x.and(k).and(b.outputs.b.equals("1")))(c),
      step.if(w)(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: NOR_B3\n"), false);
      assertEquals(out.includes("steps.nor_b3.outputs.b"), false);
    }
    assertThrows(
      () =>
        stepsYaml([
          step.if(x.and(q.or(p)))(c),
          step.if(x.and(k).and(b.outputs.b.equals("1")))(c),
          step.if(w)(c),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    const chk = step({
      id: "nor_chk3",
      name: "NOR_Chk3",
      run: "chk",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.nor_chk3.outputs.ok").equals("true");
    const t = step({ id: "nor_t3", name: "NOR_T3", run: "t" });
    const srcOut = stepsYaml([
      step.if(x.and(untypedChk.or(p)))(t),
      step.if(x.and(chk.outputs.ok.equals("true")).and(q))(t),
      step.if(w)(t),
    ]);
    assertStringIncludes(srcOut, "- name: NOR_Chk3\n        id: nor_chk3");
    assertEquals(srcOut.includes("matrix.q"), false);

    const ts = step({ id: "nor_ts3", name: "NOR_TS3", run: "ts" });
    const statusOut = stepsYaml([
      step.if(x.and(k.or(p)))(ts),
      step.if(x.and(k).and(failure))(ts),
      step.if(w)(ts),
    ]);
    assertStringIncludes(statusOut, "failure()");
    assertEquals(statusOut.includes("always()"), false);
  }

  // 4. remainder tautology alongside `failure()` preserves the status-check
  //    branch and its condition source without synthesizing `always()`, and
  //    collapses directly to `common` when `common` already has a status check
  {
    const chk = step({
      id: "nor_chk4",
      name: "NOR_Chk4",
      run: "chk",
      outputs: ["ok"],
    });
    const t = step({ id: "nor_t4", name: "NOR_T4", run: "t" });
    const e3 = step.dependsOn(t)({ id: "nor_e4", name: "NOR_E4", run: "e3" });
    const out = stepsYaml([
      step.if(x.and(k).and(p))(t),
      step.if(x.and(k).and(p.not()))(e3),
      step.if(x.and(k.not()))(e3),
      step.if(x.and(y).and(failure).and(chk.outputs.ok.equals("1")))(t),
    ]);
    assertEquals(out.includes("always()"), false);
    assertStringIncludes(
      out,
      `- name: NOR_T4\n        id: nor_t4\n        if: matrix.x == '1' && (success() || (matrix.y == '1' && failure() && steps.nor_chk4.outputs.ok == '1'))`,
    );
    assertStringIncludes(out, "- name: NOR_Chk4\n        id: nor_chk4");

    const t2 = step({ id: "nor_t4b", name: "NOR_T4B", run: "t" });
    const e4 = step.dependsOn(t2)({
      id: "nor_e4b",
      name: "NOR_E4B",
      run: "e4",
    });
    const out2 = stepsYaml([
      step.if(x.and(failure).and(k).and(p))(t2),
      step.if(x.and(failure).and(k).and(p.not()))(e4),
      step.if(x.and(failure).and(k.not()))(e4),
      step.if(x.and(failure).and(y).and(cancelled))(t2),
    ]);
    assertEquals(out2.includes("always()"), false);
    assertStringIncludes(
      out2,
      `- name: NOR_T4B\n        id: nor_t4b\n        if: matrix.x == '1' && failure()`,
    );

    // when status-check remainders themselves form a tautology
    // (`failure() || !failure()`), collapse directly to `x && always()` and
    // drop dead cyclic sibling status branches
    const c4 = step({ id: "nor_c4", name: "NOR_C4", run: "c", outputs: ["c"] });
    const b4 = step({
      id: "nor_b4",
      name: "NOR_B4",
      if: c4.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const out3 = stepsYaml([
      step.if(x.and(failure.or(y)))(c4),
      step.if(x.and(failure.not()))(c4),
      step.if(x.and(b4.outputs.b.equals("1")).and(cancelled))(c4),
    ]);
    assertEquals(out3.includes("- name: NOR_B4\n"), false);
    assertEquals(out3.includes("steps.nor_b4.outputs.b"), false);
    assertStringIncludes(
      out3,
      `- name: NOR_C4\n        id: nor_c4\n        if: matrix.x == '1' && always()`,
    );
  }

  // 5. Phase C disjunctive absorption merges typed sources across transitive
  //    RawCondition covers and when a donor carries both a matching OR child
  //    (with wrapper sources) and a separate typed AND-child
  {
    const chk = step({
      id: "nor_chk5",
      name: "NOR_Chk5",
      run: "chk",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.nor_chk5.outputs.ok").equals("true");
    const rawOr = toCondition(untypedChk.or(q).toExpression());
    const r = expr("matrix.r").equals("1");
    const t = step({ id: "nor_t5", name: "NOR_T5", run: "t" });
    const out = stepsYaml([
      step.if(x.and(untypedChk.or(q)).and(r))(t),
      step.if(x.and(chk.outputs.ok.equals("true")).and(r).and(y))(t),
      step.if(x.and(rawOr.and(r).or(w)))(t),
      step.if(p)(t),
    ]);
    assertStringIncludes(out, "- name: NOR_Chk5\n        id: nor_chk5");
    assertEquals(out.includes("matrix.y"), false);

    // donor has both a matching `||` child with wrapper source and a separate
    // typed AND-child; Phase C absorbs donor into `x && (((untypedChk2 || q) && k) || r)`
    // and target's inner untyped disjunct still inherits `chk2` alongside `wSrc`
    const chk2 = step({
      id: "nor_chk5b",
      name: "NOR_Chk5B",
      run: "chk2",
      outputs: ["ok"],
    });
    const wSrc = step({
      id: "nor_w5b",
      name: "NOR_W5B",
      run: "w",
      outputs: ["w"],
    });
    const untypedChk2 = expr("steps.nor_chk5b.outputs.ok").equals("true");
    const wrappedOr = untypedChk2.or(q)[internal.withSources](new Set([wSrc]));
    const t2 = step({ id: "nor_t5b", name: "NOR_T5B", run: "t2" });
    const out2 = stepsYaml([
      step.if(x.and(untypedChk2.or(q).and(k).or(r)))(t2),
      step.if(
        x.and(wrappedOr).and(k).and(chk2.outputs.ok.equals("true")).and(y),
      )(t2),
      step.if(w)(t2),
    ]);
    assertStringIncludes(out2, "- name: NOR_Chk5B\n        id: nor_chk5b");
    assertStringIncludes(out2, "- name: NOR_W5B\n        id: nor_w5b");
    assertEquals(out2.includes("matrix.y"), false);

    // under `preserveStatusChecks`, Phase C absorbs the typed status donor via
    // `x && (r || p) && failure()` (which does not mention `chk3`), so `NOR_Chk5C`
    // is emitted only when the post-loop propagates `chk3` onto the surviving
    // non-disjunctive strict-subset cover `x && untypedChk3`
    const chk3 = step({
      id: "nor_chk5c",
      name: "NOR_Chk5C",
      run: "chk3",
      outputs: ["ok"],
    });
    const untypedChk3 = expr("steps.nor_chk5c.outputs.ok").equals("true");
    const t3 = step({ id: "nor_t5c", name: "NOR_T5C", run: "t3" });
    const out3 = stepsYaml([
      step.if(x.and(r.or(p)).and(failure))(t3),
      step.if(x.and(r).and(chk3.outputs.ok.equals("true")).and(q).and(failure))(
        t3,
      ),
      step.if(x.and(untypedChk3))(t3),
      step.if(x.and(r))(t3),
      step.if(x.and(p))(t3),
      step.if(w)(t3),
    ]);
    assertStringIncludes(out3, "- name: NOR_Chk5C\n        id: nor_chk5c");
    assertEquals(out3.includes("matrix.q"), false);
  }

  // 6. shared `e2` in causal-stop-node graph simplifies `((k && !p) || !k) || (k && p)`
  //    without false cycle; genuine cyclic counterpart without `!k` still throws
  {
    const d = step({ id: "nor_d5", name: "NOR_D5", run: "d", outputs: ["d"] });
    const e1 = step({
      id: "nor_e51",
      name: "NOR_E51",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: "nor_e52",
      name: "NOR_E52",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const a1 = step({
      id: "nor_a51",
      name: "NOR_A51",
      run: "a1",
      outputs: ["a1"],
    });
    const a2 = step({
      id: "nor_a52",
      name: "NOR_A52",
      run: "a2",
      outputs: ["a2"],
    });
    const b = step({
      id: "nor_b5",
      name: "NOR_B5",
      if: a1.outputs.a1.equals("1").and(a2.outputs.a2.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(x.and(b.outputs.b.equals("1")))(d);
    const c = step({
      id: "nor_c5",
      name: "NOR_C5",
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const m1 = step({ id: "nor_m51", name: "NOR_M51", run: "m1" });
    const m2 = step({ id: "nor_m52", name: "NOR_M52", run: "m2" });

    const acyclicItems: StepLike[] = [
      step.if(x.and(k).and(p)).dependsOn(m1.dependsOn(c), e1)(a1),
      step.if(x.and(k).and(p.not())).dependsOn(m2.dependsOn(c), e2)(a2),
      step.if(x.and(k.not())).dependsOn(e2)(c),
      step.if(x.and(k).and(p)).dependsOn(e1)(c),
    ];
    for (const list of [acyclicItems, [...acyclicItems].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: NOR_B5\n"), false);
      assertEquals(out.includes("steps.nor_b5.outputs.b"), false);
    }

    // without `e2` covering `x && !k`, `c` still runs under `x` so `x && b.b`
    // is not absorbed on `d` and the cycle is genuine
    const cyclicItems: StepLike[] = [
      step.if(x.and(k).and(p)).dependsOn(m1.dependsOn(c), e1)(a1),
      step.if(x.and(k).and(p.not())).dependsOn(m2.dependsOn(c), e2)(a2),
      step.if(x.and(k.not()))(c),
      step.if(x.and(k).and(p)).dependsOn(e1)(c),
    ];
    for (const list of [cyclicItems, [...cyclicItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("runAbsorptionPass transfers sources from Phase A and Phase B donors onto surviving disjunctive covers", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const r = expr("matrix.r").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const s = expr("matrix.s").equals("1");
  const w = expr("matrix.w").equals("1");

  // 1. Phase A strict-subset donor transfers step source to surviving disjunctive cover
  {
    const chk = step({
      id: "ast_chk1",
      name: "AST_Chk1",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.ast_chk1.outputs.ok").equals("true");
    const t = step({ id: "ast_t1", name: "AST_T1", run: "t" });
    const items: StepLike[] = [
      step.if(x.and(r))(t),
      step.if(x.and(r).and(chk.outputs.ok.equals("true")).and(q))(t),
      step.if(x.and(untypedChk.or(p)))(t),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: AST_Chk1\n        id: ast_chk1");
      assertEquals(out.includes("matrix.q"), false);
    }
  }

  // 2. Phase A donor transfers cross-job `Job` source so `needs: [setup]` is preserved
  {
    const producer = step({
      id: "ast_prod",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const setupJob = job("setup", {
      runsOn: "ubuntu-latest",
      steps: [producer],
      outputs: { ok: producer.outputs.ok },
    });
    const untypedOut = expr("needs.setup.outputs.ok").equals("true");
    const t = step({ id: "ast_t2", name: "AST_T2", run: "t" });
    const out = workflow({
      name: "test",
      on: {},
      jobs: [
        setupJob,
        job("deploy", {
          runsOn: "ubuntu-latest",
          steps: [
            step.if(x.and(untypedOut.or(p)))(t),
            step.if(x.and(q))(t),
            step.if(x.and(setupJob.outputs.ok.equals("true")).and(q))(t),
          ],
        }),
      ],
    }).toYamlString();
    assertStringIncludes(out, "needs:\n      - setup");
    assertStringIncludes(out, "needs.setup.outputs.ok == 'true'");
  }

  // 3. Phase A donor transfers typed `StepRef.dependsOn` source onto surviving disjunctive cover
  {
    const dep = step({ id: "ast_dep3", name: "AST_Dep3", run: "dep" });
    const chk = step({
      id: "ast_chk3",
      name: "AST_Chk3",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const chkRef = chk.dependsOn(dep);
    const t = step({ id: "ast_t3", name: "AST_T3", run: "t" });
    const out = stepsYaml([
      step.if(x.and(chk.outputs.ok.equals("true").or(p)))(t),
      step.if(x.and(q))(t),
      step.if(x.and(chkRef.outputs.ok.equals("true")).and(q))(t),
    ]);
    assertStringIncludes(out, "- name: AST_Dep3\n");
    assertStringIncludes(out, "- name: AST_Chk3\n        id: ast_chk3");
    assertEquals(
      out.indexOf("- name: AST_Dep3\n") < out.indexOf("- name: AST_Chk3\n"),
      true,
    );
  }

  // 4. Phase B (`findOrCover`) root and inner-disjunct expanded donors transfer
  //    typed sources onto surviving disjunctive covers
  {
    const chkRoot = step({
      id: "ast_chk4a",
      name: "AST_Chk4A",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedRoot = expr("steps.ast_chk4a.outputs.ok").equals("true");
    const tA = step({ id: "ast_t4a", name: "AST_T4A", run: "t" });
    const outA = stepsYaml([
      step.if(x.and(r))(tA),
      step.if(x.and(q))(tA),
      step.if(x.and(r.or(q)).and(chkRoot.outputs.ok.equals("true")))(tA),
      step.if(x.and(untypedRoot.or(p)))(tA),
    ]);
    assertStringIncludes(outA, "- name: AST_Chk4A\n        id: ast_chk4a");

    const chkInner = step({
      id: "ast_chk4b",
      name: "AST_Chk4B",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedInner = expr("steps.ast_chk4b.outputs.ok").equals("true");
    const tB = step({ id: "ast_t4b", name: "AST_T4B", run: "t" });
    const outB = stepsYaml([
      step.if(x.and(r))(tB),
      step.if(x.and(q))(tB),
      step.if(
        x.and(r.or(chkInner.outputs.ok.equals("true").and(q))),
      )(tB),
      step.if(x.and(untypedInner.or(p)))(tB),
    ]);
    assertStringIncludes(outB, "- name: AST_Chk4B\n        id: ast_chk4b");
  }

  // 5. Phase A absorbed donor transfers source to a surviving cover whose
  //    RawCondition was only upgraded to a LogicalCondition in Phase C
  {
    const chk = step({
      id: "ast_chk5",
      name: "AST_Chk5",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.ast_chk5.outputs.ok").equals("true");
    const rawOr = toCondition(untypedChk.or(p).toExpression());
    const t = step({ id: "ast_t5", name: "AST_T5", run: "t" });
    const out = stepsYaml([
      step.if(x.and(r))(t),
      step.if(x.and(r).and(chk.outputs.ok.equals("true")).and(q))(t),
      step.if(x.and(untypedChk.or(p)).and(s))(t),
      step.if(x.and(rawOr.or(w)))(t),
      step.if(s.not().and(w.not()))(t),
    ]);
    assertStringIncludes(out, "- name: AST_Chk5\n        id: ast_chk5");
    assertEquals(out.includes("matrix.q"), false);
  }

  // 6. strict-subset merges run before disjunctive RawCondition upgrades and
  //    refresh cached AND-term strings so Phase A and Phase B preserve sources
  {
    const k = expr("matrix.k").equals("1");
    const chkA = step({
      id: "ast_chk6a",
      name: "AST_Chk6A",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedA = expr("steps.ast_chk6a.outputs.ok").equals("true");
    const rawOrA = toCondition(untypedA.or(p).toExpression());
    const rawOuterA = toCondition(
      new ExpressionValue(rawOrA.or(w).toExpression(), chkA),
    );
    const tA = step({ id: "ast_t6a", name: "AST_T6A", run: "t" });
    const outA = stepsYaml([
      step.if(x.and(r))(tA),
      step.if(x.and(r).and(untypedA.or(p)).and(s))(tA),
      step.if(x.and(rawOrA.or(w)))(tA),
      step.if(x.and(rawOuterA).and(q))(tA),
    ]);
    assertStringIncludes(outA, "- name: AST_Chk6A\n        id: ast_chk6a");

    // Phase B counterpart: refreshed `termSets[2].terms` prevents stale cover hit
    const chkB = step({
      id: "ast_chk6b",
      name: "AST_Chk6B",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedB = expr("steps.ast_chk6b.outputs.ok").equals("true");
    const rawOrB = toCondition(untypedB.or(p).toExpression());
    const rawOuterB = toCondition(
      new ExpressionValue(rawOrB.or(w).toExpression(), chkB),
    );
    const tB = step({ id: "ast_t6b", name: "AST_T6B", run: "t" });
    const outB = stepsYaml([
      step.if(x.and(r))(tB),
      step.if(x.and(r).and(untypedB.or(p)).and(s))(tB),
      step.if(x.and(rawOrB.or(w)))(tB),
      step.if(x.and(k.or(rawOuterB.and(q))))(tB),
      step.if(x.and(k))(tB),
    ]);
    assertStringIncludes(outB, "- name: AST_Chk6B\n        id: ast_chk6b");
  }

  // 7. post-Phase-C source propagation iterates to a fixed point so earlier
  //    absorbed donors transfer sources once a later donor upgrades a RawCondition
  {
    const k = expr("matrix.k").equals("1");
    const v = expr("matrix.v").equals("1");
    const chk = step({
      id: "ast_chk7",
      name: "AST_Chk7",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.ast_chk7.outputs.ok").equals("true");
    const rawOr = toCondition(untypedChk.or(p).toExpression());
    const t = step({ id: "ast_t7", name: "AST_T7", run: "t" });
    const out = stepsYaml([
      step.if(x.and(r))(t),
      step.if(x.and(r).and(chk.outputs.ok.equals("true")).and(q))(t),
      step.if(x.and(k.or(v)))(t),
      step.if(x.and(k).and(untypedChk.or(p)).and(s))(t),
      step.if(x.and(rawOr.or(w)))(t),
    ]);
    assertStringIncludes(out, "- name: AST_Chk7\n        id: ast_chk7");
    assertEquals(out.includes("matrix.q"), false);
    assertEquals(out.includes("matrix.s"), false);
  }

  // 8. absorbed donors with an unexpanded disjunctive AND-child transfer leaf
  //    sources to surviving disjunctive and non-disjunctive covers
  {
    const v = expr("matrix.v").equals("1");
    const chkA = step({
      id: "ast_chk8a",
      name: "AST_Chk8A",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedA = expr("steps.ast_chk8a.outputs.ok").equals("true");
    const tA = step({ id: "ast_t8a", name: "AST_T8A", run: "t" });
    const outA = stepsYaml([
      step.if(x.and(r))(tA),
      step.if(x.and(r).and(chkA.outputs.ok.equals("true").or(p)).and(v))(tA),
      step.if(x.and(untypedA.or(p).or(v)))(tA),
    ]);
    assertStringIncludes(outA, "- name: AST_Chk8A\n        id: ast_chk8a");

    const chkB = step({
      id: "ast_chk8b",
      name: "AST_Chk8B",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedB = expr("steps.ast_chk8b.outputs.ok").equals("true");
    const tB = step({ id: "ast_t8b", name: "AST_T8B", run: "t" });
    const outB = stepsYaml([
      step.if(x.and(r))(tB),
      step.if(x.and(r).and(chkB.outputs.ok.equals("true").or(p)))(tB),
      step.if(x.and(p.or(untypedB).or(w)))(tB),
    ]);
    assertStringIncludes(outB, "- name: AST_Chk8B\n        id: ast_chk8b");

    const chkC = step({
      id: "ast_chk8c",
      name: "AST_Chk8C",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedC = expr("steps.ast_chk8c.outputs.ok").equals("true");
    const tC = step({ id: "ast_t8c", name: "AST_T8C", run: "t" });
    const outC = stepsYaml([
      step.if(x.and(r))(tC),
      step.if(x.and(r).and(chkC.outputs.ok.equals("true").or(p)))(tC),
      step.if(x.and(untypedC))(tC),
      step.if(x.and(p))(tC),
    ]);
    assertStringIncludes(outC, "- name: AST_Chk8C\n        id: ast_chk8c");
  }

  // 9. multi-donor Phase B array indexes all donors together so a typed child
  //    listed before a structured OR-child still merges into a RawCondition cover
  {
    const chk = step({
      id: "ast_chk9",
      name: "AST_Chk9",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const wSrc = step({ id: "ast_w9", name: "AST_W9", run: "w" });
    const untypedChk = expr("steps.ast_chk9.outputs.ok").equals("true");
    const rawOr = toCondition(untypedChk.or(p).toExpression());
    const t = step({ id: "ast_t9", name: "AST_T9", run: "t" });
    const out = stepsYaml([
      step.if(x.and(r))(t),
      step.if(x.and(q))(t),
      step.if(
        x.and(r.or(chk.outputs.ok.equals("true").and(q)))
          .and(untypedChk.or(p)[internal.withSources](new Set([wSrc]))),
      )(t),
      step.if(x.and(rawOr.or(w)))(t),
    ]);
    assertStringIncludes(out, "- name: AST_Chk9\n        id: ast_chk9");
    assertStringIncludes(out, "- name: AST_W9\n        id: ast_w9");
  }

  // 10. Phase B strict-subset merges do not mutate `toExpression()` across
  //     cover entries, and multi-donor disjunctive merges attach outer-expression
  //     sources before inner RawCondition upgrades drop parens
  {
    const k = expr("matrix.k").equals("1");
    const chkA = step({
      id: "ast_chk10a",
      name: "AST_Chk10A",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedA = expr("steps.ast_chk10a.outputs.ok").equals("true");
    const rawOrA = toCondition(untypedA.or(p).toExpression());
    const untypedRawOuterA = toCondition(rawOrA.or(w).toExpression());
    const rawOuterWithChkA = toCondition(
      new ExpressionValue(rawOrA.or(w).toExpression(), chkA),
    );
    const tA = step({ id: "ast_t10a", name: "AST_T10A", run: "t" });
    const outA = stepsYaml([
      step.if(x.and(rawOrA.or(w)))(tA),
      step.if(
        x.and(
          untypedA.or(p).and(untypedRawOuterA).or(rawOuterWithChkA.and(q)),
        ),
      )(tA),
    ]);
    assertStringIncludes(outA, "- name: AST_Chk10A\n        id: ast_chk10a");

    const chkB = step({
      id: "ast_chk10b",
      name: "AST_Chk10B",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedB = expr("steps.ast_chk10b.outputs.ok").equals("true");
    const rawOrB = toCondition(untypedB.or(p).toExpression());
    const rawOuterWithChkB = toCondition(
      new ExpressionValue(rawOrB.or(w).toExpression(), chkB),
    );
    const tB = step({ id: "ast_t10b", name: "AST_T10B", run: "t" });
    const outB = stepsYaml([
      step.if(x.and(r))(tB),
      step.if(x.and(r).and(untypedB.or(p)).and(s))(tB),
      step.if(x.and(r).and(rawOuterWithChkB).and(q))(tB),
      step.if(x.and(r.or(rawOrB.or(w).and(k))))(tB),
    ]);
    assertStringIncludes(outB, "- name: AST_Chk10B\n        id: ast_chk10b");
  }
});

Deno.test("runAbsorptionPass Phase C iterates to a fixed point after RawCondition upgrades", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const d = expr("matrix.d").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const r = expr("matrix.r").equals("1");
  const s = expr("matrix.s").equals("1");
  const w = expr("matrix.w").equals("1");
  const x = expr("matrix.x").equals("1");

  // 1. RawCondition upgraded in Phase C re-checks earlier indices to absorb
  //    cyclic branch regardless of step declaration order
  {
    const c = step({ id: "pcf_c1", name: "PCF_C1", run: "c", outputs: ["c"] });
    const b = step({
      id: "pcf_b1",
      name: "PCF_B1",
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const group = step.if(a.or(d)).dependsOn(c)(
      step.if("matrix.k == '1' || matrix.q == '1'").if(r)({ run: "g1" }),
      step.if(w)({ run: "g2" }),
    );
    const items: StepLike[] = [
      group,
      step.if(a.and(k).and(r).and(b.outputs.b.equals("1")))(c),
      step.if(a.or(d).and(k.or(q)).and(r))(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PCF_B1\n"), false);
      assertEquals(out.includes("steps.pcf_b1.outputs.b"), false);
    }
  }

  // 2. composite RawCondition + typed step source in cyclic branch resolves
  //    and retains `PCF_Chk2` in both step orders
  {
    const chk = step({
      id: "pcf_chk2",
      name: "PCF_Chk2",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.pcf_chk2.outputs.ok").equals("true");
    const rawOrStr = "steps.pcf_chk2.outputs.ok == 'true' || matrix.q == '1'";
    const t = step({ id: "pcf_t2", name: "PCF_T2", run: "t", outputs: ["t"] });
    const cyc = step({
      id: "pcf_cyc2",
      name: "PCF_Cyc2",
      if: t.outputs.t.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const comp = step.dependsOn(t)(
      step.if(a.or(d)).if(rawOrStr).if(r)({ name: "S1", run: "s1" }),
      step.if(a.or(d)).if(w)({ name: "S2", run: "s2" }),
    );
    const items: StepLike[] = [
      step.if(a.and(untypedChk.or(q)).and(r))(t),
      step.if(
        a.and(chk.outputs.ok.equals("true")).and(r).and(
          cyc.outputs.v.equals("1"),
        ),
      )(t),
      comp,
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PCF_Cyc2\n"), false);
      assertEquals(out.includes("steps.pcf_cyc2.outputs.v"), false);
      assertStringIncludes(out, "- name: PCF_Chk2\n        id: pcf_chk2");
      assertEquals(
        out.indexOf("- name: PCF_Chk2\n") < out.indexOf("- name: PCF_T2\n"),
        true,
      );
    }
  }

  // 3. Phase C batches all donors absorbed by a single cover in each round so
  //    outer-expression sources attach before inner RawCondition upgrades drop parens
  {
    const chk = step({
      id: "pcf_chk3",
      name: "PCF_Chk3",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedChk = expr("steps.pcf_chk3.outputs.ok").equals("true");
    const rawOr = toCondition(untypedChk.or(p).toExpression());
    const rawOuterWithChk = toCondition(
      new ExpressionValue(rawOr.or(w).toExpression(), chk),
    );
    const t = step({ id: "pcf_t3", name: "PCF_T3", run: "t" });
    const items: StepLike[] = [
      step.if(x.and(r.or(rawOr.or(w).and(k))))(t),
      step.if(x.and(r).and(untypedChk.or(p)).and(s))(t),
      step.if(x.and(r).and(rawOuterWithChk).and(q))(t),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PCF_Chk3\n        id: pcf_chk3");
      assertEquals(out.includes("matrix.s"), false);
      assertEquals(out.includes("matrix.q"), false);
    }
  }

  // 4. RawCondition upgraded during post-absorption source propagation unlocks
  //    a disjunctive cover that absorbs a surviving cyclic branch on Round 2
  {
    const u = expr("matrix.u").equals("1");
    const v = expr("matrix.v").equals("1");
    const y = expr("matrix.y").equals("1");
    const c = step({ id: "pcf_c4", name: "PCF_C4", run: "c", outputs: ["c"] });
    const b = step({
      id: "pcf_b4",
      name: "PCF_B4",
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const rawAD = toCondition(a.or(d).toExpression());
    const rawKW = toCondition(k.or(w).toExpression());
    const items: StepLike[] = [
      step.if(r)(c),
      step.if(r.and(k).and(a.or(d)).and(q))(c),
      step.if(u)(c),
      step.if(v)(c),
      step.if(u.or(v).and(k.or(w)).and(y))(c),
      step.if(u.or(rawAD).and(rawKW))(c),
      step.if(a.and(k).and(b.outputs.b.equals("1")))(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PCF_B4\n"), false);
      assertEquals(out.includes("steps.pcf_b4.outputs.b"), false);
    }
  }

  // 5. deferred Phase C merging preserves outer-expression sources across
  //    transitive and independent same-round absorptions and avoids mid-sweep
  //    parenthesization drops causing false cycles
  {
    const v = expr("matrix.v").equals("1");
    const y = expr("matrix.y").equals("1");
    const z = expr("matrix.z").equals("1");

    // 5a. transitive absorption in same `i` loop
    const chkA = step({
      id: "pcf_chk5a",
      name: "PCF_Chk5A",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedA = expr("steps.pcf_chk5a.outputs.ok").equals("true");
    const rawOrA = toCondition(untypedA.or(p).toExpression());
    const rawOuterA = toCondition(
      new ExpressionValue(rawOrA.or(w).toExpression(), chkA),
    );
    const tA = step({ id: "pcf_t5a", name: "PCF_T5A", run: "t" });
    const itemsA: StepLike[] = [
      step.if(x.and(r).and(untypedA.or(p)).and(v.or(z)))(tA),
      step.if(x.and(r).and(untypedA.or(p)).and(v).and(rawOuterA).and(q))(tA),
      step.if(x.and(r.or(rawOrA.or(w).and(k))))(tA),
    ];
    for (const list of [itemsA, [...itemsA].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PCF_Chk5A\n        id: pcf_chk5a");
    }

    // 5b. independent covers in same `i` loop
    const chkB = step({
      id: "pcf_chk5b",
      name: "PCF_Chk5B",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const untypedB = expr("steps.pcf_chk5b.outputs.ok").equals("true");
    const rawOrB = toCondition(untypedB.or(p).toExpression());
    const rawOuterB = toCondition(
      new ExpressionValue(rawOrB.or(w).toExpression(), chkB),
    );
    const tB = step({ id: "pcf_t5b", name: "PCF_T5B", run: "t" });
    const itemsB: StepLike[] = [
      step.if(y.and(v.or(z)))(tB),
      step.if(y.and(v).and(x).and(r).and(rawOuterB).and(q))(tB),
      step.if(x.and(r.or(rawOrB.or(w).and(k))))(tB),
      step.if(x.and(r).and(untypedB.or(p)).and(s))(tB),
    ];
    for (const list of [itemsB, [...itemsB].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PCF_Chk5B\n        id: pcf_chk5b");
    }

    // 5c. avoiding mid-sweep paren drop prevents order-dependent cycle
    const cC = step({
      id: "pcf_c5c",
      name: "PCF_C5C",
      run: "c",
      outputs: ["c"],
    });
    const bC = step({
      id: "pcf_b5c",
      name: "PCF_B5C",
      if: cC.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const rawAP = toCondition(a.or(p).toExpression());
    const rawOuterAPW = toCondition(rawAP.or(w).toExpression());
    const itemsC: StepLike[] = [
      step.if(x.and(rawAP.or(w)).and(bC.outputs.b.equals("1")))(cC),
      step.if(x.and(w).and(a.or(p)).and(bC.outputs.b.equals("1")).and(s))(cC),
      step.if(x.and(rawOuterAPW.or(d)))(cC),
    ];
    for (const list of [itemsC, [...itemsC].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PCF_B5C\n"), false);
      assertEquals(out.includes("steps.pcf_b5c.outputs.b"), false);
    }
  }

  // 6. non-disjunctive RawCondition cover absorbs a branch whose normalized
  //    OR-child loses parens during Phase C Round 1
  {
    const c = step({ id: "pcf_c6", name: "PCF_C6", run: "c", outputs: ["c"] });
    const cyc = step({
      id: "pcf_cyc6",
      name: "PCF_Cyc6",
      if: c.outputs.c.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const rawAD = toCondition(a.or(d).toExpression());
    const rawADW = toCondition(a.or(d).or(w).toExpression());
    const items: StepLike[] = [
      step.if(rawADW)(c),
      step.if(rawAD.or(w).and(cyc.outputs.v.equals("1")))(c),
      step.if(w.and(a.or(d)).and(cyc.outputs.v.equals("1")).and(q))(c),
      step.if(p)(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PCF_Cyc6\n"), false);
      assertEquals(out.includes("steps.pcf_cyc6.outputs.v"), false);
    }
  }
});

Deno.test("simplifyFactoredGroups simplifies proper subsets sharing disjunctive AND-terms", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const bCond = expr("matrix.b").equals("1");
  const d = expr("matrix.d").equals("1");
  const e = expr("matrix.e").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const w = expr("matrix.w").equals("1");
  const y = expr("matrix.y").equals("1");
  const failure = conditions.status.failure();

  // 1. 2-way and 4-way shared disjunctive AND-terms (`a || b`, `a || b || d || e`)
  //    collapse alongside an unrelated sibling `w`, dropping cyclic `b.outputs.b`
  for (
    const [id, shared] of [
      ["sfg1", a.or(bCond)],
      ["sfg2", a.or(bCond).or(d).or(e)],
    ] as const
  ) {
    const c = step({
      id: `${id}_c`,
      name: `${id.toUpperCase()}_C`,
      run: "c",
      outputs: ["c"],
    });
    const b = step({
      id: `${id}_b`,
      name: `${id.toUpperCase()}_B`,
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const items: StepLike[] = [
      step.if(shared.and(k).and(p))(c),
      step.if(shared.and(k.and(p.not()).or(k.not())))(c),
      step.if(shared.and(b.outputs.b.equals("1")))(c),
      step.if(w)(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${id.toUpperCase()}_B\n`), false);
      assertEquals(out.includes(`steps.${id}_b.outputs.b`), false);
    }
    // genuine cyclic counterpart without `k && p` throws
    assertThrows(
      () =>
        stepsYaml([
          step.if(shared.and(k.and(p.not()).or(k.not())))(c),
          step.if(shared.and(b.outputs.b.equals("1")))(c),
          step.if(w)(c),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 2. shared disjunctive AND-term carrying wrapper-only source keeps its
  //    source while simplifying remainders and dropping cyclic `b.outputs.b`
  {
    const wSrc = step({ id: "sfg_wsrc", name: "SFG_WSrc", run: "w" });
    const wrappedAb = a.or(bCond)[internal.withSources](new Set([wSrc]));
    const c = step({ id: "sfg3_c", name: "SFG3_C", run: "c", outputs: ["c"] });
    const b = step({
      id: "sfg3_b",
      name: "SFG3_B",
      if: c.outputs.c.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const items: StepLike[] = [
      step.if(wrappedAb.and(k).and(p))(c),
      step.if(wrappedAb.and(k.and(p.not()).or(k.not())))(c),
      step.if(wrappedAb.and(b.outputs.b.equals("1")))(c),
      step.if(w)(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: SFG_WSrc\n        id: sfg_wsrc");
      assertEquals(out.includes("- name: SFG3_B\n"), false);
      assertEquals(out.includes("steps.sfg3_b.outputs.b"), false);
    }
  }

  // 3. 4-way shared disjunctive AND-term with tautological remainders alongside
  //    `failure()` preserves `failure()` and drops dead non-status branches in both orders
  {
    const abde = a.or(bCond).or(d).or(e);
    const t = step({ id: "sfg4_t", name: "SFG4_T", run: "t" });
    const items: StepLike[] = [
      step.if(abde.and(k).and(p))(t),
      step.if(abde.and(k.and(p.not()).or(k.not())))(t),
      step.if(abde.and(y).and(failure))(t),
      step.if(w)(t),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("always()"), false);
      assertEquals(out.includes("matrix.k"), false);
      assertEquals(out.includes("matrix.p"), false);
      assertStringIncludes(out, "matrix.a == '1'");
      assertStringIncludes(out, "failure()");
      assertStringIncludes(out, "matrix.w == '1'");
    }
  }

  // 4. non-reducing sub-factoring of remainders is rejected so unrelated
  //    branches are not fused ahead of collapsing covers
  {
    const cCond = expr("matrix.c").equals("1");
    const m = expr("matrix.m").equals("1");
    const n = expr("matrix.n").equals("1");
    const r = expr("matrix.r").equals("1");
    const u = expr("matrix.u").equals("1");
    const v = expr("matrix.v").equals("1");
    const target = step({
      id: "sfg5_t",
      name: "SFG5_T",
      run: "t",
      outputs: ["t"],
    });
    const cyc = step({
      id: "sfg5_cyc",
      name: "SFG5_Cyc",
      if: target.outputs.t.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const items: StepLike[] = [
      step.if(
        a.and(
          cCond.and(u.or(v)).and(cyc.outputs.v.equals("1")).or(cCond.and(u)),
        ),
      )(target),
      step.if(a.and(cCond).and(p))(target),
      step.if(u.and(k).and(r))(target),
      step.if(u.and(k.and(r.not()).or(k.not())))(target),
      step.if(v.and(m).and(n))(target),
      step.if(v.and(m.and(n.not()).or(m.not())))(target),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: SFG5_Cyc\n"), false);
      assertEquals(out.includes("steps.sfg5_cyc.outputs.v"), false);
    }
  }

  // 5. wrapper-bearing `||` remainder is not spuriously fused into an unrelated
  //    sibling branch, avoiding wrapper taint and order-dependent cycles
  {
    const m = expr("matrix.m").equals("1");
    const n = expr("matrix.n").equals("1");
    const q = expr("matrix.q").equals("1");
    const r = expr("matrix.r").equals("1");
    const x = expr("matrix.x").equals("1");
    const wSrc = step({ id: "sfg6_w", name: "SFG6_W", run: "w" });
    const wrappedXY = x.or(y)[internal.withSources](new Set([wSrc]));
    const target = step({
      id: "sfg6_t",
      name: "SFG6_T",
      run: "t",
      outputs: ["t"],
    });
    const cyc = step({
      id: "sfg6_cyc",
      name: "SFG6_Cyc",
      if: target.outputs.t.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const items: StepLike[] = [
      step.if(a.and(wrappedXY))(target),
      step.if(a.and(p.or(q)).and(cyc.outputs.v.equals("1")))(target),
      step.if(p.and(k).and(r))(target),
      step.if(p.and(k.and(r.not()).or(k.not())))(target),
      step.if(q.and(m).and(n))(target),
      step.if(q.and(m.and(n.not()).or(m.not())))(target),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: SFG6_Cyc\n"), false);
      assertEquals(out.includes("steps.sfg6_cyc.outputs.v"), false);
      assertStringIncludes(out, "- name: SFG6_W\n        id: sfg6_w");
    }
  }

  // 6. complement elimination exposing a disjunctive surviving factor (`p || q`
  //    or `p || q || s`) commits even when disjunct count does not shrink
  {
    const q = expr("matrix.q").equals("1");
    const r = expr("matrix.r").equals("1");
    const s = expr("matrix.s").equals("1");
    const x = expr("matrix.x").equals("1");

    const tA = step({
      id: "sfg7a_t",
      name: "SFG7A_T",
      run: "t",
      outputs: ["t"],
    });
    const cycA = step({
      id: "sfg7a_cyc",
      name: "SFG7A_Cyc",
      if: tA.outputs.t.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const itemsA: StepLike[] = [
      step.if(a.and(p.or(q).and(cycA.outputs.v.equals("1")).or(r)))(tA),
      step.if(a.and(p.or(q)).and(cycA.outputs.v.notEquals("1")))(tA),
      step.if(w)(tA),
    ];
    for (const list of [itemsA, [...itemsA].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: SFG7A_Cyc\n"), false);
      assertEquals(out.includes("steps.sfg7a_cyc.outputs.v"), false);
    }

    const tB = step({
      id: "sfg7b_t",
      name: "SFG7B_T",
      run: "t",
      outputs: ["t"],
    });
    const cycB = step({
      id: "sfg7b_cyc",
      name: "SFG7B_Cyc",
      if: tB.outputs.t.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const pqs = p.or(q).or(s);
    const itemsB: StepLike[] = [
      step.if(a.and(pqs).and(x))(tB),
      step.if(
        a.and(pqs.and(x.not()).or(pqs.and(cycB.outputs.v.equals("1")))),
      )(tB),
      step.if(w)(tB),
    ];
    for (const list of [itemsB, [...itemsB].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: SFG7B_Cyc\n"), false);
      assertEquals(out.includes("steps.sfg7b_cyc.outputs.v"), false);
    }
  }

  // 7. pairs sharing multiple disjunctive AND-terms (none surviving into
  //    remainders) are skipped so they cannot starve `factorBudget`
  {
    const s = expr("matrix.s").equals("1");
    const target = step({
      id: "sfg8_t",
      name: "SFG8_T",
      run: "t",
      outputs: ["t"],
    });
    const cyc = step({
      id: "sfg8_cyc",
      name: "SFG8_Cyc",
      if: target.outputs.t.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const items: StepLike[] = [];
    for (let i = 0; i < 35; i++) {
      const d1 = expr(`matrix.g${i}a`).equals("1").or(
        expr(`matrix.g${i}b`).equals("1"),
      );
      const d2 = expr(`matrix.g${i}c`).equals("1").or(
        expr(`matrix.g${i}d`).equals("1"),
      );
      items.push(
        step.if(d1.and(d2).and(expr(`matrix.u${i}`).equals("1")))(target),
      );
      items.push(
        step.if(d1.and(d2).and(expr(`matrix.v${i}`).equals("1")))(target),
      );
    }
    items.push(
      step.if(s.and(k).and(p))(target),
      step.if(s.and(k.and(p.not()).or(k.not())))(target),
      step.if(s.and(cyc.outputs.v.equals("1")))(target),
    );
    const out = stepsYaml(items);
    assertEquals(out.includes("- name: SFG8_Cyc\n"), false);
    assertEquals(out.includes("steps.sfg8_cyc.outputs.v"), false);
  }
});

Deno.test("condition simplification preserves nested wrapper-only sources across absorption, complement merge, and factoring", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("2");
  const d = expr("matrix.d").equals("4");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const r = expr("matrix.r").equals("1");
  const w = expr("matrix.w").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");

  const chk = step({
    id: "nws_chk",
    name: "NWS_Chk",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const untypedChk = expr("steps.nws_chk.outputs.ok").equals("true");
  const rawOrWithWrapper = new ExpressionValue(
    b.or(untypedChk).toExpression(),
    chk,
  ).not();
  const orWrapper = b.or(untypedChk).not().and(rawOrWithWrapper).not();
  const andWithOrWrapper = orWrapper.and(untypedChk);
  const notOrInner = b.or(untypedChk.and(d));
  const notOrWrapper = notOrInner.not()[internal.withSources](new Set([chk]));
  const untypedNot = untypedChk.and(d).not();
  const wrappedNot = untypedNot.and(
    new ExpressionValue(untypedChk.and(d).toExpression(), chk).not(),
  );
  const untypedOrD = b.or(untypedChk.and(d));
  const orDWrapper = untypedOrD.not().and(
    new ExpressionValue(untypedOrD.toExpression(), chk).not(),
  ).not();
  const t = step({ id: "nws_t", name: "NWS_T", run: "t" });

  for (
    const items of [
      // 1. Phase A strict-subset absorption
      [step.if(untypedChk)(t), step.if(andWithOrWrapper)(t)],
      // 2. tryComplementMerge with nested || wrapper
      [
        step.if(andWithOrWrapper)(t),
        step.if(untypedChk.and(b.or(untypedChk).not()))(t),
      ],
      // 3. tryComplementMerge with NotCondition wrapper over non-flattening disjunction
      [
        step.if(untypedChk.and(notOrWrapper))(t),
        step.if(untypedChk.and(notOrInner))(t),
      ],
      // 4. Phase B findOrCover
      [
        step.if(untypedChk.and(a))(t),
        step.if(untypedChk.and(b))(t),
        step.if(untypedChk.and(a.or(b)).and(orWrapper))(t),
      ],
      // 5. Phase C disjunctive-child absorption
      [
        step.if(x.and(untypedChk.or(p)))(t),
        step.if(x.and(orWrapper).and(untypedChk))(t),
        step.if(w)(t),
      ],
      // 6. extractCommonFactors filtered.length === 0
      [
        step.if(x.and(untypedChk))(t),
        step.if(x.and(untypedChk).and(orWrapper))(t),
      ],
      // 7. extractCommonFactors remainder tautology while common survives
      [
        step.if(untypedChk.and(k.and(p.not()).or(k.not())))(t),
        step.if(untypedChk.and(k).and(p))(t),
        step.if(untypedChk.and(orWrapper))(t),
      ],
      // 8. Phase A transitive chain with NotCondition wrapper
      [
        step.if(untypedNot.and(untypedChk))(t),
        step.if(wrappedNot.and(untypedChk).and(y))(t),
        step.if(untypedChk)(t),
      ],
      // 9. Phase A transitive chain with nested || wrapper
      [
        step.if(untypedOrD.and(untypedChk))(t),
        step.if(orDWrapper.and(untypedChk).and(y))(t),
        step.if(untypedChk)(t),
      ],
      // 10. Phase C transitive chain with NotCondition wrapper
      [
        step.if(untypedNot.and(untypedChk.or(q)).and(p))(t),
        step.if(wrappedNot.and(untypedChk).and(p))(t),
        step.if(untypedChk.or(q).and(p.or(r)))(t),
      ],
    ]
  ) {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: NWS_Chk\n        id: nws_chk");
      assertEquals(
        out.indexOf("- name: NWS_Chk\n") < out.indexOf("- name: NWS_T\n"),
        true,
      );
    }
  }

  // positive check: when a wrapper-bearing child matches the surviving cover,
  // Phase A still absorbs a cyclic extra term and keeps the wrapper source
  {
    const wSrc = step({ id: "nws_wsrc", name: "NWS_WSrc", run: "w" });
    const wrappedAb = a.or(b)[internal.withSources](new Set([wSrc]));
    const c = step({ id: "nws_c", name: "NWS_C", run: "c", outputs: ["c"] });
    const cyc = step({
      id: "nws_cyc",
      name: "NWS_Cyc",
      if: c.outputs.c.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const out = stepsYaml([
      step.if(wrappedAb)(c),
      step.if(wrappedAb.and(cyc.outputs.v.equals("1")))(c),
    ]);
    assertStringIncludes(out, "- name: NWS_WSrc\n        id: nws_wsrc");
    assertEquals(out.includes("- name: NWS_Cyc\n"), false);
    assertEquals(out.includes("steps.nws_cyc.outputs.v"), false);
  }
});

Deno.test("whole-compound RawCondition sources transfer onto surviving compounds across absorption", () => {
  setup();
  const chk = step({
    id: "wc_chk",
    name: "WC_Chk",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const drop = step({
    id: "wc_drop",
    name: "WC_Drop",
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const a = expr("matrix.a").equals("1");
  const d = expr("matrix.d").equals("4");
  const q = expr("matrix.q").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("2");
  const untypedChk = expr("steps.wc_chk.outputs.ok").equals("true");
  const dropLeaf = drop.outputs.v.equals("1");
  const ab = a.and(untypedChk);
  const aOrChk = a.or(untypedChk);
  const rawAB = new ExpressionValue(ab.toExpression(), chk);
  const rawAOrChk = new ExpressionValue(aOrChk.toExpression(), chk);

  // 1. deduplicatedLogical || absorption directly via .or() (both orders)
  {
    const t = step({ id: "wc_t1", name: "WC_T1", run: "t" });
    for (
      const cond of [
        ab.or(toCondition(rawAB).and(d).and(dropLeaf)),
        toCondition(rawAB).and(d).and(dropLeaf).or(ab),
      ]
    ) {
      const out = stepsYaml([step.if(cond)(t)]);
      assertStringIncludes(out, "- name: WC_Chk\n        id: wc_chk");
      assertEquals(out.includes("- name: WC_Drop\n"), false);
      assertEquals(
        out.indexOf("- name: WC_Chk\n") < out.indexOf("- name: WC_T1\n"),
        true,
      );
    }
  }

  // 2. deduplicatedLogical && absorption via ctx.and(config.if) (both orders)
  {
    const t = step({ id: "wc_t2", name: "WC_T2", if: aOrChk, run: "t" });
    const items: StepLike[] = [
      step.if(rawAOrChk)(t),
      step.if(d.and(dropLeaf))(t),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: WC_Chk\n        id: wc_chk");
      assertEquals(out.includes("- name: WC_Drop\n"), false);
      assertEquals(
        out.indexOf("- name: WC_Chk\n") < out.indexOf("- name: WC_T2\n"),
        true,
      );
    }
  }

  // 3. runAbsorptionPass + disjunctiveImplies (both orders)
  {
    const t = step({ id: "wc_t3", name: "WC_T3", run: "t" });
    const items: StepLike[] = [
      step.if(x)(t),
      step.if(ab)(t),
      step.if(x).if(rawAB).if(q).if(dropLeaf)(t),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: WC_Chk\n        id: wc_chk");
      assertEquals(out.includes("- name: WC_Drop\n"), false);
      assertEquals(
        out.indexOf("- name: WC_Chk\n") < out.indexOf("- name: WC_T3\n"),
        true,
      );
    }
  }

  // 4. Phase B findOrCover where every OR-branch is a whole-compound RawCondition
  {
    const cd = x.and(y);
    const rawCD = new ExpressionValue(cd.toExpression(), chk);
    const t = step({ id: "wc_t4", name: "WC_T4", run: "t" });
    const items: StepLike[] = [
      step.if(ab)(t),
      step.if(cd)(t),
      step.if(toCondition(rawAB).or(toCondition(rawCD))).if(q).if(dropLeaf)(t),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: WC_Chk\n        id: wc_chk");
      assertEquals(out.includes("- name: WC_Drop\n"), false);
      assertEquals(
        out.indexOf("- name: WC_Chk\n") < out.indexOf("- name: WC_T4\n"),
        true,
      );
    }
  }

  // 5. inner RawCondition upgrade alongside whole-compound RawCondition donor
  //    in Phase A and Phase B preserves both sources across parenthesization change
  {
    const dep = step({
      id: "wc_dep",
      name: "WC_Dep",
      run: "echo a=1 >> $GITHUB_OUTPUT",
      outputs: ["a"],
    });
    const rawNot = expr("steps.wc_dep.outputs.a == '1' && matrix.b == '2'")
      .not();
    const structNot = dep.outputs.a
      .equals("1")
      .and(expr("matrix.b").equals("2"))
      .not();
    const target = rawNot.and(untypedChk);
    const rawTarget = new ExpressionValue(target.toExpression(), chk);

    // Phase A
    const tA = step({ id: "wc_ta", name: "WC_TA", run: "t" });
    const itemsA: StepLike[] = [
      step.if(d)(tA),
      step.if(target)(tA),
      step.if(d).if(structNot).if(untypedChk).if(dropLeaf)(tA),
      step.if(d).if(rawTarget).if(dropLeaf)(tA),
    ];
    for (const list of [itemsA, [...itemsA].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: WC_Chk\n        id: wc_chk");
      assertStringIncludes(out, "- name: WC_Dep\n        id: wc_dep");
      assertEquals(out.includes("- name: WC_Drop\n"), false);
    }

    // Phase B
    const tB = step({ id: "wc_tb", name: "WC_TB", run: "t" });
    const itemsB: StepLike[] = [
      step.if(target)(tB),
      step.if(y)(tB),
      step.if(toCondition(rawTarget).or(y)).if(structNot).if(dropLeaf)(tB),
    ];
    for (const list of [itemsB, [...itemsB].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: WC_Chk\n        id: wc_chk");
      assertStringIncludes(out, "- name: WC_Dep\n        id: wc_dep");
      assertEquals(out.includes("- name: WC_Drop\n"), false);
    }
  }

  // 6. cross-job Job source preserved in needs:
  {
    const js = step({
      id: "wc_js",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const jobA = job("job_a", {
      runsOn: "ubuntu-latest",
      steps: [js],
      outputs: { ok: js.outputs.ok },
    });
    const jobAB = a.and(expr("needs.job_a.outputs.ok").equals("true"));
    const rawJobAB = new ExpressionValue(jobAB.toExpression(), jobA);
    const t = step({ id: "wc_t5", name: "WC_T5", run: "t" });
    const out = workflow({
      name: "CI",
      on: ["push"],
      jobs: [
        jobA,
        job("build", {
          runsOn: "ubuntu-latest",
          steps: [
            step.if(jobAB)(t),
            step.if(rawJobAB).if(d)(t),
          ],
        }),
      ],
    }).toYamlString();
    assertStringIncludes(out, "needs:\n      - job_a");
  }
});

Deno.test("factoring, complement merge, and absorption transfer matching leaf sources onto surviving untyped expressions", () => {
  setup();
  const chk = step({
    id: "ls_chk",
    name: "LS_Chk",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const drop = step({
    id: "ls_drop",
    name: "LS_Drop",
    run: "echo v=1 >> $GITHUB_OUTPUT",
    outputs: ["v"],
  });
  const untypedChk = expr("steps.ls_chk.outputs.ok").equals("true");
  const typedChk = chk.outputs.ok.equals("true");
  const dropLeaf = drop.outputs.v.equals("1");
  const b = expr("matrix.b").equals("1");
  const d = expr("matrix.d").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const w = expr("matrix.w").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const shared = untypedChk.or(z);
  const failure = conditions.status.failure();
  const t = step({ id: "ls_t", name: "LS_T", run: "t" });

  const innerWithChk = b.or(typedChk.and(d).and(dropLeaf));

  const cases: StepLike[][] = [
    // 1. extractCommonFactors remainder absorption
    [
      step.if(shared.and(k))(t),
      step.if(shared.and(y.or(k.and(typedChk).and(dropLeaf))))(t),
    ],
    // 2. extractCommonFactors remainder tautology
    [
      step.if(shared.and(k).and(p))(t),
      step.if(shared.and(k.and(p.not()).or(k.not())))(t),
      step.if(shared.and(typedChk.and(dropLeaf).or(y)))(t),
    ],
    // 3. extractCommonFactors remainder tautology with status check in common
    //    and a distinct status check in remainders so remainders collapse to always()
    [
      step.if(shared.and(failure).and(k).and(p))(t),
      step.if(shared.and(failure).and(k.and(p.not()).or(k.not())))(t),
      step.if(
        shared.and(failure).and(
          conditions.status.cancelled().or(typedChk.and(dropLeaf)),
        ),
      )(t),
    ],
    // 4. extractCommonFactors remainder tautology with always() absorbs status sub-branch
    [
      step.if(shared.and(conditions.status.always()).and(k).and(p))(t),
      step.if(
        shared.and(conditions.status.always()).and(k.and(p.not()).or(k.not())),
      )(t),
      step.if(shared.and(failure.or(typedChk.and(dropLeaf))))(t),
    ],
    // 5. tryComplementMerge with typed leaf inside cancelled complementary term
    [
      step.if(untypedChk.and(innerWithChk))(t),
      step.if(untypedChk.and(innerWithChk.not()))(t),
    ],
    // 6. complementEliminate cross-branch drop while sibling keeps untypedChk
    [
      step.if(x.and(innerWithChk))(t),
      step.if(x.and(innerWithChk.not()))(t),
      step.if(untypedChk.and(w))(t),
    ],
    // 7. applyAbsorption with typed leaf inside negated dropped child
    [
      step.if(untypedChk)(t),
      step.if(untypedChk.and(innerWithChk.not()))(t),
    ],
    // 8. applyAbsorption cross-branch drop while sibling keeps untypedChk
    [
      step.if(x)(t),
      step.if(x.and(typedChk).and(dropLeaf))(t),
      step.if(untypedChk.and(w))(t),
    ],
    // 9. simplifyFactoredGroups cross-branch drop while non-group sibling keeps untypedChk
    [
      step.if(untypedChk.and(w))(t),
      step.if(x.and(k))(t),
      step.if(x.and(y.or(k.and(typedChk).and(dropLeaf))))(t),
    ],
    // 10. tryComplementMerge matching intermediate same-op AST subtree via RawCondition
    [
      step.if(
        x.and(untypedChk).and(w).and(
          b.or(
            toCondition(
              new ExpressionValue(x.and(untypedChk).toExpression(), chk),
            ),
          ),
        ),
      )(t),
      step.if(
        x.and(untypedChk).and(w).and(
          b.or(
            toCondition(
              new ExpressionValue(x.and(untypedChk).toExpression(), chk),
            ),
          ).not(),
        ),
      )(t),
    ],
  ];

  for (const items of cases) {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: LS_Chk\n        id: ls_chk");
      assertEquals(out.includes("- name: LS_Drop\n"), false);
      assertEquals(
        out.indexOf("- name: LS_Chk\n") < out.indexOf("- name: LS_T\n"),
        true,
      );
    }
  }

  // 11. cross-job Job source preserved in needs:
  {
    const js = step({
      id: "ls_js",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const jobA = job("job_a", {
      runsOn: "ubuntu-latest",
      steps: [js],
      outputs: { ok: js.outputs.ok },
    });
    const untypedJob = expr("needs.job_a.outputs.ok").equals("true");
    const typedJob = jobA.outputs.ok.equals("true");
    const jobShared = untypedJob.or(z);
    const out = workflow({
      name: "CI",
      on: ["push"],
      jobs: [
        jobA,
        job("build", {
          runsOn: "ubuntu-latest",
          steps: [
            step.if(jobShared.and(k))(t),
            step.if(jobShared.and(y.or(k.and(typedJob))))(t),
          ],
        }),
      ],
    }).toYamlString();
    assertStringIncludes(out, "needs:\n      - job_a");
  }

  // 12. partially-typed leaf (one typed operand + one untyped operand) inherits
  //     only the missing step source
  {
    const aStep = step({
      id: "ls_a",
      name: "LS_A",
      run: "echo x=true >> $GITHUB_OUTPUT",
      outputs: ["x"],
    });
    const partial = aStep.outputs.x.equals(expr("steps.ls_chk.outputs.ok"));
    const full = aStep.outputs.x.equals(chk.outputs.ok);
    const partialShared = partial.or(z);
    const tPart = step({ id: "ls_tp", name: "LS_TP", run: "t" });
    const out = stepsYaml([
      step.if(partialShared.and(k))(tPart),
      step.if(partialShared.and(y.or(k.and(full).and(dropLeaf))))(tPart),
    ]);
    assertStringIncludes(out, "- name: LS_A\n        id: ls_a");
    assertStringIncludes(out, "- name: LS_Chk\n        id: ls_chk");
    assertEquals(out.includes("- name: LS_Drop\n"), false);
  }

  // 13. dropped/cancelled StepRef modifiers (dependsOn creating a cycle) are
  //     not resurrected onto surviving plain or untyped references to the same step
  {
    const m = step({
      id: "ls_m",
      name: "LS_M",
      run: "echo m=1 >> $GITHUB_OUTPUT",
      outputs: ["m"],
    });
    const tCyc = step({ id: "ls_tcyc", name: "LS_TCyc", run: "t" });
    const refM = step.dependsOn(tCyc)(m);
    const untypedM = expr("steps.ls_m.outputs.m").equals("1");
    const mShared = m.outputs.m.equals("1").or(z);
    const untypedMShared = untypedM.or(z);
    const innerRefM = b.or(refM.outputs.m.equals("1").and(d));

    for (
      const items of [
        // extractCommonFactors with typed m + absorbed refM
        [
          step.if(mShared.and(k))(tCyc),
          step.if(mShared.and(y.or(k.and(refM.outputs.m.equals("1")))))(tCyc),
        ],
        // extractCommonFactors with untyped m + absorbed refM (pulls plain m, not refM's dependsOn)
        [
          step.if(untypedMShared.and(k))(tCyc),
          step.if(untypedMShared.and(y.or(k.and(refM.outputs.m.equals("1")))))(
            tCyc,
          ),
        ],
        // tryComplementMerge with typed m + cancelled refM
        [
          step.if(m.outputs.m.equals("1").and(innerRefM))(tCyc),
          step.if(m.outputs.m.equals("1").and(innerRefM.not()))(tCyc),
        ],
        // tryComplementMerge with untyped m + cancelled refM
        [
          step.if(untypedM.and(innerRefM))(tCyc),
          step.if(untypedM.and(innerRefM.not()))(tCyc),
        ],
      ]
    ) {
      const out = stepsYaml(items);
      assertStringIncludes(out, "- name: LS_M\n        id: ls_m");
      assertEquals(
        out.indexOf("- name: LS_M\n") < out.indexOf("- name: LS_TCyc\n"),
        true,
      );
    }
  }
});

Deno.test("runAbsorptionPass re-runs Phase B OR-cover after Phase B and Phase C RawCondition upgrades", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const k = expr("matrix.k").equals("1");
  const m = expr("matrix.m").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const r = expr("matrix.r").equals("1");
  const u = expr("matrix.u").equals("1");
  const v = expr("matrix.v").equals("1");

  // 1. Phase B -> Phase B: a later OR-covered branch upgrades a RawCondition in
  //    an earlier surviving branch, unlocking its OR-cover in both orders
  {
    const c = step({ id: "pb_c1", name: "PB_C1", run: "c", outputs: ["c"] });
    const cyc = step({
      id: "pb_cyc1",
      name: "PB_Cyc1",
      if: c.outputs.c.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const items: StepLike[] = [
      step.if(p.or(q)).if("matrix.a == '1' || matrix.b == '1'").if(
        cyc.outputs.v.equals("1"),
      )(c),
      step.if(a)(c),
      step.if(b)(c),
      step.if(u)(c),
      step.if(v)(c),
      step.if(p.and(u.or(v)).and(a.or(b)).and(cyc.outputs.v.equals("1")))(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PB_C1\n        id: pb_c1");
      assertEquals(out.includes("- name: PB_Cyc1\n"), false);
      assertEquals(out.includes("steps.pb_cyc1.outputs.v"), false);
    }
  }

  // 2. Phase C -> Phase B: a Phase C absorption upgrades a RawCondition in a
  //    surviving branch into a disjunction covered by multiple surviving branches
  {
    const c = step({ id: "pb_c2", name: "PB_C2", run: "c", outputs: ["c"] });
    const cyc = step({
      id: "pb_cyc2",
      name: "PB_Cyc2",
      if: c.outputs.c.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const items: StepLike[] = [
      step.if(k.or(m)).if(p.or(q)).if("matrix.a == '1' || matrix.b == '1'").if(
        cyc.outputs.v.equals("1"),
      )(c),
      step.if(k.or(m).and(a))(c),
      step.if(p.or(q).and(b))(c),
      step.if(r.and(u.or(v)))(c),
      step.if(
        r.and(m).and(p).and(u).and(a.or(b)).and(cyc.outputs.v.equals("1")),
      )(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PB_C2\n        id: pb_c2");
      assertEquals(out.includes("- name: PB_Cyc2\n"), false);
      assertEquals(out.includes("steps.pb_cyc2.outputs.v"), false);
    }
  }

  // 3. Phase C -> Phase B under preserveStatusChecks = true rerun:
  //    Pass 1 drops all status-check branches so applyAbsorption reruns with
  //    preserveStatusChecks = true, where Phase C -> Phase B absorbs the cyclic
  //    status branch and transfers its exclusive StepRef modifier onto the
  //    surviving status-check cover
  {
    const setupDep = step({ id: "pb_setup", name: "PB_Setup", run: "setup" });
    const chk = step({
      id: "pb_chk",
      name: "PB_Chk",
      run: "echo ok=true >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const refChk = step.dependsOn(setupDep)(chk);
    const untypedChk = expr("steps.pb_chk.outputs.ok").equals("true");
    const typedRefChk = refChk.outputs.ok.equals("true");
    const failure = conditions.status.failure();
    const c = step({ id: "pb_c3", name: "PB_C3", run: "c", outputs: ["c"] });
    const cyc = step({
      id: "pb_cyc3",
      name: "PB_Cyc3",
      if: c.outputs.c.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const items: StepLike[] = [
      step.if(typedRefChk.or(m)).if(p.or(q)).if(
        "matrix.a == '1' || matrix.b == '1'",
      ).if(failure).if(cyc.outputs.v.equals("1"))(c),
      step.if(untypedChk.or(m).and(a).and(failure))(c),
      step.if(p.or(q).and(b).and(failure))(c),
      step.if(r.and(u.or(v)).and(failure))(c),
      step.if(r.and(u.or(v)))(c),
      step.if(
        r.and(m).and(p).and(u).and(a.or(b)).and(failure).and(
          cyc.outputs.v.equals("1"),
        ),
      )(c),
      step.if(untypedChk.or(m).and(a))(c),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PB_Setup\n        id: pb_setup");
      assertStringIncludes(out, "- name: PB_Chk\n        id: pb_chk");
      assertStringIncludes(out, "failure()");
      assertEquals(out.includes("- name: PB_Cyc3\n"), false);
      assertEquals(out.includes("steps.pb_cyc3.outputs.v"), false);
      assertEquals(
        out.indexOf("- name: PB_Setup\n") < out.indexOf("- name: PB_Chk\n") &&
          out.indexOf("- name: PB_Chk\n") < out.indexOf("- name: PB_C3\n"),
        true,
      );
    }
    // separate non-status `p || q && b` keeps PB_Cyc3 live when failure() && b && !a
    assertThrows(
      () =>
        stepsYaml([
          step.if(typedRefChk.or(m)).if(p.or(q)).if(
            "matrix.a == '1' || matrix.b == '1'",
          ).if(failure).if(cyc.outputs.v.equals("1"))(c),
          step.if(untypedChk.or(m).and(a).and(failure))(c),
          step.if(p.or(q).and(b))(c),
          step.if(r.and(u.or(v)).and(failure))(c),
          step.if(r.and(u.or(v)))(c),
          step.if(
            r.and(m).and(p).and(u).and(a.or(b)).and(failure).and(
              cyc.outputs.v.equals("1"),
            ),
          )(c),
          step.if(untypedChk.or(m).and(a))(c),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 4. immediate propagation of Phase A donors during Phase B preserves outer
  //    parenthesization-sensitive sources and wrapper-only sources regardless of
  //    branch order
  {
    const w = expr("matrix.w").equals("1");
    const x = expr("matrix.x").equals("1");
    const y = expr("matrix.y").equals("1");
    const z = expr("matrix.z").equals("1");
    const cExpr = expr("matrix.c").equals("1");

    // 4a. parenthesization-sensitive Phase A donor matches before j2 drops parens
    const outerSrc = step({ id: "pb_outer", name: "PB_Outer", run: "outer" });
    const t4a = step({ id: "pb_t4a", name: "PB_T4A", run: "t" });
    const rawPQ = toCondition("matrix.p == '1' || matrix.q == '1'");
    const rawAB = toCondition("matrix.a == '1' || matrix.b == '1'");
    const rawABOrC = rawAB.or(cExpr);
    const rawOuter = toCondition(
      new ExpressionValue(rawABOrC.toExpression(), outerSrc),
    );
    const items4a: StepLike[] = [
      step.if(p.and(z))(t4a),
      step.if(p.and(z).and(rawOuter))(t4a),
      step.if(rawPQ.and(rawABOrC))(t4a),
      step.if(u)(t4a),
      step.if(v)(t4a),
      step.if(w)(t4a),
      step.if(y)(t4a),
      step.if(p.or(q).and(cExpr).and(u.or(v)))(t4a),
      step.if(p.and(a.or(b)).and(w.or(y)))(t4a),
    ];
    for (const list of [items4a, [...items4a].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PB_Outer\n        id: pb_outer");
      assertEquals(
        out.indexOf("- name: PB_Outer\n") < out.indexOf("- name: PB_T4A\n"),
        true,
      );
    }

    // 4b. wrapper-only source from Phase A donor attaches before same-sweep
    //     Phase B can absorb the unlocked branch
    const wrapSrc = step({ id: "pb_wrap", name: "PB_Wrap", run: "wrap" });
    const t4b = step({ id: "pb_t4b", name: "PB_T4B", run: "t" });
    const rawXOrY = toCondition(
      new ExpressionValue(x.or(y).toExpression(), wrapSrc),
    );
    const items4b: StepLike[] = [
      step.if(p.and(z))(t4b),
      step.if(p.and(z).and(rawXOrY))(t4b),
      step.if(p.or(q).or(r).and(x))(t4b),
      step.if(p.or(q).or(r).and(y))(t4b),
      step.if(u)(t4b),
      step.if(v)(t4b),
      step.if(p.or(q).and(r).and(x).and(u.or(v)))(t4b),
      step.if(rawPQ.or(r).and(x.or(y)))(t4b),
    ];
    for (const list of [items4b, [...items4b].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(out, "- name: PB_Wrap\n        id: pb_wrap");
      assertEquals(
        out.indexOf("- name: PB_Wrap\n") < out.indexOf("- name: PB_T4B\n"),
        true,
      );
    }
  }
});

Deno.test("coversCondition preserves wrapper-only sources when checking status-check subsumption", () => {
  setup();
  const js = step({
    id: "cw_js",
    run: "echo ok=true >> $GITHUB_OUTPUT",
    outputs: ["ok"],
  });
  const jSrc = job("cw_j_src", {
    runsOn: "ubuntu-latest",
    steps: [js],
    outputs: { ok: js.outputs.ok },
  });
  const wrapWithJob = (cond: Condition) => {
    const rawNot = new ExpressionValue(cond.toExpression(), jSrc).not();
    return cond.not().and(rawNot).not();
  };

  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const cExpr = expr("matrix.c").equals("1");
  const dExpr = expr("matrix.d").equals("1");
  const p = expr("matrix.p").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const failure = conditions.status.failure();

  const buildDiamond = (
    extraArms: (
      stepA: Step<string>,
      stepE: Step<string>,
    ) => StepLike[],
    extraMain: (
      stepA: Step<string>,
      stepC: Step<string>,
      stepE: Step<string>,
    ) => StepLike[] = (stepA, stepC, stepE) => [
      step.if(a.and(failure)).dependsOn(stepC, stepE)(stepA),
    ],
  ) => {
    const stepA = step({ id: "cw_a", name: "CW_A", run: "a", outputs: ["a"] });
    const stepB = step({
      id: "cw_b",
      name: "CW_B",
      if: stepA.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const stepD = step({ id: "cw_d", name: "CW_D", run: "d", outputs: ["d"] });
    const dRef = step.if(stepB.outputs.b.equals("1"))(stepD);
    const stepC = step({
      id: "cw_c",
      name: "CW_C",
      if: dRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const stepE = step({
      id: "cw_e",
      name: "CW_E",
      if: stepD.outputs.d.equals("1"),
      run: "e",
      outputs: ["e"],
    });
    const items: StepLike[] = [
      ...extraMain(stepA, stepC, stepE),
      ...extraArms(stepA, stepE),
    ];
    return workflow({
      name: "CI",
      on: ["push"],
      jobs: [
        jSrc,
        job("main", { runsOn: "ubuntu-latest", steps: items }),
      ],
    }).toYamlString();
  };

  // 1. &&-level wrapper on status branch (`(a && failure() && b)[wrapper jSrc]`)
  {
    const andWrapper = wrapWithJob(a.and(failure).and(b));
    const out = buildDiamond((stepA, stepE) => [
      step.if(a).dependsOn(stepE)(stepA),
      step.if(andWrapper).dependsOn(stepE)(stepA),
    ]);
    assertStringIncludes(out, "needs:\n      - cw_j_src");
    assertEquals(out.includes("- name: CW_B\n"), false);
  }

  // 2. nested ||-level wrapper on status branch (`a && failure() && (b || c)[wrapper jSrc]`)
  {
    const orWrapper = wrapWithJob(b.or(cExpr));
    const out = buildDiamond((stepA, stepE) => [
      step.if(a).dependsOn(stepE)(stepA),
      step.if(a.and(failure).and(orWrapper)).dependsOn(stepE)(stepA),
    ]);
    assertStringIncludes(out, "needs:\n      - cw_j_src");
    assertEquals(out.includes("- name: CW_B\n"), false);
  }

  // 3. distributeStatusDisjuncts:
  //    3a. wrapper-free status disjunct carrying a nested &&-wrapper branch
  //    3b. ||-wrapped status disjunct
  {
    const bdWrap = wrapWithJob(b.and(dExpr));
    const out1 = buildDiamond((stepA, stepE) => [
      step.if(a).dependsOn(stepE)(stepA),
      step.if(a.and(cExpr.and(failure).or(bdWrap))).dependsOn(stepE)(stepA),
    ]);
    assertStringIncludes(out1, "needs:\n      - cw_j_src");
    assertEquals(out1.includes("- name: CW_B\n"), false);

    const statusOrWrapper = wrapWithJob(b.or(cExpr.and(failure)));
    const out2 = buildDiamond((stepA, stepE) => [
      step.if(a).dependsOn(stepE)(stepA),
      step.if(a.and(statusOrWrapper)).dependsOn(stepE)(stepA),
    ]);
    assertStringIncludes(out2, "needs:\n      - cw_j_src");
    assertEquals(out2.includes("- name: CW_B\n"), false);
  }

  // 4. top-level ||-wrapper containing status branch (`(d || (a && failure() && b))[wrapper jSrc]`)
  {
    const topOrWrapper = wrapWithJob(dExpr.or(a.and(failure).and(b)));
    const out = buildDiamond((stepA, stepE) => [
      step.if(a).dependsOn(stepE)(stepA),
      step.if(topOrWrapper).dependsOn(stepE)(stepA),
    ]);
    assertStringIncludes(out, "needs:\n      - cw_j_src");
    assertEquals(out.includes("- name: CW_B\n"), false);
  }

  // 5. Phase C only runs on pre-distribution / pre-expansion branches:
  //    5a. `x && (a || b) && failure() && d` survives alongside `x && (a || b || c)[||-w]`
  //    5b. `x && y && (a || (b && failure()))` survives alongside `x && (a || b || c)[||-w]`
  //    (extra `z` branch prevents Step 8 factoring / top-level `||`-wrapper hoisting)
  {
    const abcWrap = wrapWithJob(a.or(b).or(cExpr));
    const out5a = buildDiamond(
      (stepA, stepE) => [
        step.if(x.and(abcWrap)).dependsOn(stepE)(stepA),
        step.if(x.and(a.or(b)).and(failure).and(dExpr)).dependsOn(stepE)(stepA),
        step.if(z).dependsOn(stepE)(stepA),
      ],
      (stepA, stepC, stepE) => [
        step.if(x.and(a).and(failure)).dependsOn(stepC, stepE)(stepA),
      ],
    );
    assertStringIncludes(out5a, "needs:\n      - cw_j_src");
    assertEquals(out5a.includes("- name: CW_B\n"), false);

    const out5b = buildDiamond(
      (stepA, stepE) => [
        step.if(x.and(abcWrap)).dependsOn(stepE)(stepA),
        step.if(x.and(y).and(a.or(b.and(failure)))).dependsOn(stepE)(stepA),
        step.if(z).dependsOn(stepE)(stepA),
      ],
      (stepA, stepC, stepE) => [
        step.if(x.and(a).and(failure)).dependsOn(stepC, stepE)(stepA),
      ],
    );
    assertStringIncludes(out5b, "needs:\n      - cw_j_src");
    assertEquals(out5b.includes("- name: CW_B\n"), false);
  }

  // 6. multi-contributor collectAbsorptionNonStatus:
  //    6a. non-status &&-wrappers (`(q && p)[&&-w]`, `(q && !p)[&&-w]`) and
  //        order-independent duplicate merge (`q && p` before `(q && p)[&&-w]`)
  //        do not falsely resolve `q` and subsume `q && failure()`
  //    6b. trySubsumedResolve preserves `||`-wrappers on `conj` (`p` +
  //        `(q || u)[||-w] && !p` -> `(q || u)[||-w]` does not flatten to `q`
  //        and subsume `(q || z) && failure()` alongside `z`)
  //    6c. unwrapped counterparts genuinely resolve and throw Cycle
  {
    const q = expr("matrix.q").equals("1");
    const u = expr("matrix.u").equals("1");
    const qpWrap = wrapWithJob(q.and(p));
    const qNotPWrap = wrapWithJob(q.and(p.not()));
    const orWrap = wrapWithJob(q.or(u));
    const runCollectCase = (
      mode:
        | "wrapped"
        | "dup"
        | "unwrapped"
        | "orwrap"
        | "or_unwrapped",
    ) => {
      const a1 = step({
        id: "cw_a1",
        name: "CW_A1",
        run: "a1",
        outputs: ["o"],
      });
      const m0 = step({
        id: "cw_m0",
        name: "CW_M0",
        run: "m0",
        outputs: ["o"],
      });
      const m1 = step({
        id: "cw_m1",
        name: "CW_M1",
        run: "m1",
        outputs: ["o"],
      });
      const m2 = step({
        id: "cw_m2",
        name: "CW_M2",
        run: "m2",
        outputs: ["o"],
      });
      const m3 = step({ id: "cw_m3", name: "CW_M3", run: "m3" });
      const m5 = step({
        id: "cw_m5",
        name: "CW_M5",
        run: "m5",
        outputs: ["o"],
      });
      const m6 = step({
        id: "cw_m6",
        name: "CW_M6",
        run: "m6",
        outputs: ["o"],
      });
      const d = step({ id: "cw_d6", name: "CW_D6", run: "d", outputs: ["d"] });
      const e1 = step({
        id: "cw_e1",
        name: "CW_E1",
        if: d.outputs.d.equals("1"),
        run: "e1",
      });
      const bStep = step({
        id: "cw_b6",
        name: "CW_B6",
        if: a1.outputs.o
          .equals("1")
          .and(m0.outputs.o.equals("1"))
          .and(m1.outputs.o.equals("1"))
          .and(m2.outputs.o.equals("1"))
          .and(m5.outputs.o.equals("1"))
          .and(m6.outputs.o.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(x.and(bStep.outputs.b.equals("1")))(d);
      const cStep = step({
        id: "cw_c6",
        name: "CW_C6",
        if: dRef.outputs.d.equals("1"),
        run: "c",
      });
      const nStep = step({ id: "cw_n6", name: "CW_N6", run: "n" });
      const nRef = nStep.dependsOn(step.if(x.and(failure))(cStep));
      const isOr = mode === "orwrap" || mode === "or_unwrapped";
      const items: StepLike[] = [
        step.if(isOr ? q.or(z).and(failure) : q.and(failure)).dependsOn(
          m3.dependsOn(nRef),
        )(a1),
        step.if(y).dependsOn(e1)(a1),
        step.if(x.and(failure))(e1),
        ...(mode === "wrapped"
          ? [
            step.if(qpWrap).dependsOn(nStep)(m0),
            step.if(q.not().and(p)).dependsOn(nStep)(m1),
            step.if(qNotPWrap).dependsOn(nStep)(m2),
            step.if(z.and(failure)).dependsOn(nRef)(m5),
            step.if(x).dependsOn(nRef)(m6),
          ]
          : mode === "dup"
          ? [
            step.if(q.and(p)).dependsOn(nStep)(m0),
            step.if(q.not().and(p)).dependsOn(nStep)(m1),
            step.if(qNotPWrap).dependsOn(nStep)(m2),
            step.if(qpWrap).dependsOn(nStep)(m2),
            step.if(z.and(failure)).dependsOn(nRef)(m5),
            step.if(x).dependsOn(nRef)(m6),
          ]
          : mode === "unwrapped"
          ? [
            step.if(q.and(p)).dependsOn(nStep)(m0),
            step.if(q.not().and(p)).dependsOn(nStep)(m1),
            step.if(q.and(p.not())).dependsOn(nStep)(m2),
            step.if(z.and(failure)).dependsOn(nRef)(m5),
            step.if(x).dependsOn(nRef)(m6),
          ]
          : mode === "orwrap"
          ? [
            step.if(p).dependsOn(nStep)(m0),
            step.if(orWrap.and(p.not())).dependsOn(nStep)(m1),
            step.if(z).dependsOn(nStep)(m2),
            step.if(u.and(failure)).dependsOn(nRef)(m5),
            step.if(x).dependsOn(nRef)(m6),
          ]
          : [
            step.if(p).dependsOn(nStep)(m0),
            step.if(q.or(u).and(p.not())).dependsOn(nStep)(m1),
            step.if(z).dependsOn(nStep)(m2),
            step.if(u.and(failure)).dependsOn(nRef)(m5),
            step.if(x).dependsOn(nRef)(m6),
          ]),
      ];
      return workflow({
        name: "CI",
        on: ["push"],
        jobs: [jSrc, job("main", { runsOn: "ubuntu-latest", steps: items })],
      }).toYamlString();
    };

    // m6's bare `x` does not borrow `failure()` from a1's `q && failure()`, so
    // `a1` is not part of `m6`'s cover and every mode detects the cycle
    for (
      const mode of [
        "wrapped",
        "dup",
        "orwrap",
        "unwrapped",
        "or_unwrapped",
      ] as const
    ) {
      assertThrows(
        () => runCollectCase(mode),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 7. non-vacuous cyclic probes where `stepM -> stepC -> stepD -> stepB` is a
  //    real cycle and `stepA` drives predecessors of `stepM` whose forwarded
  //    conditions do NOT genuinely cover `a && failure()`:
  //    7a. `(a || !a)[||-w]` + `a && failure() && b` (must not synthesize always())
  //    7b. `(a || b || c)[||-w]` + `a && failure() && d` (Phase C subsumes status)
  for (
    const pair of [
      [wrapWithJob(a.or(a.not())), a.and(failure).and(b)],
      [wrapWithJob(a.or(b).or(cExpr)), a.and(failure).and(dExpr)],
    ] as const
  ) {
    assertThrows(
      () => {
        const stepA = step({
          id: "cw_pa",
          name: "CW_PA",
          run: "a",
          outputs: ["a"],
        });
        const stepB = step({
          id: "cw_pb",
          name: "CW_PB",
          if: stepA.outputs.a.equals("1"),
          run: "b",
          outputs: ["b"],
        });
        const stepD = step({
          id: "cw_pd",
          name: "CW_PD",
          run: "d",
          outputs: ["d"],
        });
        const dRef = step.if(stepB.outputs.b.equals("1"))(stepD);
        const stepC = step({
          id: "cw_pc",
          name: "CW_PC",
          if: dRef.outputs.d.equals("1"),
          run: "c",
          outputs: ["c"],
        });
        const stepE = step({
          id: "cw_pe",
          name: "CW_PE",
          if: stepD.outputs.d.equals("1"),
          run: "e",
          outputs: ["e"],
        });
        const stepM = step({ id: "cw_pm", name: "CW_PM", run: "m" });
        const p1 = step({ id: "cw_p1", name: "CW_P1", run: "p1" });
        const p2 = step({ id: "cw_p2", name: "CW_P2", run: "p2" });
        return workflow({
          name: "CI",
          on: ["push"],
          jobs: [
            jSrc,
            job("main", {
              runsOn: "ubuntu-latest",
              steps: [
                step.if(a.and(failure)).dependsOn(
                  step.dependsOn(stepC)(stepM),
                )(stepB),
                step.if(pair[0]).dependsOn(p1.dependsOn(stepM))(stepA),
                step.if(pair[1]).dependsOn(p2.dependsOn(stepM))(stepA),
                step.if(y).dependsOn(stepE)(stepA),
                step.if(a.and(failure))(stepE),
              ],
            }),
          ],
        }).toYamlString();
      },
      Error,
      "Cycle detected in step ordering",
    );
  }
});

Deno.test("causalStopNodes traverses Phase-2 predecessors when cur covers need in Phase 1", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const k = expr("matrix.k").equals("1");
  const w = expr("matrix.w").equals("1");
  const z = expr("matrix.z").equals("1");

  // 1. Phase-2 condition-source parent P2 -> cur when B also delivers `x` to
  //    cur in Phase 1; independent `E_ind` absorbs `x && !k` so `{P2}` alone
  //    cannot absorb `D -> B` and `P2` must stay in `stopNodes`
  {
    const d = step({ id: "cp2_d1", name: "CP2_D1", run: "d", outputs: ["d"] });
    const e2 = step({
      id: "cp2_e21",
      name: "CP2_E21",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const eInd = step({
      id: "cp2_ei1",
      name: "CP2_EI1",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const p2 = step({
      id: "cp2_p21",
      name: "CP2_P21",
      run: "p2",
      outputs: ["o"],
    });
    const b = step({
      id: "cp2_b1",
      name: "CP2_B1",
      if: p2.outputs.o.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const cur = step({
      id: "cp2_c1",
      name: "CP2_C1",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
      outputs: ["o"],
    });
    const items: StepLike[] = [
      step.if(x).dependsOn(cur)(b),
      step.if(x.and(cur.outputs.o.equals("1"))).dependsOn(step.if(k)(e2))(p2),
      step.if(x.and(k.not()))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.cp2_b1.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CP2_D1\n") < out.indexOf("- name: CP2_C1\n") &&
          out.indexOf("- name: CP2_C1\n") < out.indexOf("- name: CP2_B1\n") &&
          out.indexOf("- name: CP2_D1\n") < out.indexOf("- name: CP2_E21\n") &&
          out.indexOf("- name: CP2_E21\n") < out.indexOf("- name: CP2_P21\n") &&
          out.indexOf("- name: CP2_P21\n") < out.indexOf("- name: CP2_B1\n"),
        true,
      );
    }
    // cyclic counterparts: missing `eInd` leaves `x && !k` unabsorbed; removing
    // `cur.outputs.o` removes the acyclic `P2 -> cur` path so `B -> P2 -> E2`
    // stays in `avoidCycle`
    for (
      const bad of [
        [items[0], items[1]],
        [items[0], step.if(x).dependsOn(step.if(k)(e2))(p2), items[2]],
      ]
    ) {
      assertThrows(
        () => stepsYaml(bad),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. Phase-2 activated StepRef.dependencies (`mRef = step.dependsOn(cur)(m)`)
  //    when B also delivers `x` to cur in Phase 1
  {
    const d = step({ id: "cp2_d2", name: "CP2_D2", run: "d", outputs: ["d"] });
    const e2 = step({
      id: "cp2_e22",
      name: "CP2_E22",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const eInd = step({
      id: "cp2_ei2",
      name: "CP2_EI2",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const m = step({ id: "cp2_m2", name: "CP2_M2", run: "m", outputs: ["m"] });
    const p2 = step({
      id: "cp2_p22",
      name: "CP2_P22",
      run: "p2",
      outputs: ["o"],
    });
    const b = step({
      id: "cp2_b2",
      name: "CP2_B2",
      if: p2.outputs.o.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const cur = step({
      id: "cp2_c2",
      name: "CP2_C2",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
      outputs: ["o"],
    });
    const mRef = step.dependsOn(cur)(m);
    const items: StepLike[] = [
      step.if(x).dependsOn(cur)(b),
      step.if(x.and(mRef.outputs.m.equals("1"))).dependsOn(step.if(k)(e2))(p2),
      step.if(x.and(k.not()))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.cp2_b2.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CP2_D2\n") < out.indexOf("- name: CP2_C2\n") &&
          out.indexOf("- name: CP2_C2\n") < out.indexOf("- name: CP2_B2\n") &&
          out.indexOf("- name: CP2_D2\n") < out.indexOf("- name: CP2_E22\n") &&
          out.indexOf("- name: CP2_E22\n") < out.indexOf("- name: CP2_P22\n") &&
          out.indexOf("- name: CP2_P22\n") < out.indexOf("- name: CP2_B2\n"),
        true,
      );
    }
    for (
      const bad of [
        [items[0], items[1]],
        [
          items[0],
          step.if(x.and(m.outputs.m.equals("1"))).dependsOn(step.if(k)(e2))(p2),
          items[2],
        ],
      ]
    ) {
      assertThrows(
        () => stepsYaml(bad),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. Phase-1 dependsOn parent `M -> cur` widened from `z` to `x || z` in
  //    Phase 2 by `P2 -> M` while B delivers `x` to cur in Phase 1
  {
    const d = step({ id: "cp2_d3", name: "CP2_D3", run: "d", outputs: ["d"] });
    const e2 = step({
      id: "cp2_e23",
      name: "CP2_E23",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const eInd = step({
      id: "cp2_ei3",
      name: "CP2_EI3",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const m = step({ id: "cp2_m3", name: "CP2_M3", run: "m", outputs: ["m"] });
    const p2 = step({
      id: "cp2_p23",
      name: "CP2_P23",
      run: "p2",
      outputs: ["o"],
    });
    const b = step({
      id: "cp2_b3",
      name: "CP2_B3",
      if: p2.outputs.o.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const cur = step({
      id: "cp2_c3",
      name: "CP2_C3",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
      outputs: ["o"],
    });
    const items: StepLike[] = [
      step.if(x).dependsOn(cur)(b),
      step.if(z).dependsOn(cur)(m),
      step.if(z)(eInd),
      step.if(x.and(m.outputs.m.equals("1"))).dependsOn(step.if(k)(e2))(p2),
      step.if(x.and(k.not()))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.cp2_b3.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CP2_D3\n") < out.indexOf("- name: CP2_C3\n") &&
          out.indexOf("- name: CP2_C3\n") < out.indexOf("- name: CP2_M3\n") &&
          out.indexOf("- name: CP2_C3\n") < out.indexOf("- name: CP2_B3\n") &&
          out.indexOf("- name: CP2_D3\n") < out.indexOf("- name: CP2_E23\n") &&
          out.indexOf("- name: CP2_E23\n") < out.indexOf("- name: CP2_P23\n") &&
          out.indexOf("- name: CP2_P23\n") < out.indexOf("- name: CP2_B3\n"),
        true,
      );
    }
    assertThrows(
      () => stepsYaml([items[0], items[1], items[2], items[3]]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 4. Phase-1 parent `P1` (`x && k`) + Phase-2 parent `P2` (`x && !k`) form a
  //    split cover on `cur` while B delivers `x` to cur in Phase 1
  {
    const d = step({ id: "cp2_d4", name: "CP2_D4", run: "d", outputs: ["d"] });
    const e1 = step({
      id: "cp2_e14",
      name: "CP2_E14",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: "cp2_e24",
      name: "CP2_E24",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const eInd = step({
      id: "cp2_ei4",
      name: "CP2_EI4",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const p1 = step({
      id: "cp2_p14",
      name: "CP2_P14",
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: "cp2_p24",
      name: "CP2_P24",
      run: "p2",
      outputs: ["o"],
    });
    const b = step({
      id: "cp2_b4",
      name: "CP2_B4",
      if: p1.outputs.o.equals("1").and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const cur = step({
      id: "cp2_c4",
      name: "CP2_C4",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
      outputs: ["o"],
    });
    const items: StepLike[] = [
      step.if(x).dependsOn(cur)(b),
      step.if(x.and(k)).dependsOn(cur, e1)(p1),
      step.if(x.and(k.not()).and(cur.outputs.o.equals("1"))).dependsOn(
        step.if(w)(e2),
      )(p2),
      step.if(x.and(k.not()).and(w.not()))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.cp2_b4.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CP2_D4\n") < out.indexOf("- name: CP2_C4\n") &&
          out.indexOf("- name: CP2_C4\n") < out.indexOf("- name: CP2_P14\n") &&
          out.indexOf("- name: CP2_C4\n") < out.indexOf("- name: CP2_B4\n") &&
          out.indexOf("- name: CP2_D4\n") < out.indexOf("- name: CP2_E14\n") &&
          out.indexOf("- name: CP2_E14\n") < out.indexOf("- name: CP2_P14\n") &&
          out.indexOf("- name: CP2_D4\n") < out.indexOf("- name: CP2_E24\n") &&
          out.indexOf("- name: CP2_E24\n") < out.indexOf("- name: CP2_P24\n") &&
          out.indexOf("- name: CP2_P14\n") < out.indexOf("- name: CP2_B4\n") &&
          out.indexOf("- name: CP2_P24\n") < out.indexOf("- name: CP2_B4\n"),
        true,
      );
    }
    assertThrows(
      () => stepsYaml([items[0], items[1], items[2]]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 5. non-vacuous cyclic probes guarding `noBlockedBase`:
  //    5a. a blockedTarget-guarded direct branch (`x && !k && b.b` on `m`) must
  //        not strip `b.b` across `m -> n -> c` to fabricate coverage
  //    5b. a Phase-1-dead edge (`q -> a` absorbed by `b.dependsOn(q)`) must not
  //        un-absorb in `noBlockedBase` to fabricate a Phase-2 widening of `a`
  {
    const y = expr("matrix.y").equals("1");
    const a1 = step({
      id: "cp2_a5",
      name: "CP2_A5",
      run: "a1",
      outputs: ["a1"],
    });
    const b = step({
      id: "cp2_b5",
      name: "CP2_B5",
      if: a1.outputs.a1.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "cp2_d5", name: "CP2_D5", run: "d", outputs: ["d"] });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c = step({
      id: "cp2_c5",
      name: "CP2_C5",
      if: dRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const e1 = step({
      id: "cp2_e5",
      name: "CP2_E5",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const n = step({
      id: "cp2_n5",
      name: "CP2_N5",
      if: c.outputs.c.equals("1"),
      run: "n",
      outputs: ["n"],
    });
    const m = step({
      id: "cp2_m5",
      name: "CP2_M5",
      if: n.outputs.n.equals("1"),
      run: "m",
    });
    const q = step({ id: "cp2_q5", name: "CP2_Q5", run: "q" });

    for (
      const bad of [
        [
          step.if(x.and(k)).dependsOn(c)(a1),
          step.if(y).dependsOn(e1)(a1),
          step.if(x)(e1),
          step.if(x.and(k.not())).dependsOn(c, m)(b),
          step.if(x.and(k.not()).and(b.outputs.b.equals("1")))(m),
        ],
        [
          step.if(x).dependsOn(c, q)(b),
          step.if(x.and(a1.outputs.a1.equals("1")))(q),
          step.if(y).dependsOn(c, e1)(a1),
          step.if(x)(e1),
        ],
      ]
    ) {
      for (const list of [bad, [...bad].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }
});

Deno.test("causalStopNodes searches contributing minimal covers alongside covering predecessors", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const w = expr("matrix.w").equals("1");
  const failure = conditions.status.failure();

  // 1. covering predecessor `PCov` alongside split-diamond contributors
  //    `M1` (`x && k`) and `M2` (`x && !k`) under shared root `R`; independent
  //    `E_ind` absorbs `x && !w` so `{R}` alone cannot absorb `D -> B` and `R`
  //    must enter `stopNodes` via the contributing minimal cover `{M1, M2}`
  {
    const d = step({ id: "ccc_d1", name: "CCC_D1", run: "d", outputs: ["d"] });
    const e1 = step({
      id: "ccc_e11",
      name: "CCC_E11",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const eInd = step({
      id: "ccc_ei1",
      name: "CCC_EI1",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const r = step({ id: "ccc_r1", name: "CCC_R1", run: "r", outputs: ["o"] });
    const b = step({
      id: "ccc_b1",
      name: "CCC_B1",
      if: r.outputs.o.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const pred = step({
      id: "ccc_p1",
      name: "CCC_P1",
      run: "pred",
      outputs: ["p"],
    });
    const dRef = step.if(
      b.outputs.b.equals("1").and(pred.outputs.p.equals("1")),
    )(d);
    const cur = step({
      id: "ccc_c1",
      name: "CCC_C1",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
    });
    const predWithCur = pred.dependsOn(cur);
    const pCov = step({ id: "ccc_pc1", name: "CCC_PC1", run: "pcov" });
    const m1 = step({ id: "ccc_m11", name: "CCC_M11", run: "m1" });
    const m2 = step({ id: "ccc_m21", name: "CCC_M21", run: "m2" });
    const items: StepLike[] = [
      step.if(x).dependsOn(pCov.dependsOn(predWithCur))(b),
      step.if(x).dependsOn(
        step.if(k)(m1.dependsOn(predWithCur)),
        step.if(k.not())(m2.dependsOn(predWithCur)),
        step.if(w)(e1),
      )(r),
      step.if(x.and(w.not()))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.ccc_b1.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CCC_D1\n") < out.indexOf("- name: CCC_C1\n") &&
          out.indexOf("- name: CCC_C1\n") < out.indexOf("- name: CCC_P1\n") &&
          out.indexOf("- name: CCC_P1\n") < out.indexOf("- name: CCC_R1\n") &&
          out.indexOf("- name: CCC_D1\n") < out.indexOf("- name: CCC_E11\n") &&
          out.indexOf("- name: CCC_E11\n") < out.indexOf("- name: CCC_R1\n") &&
          out.indexOf("- name: CCC_R1\n") < out.indexOf("- name: CCC_B1\n"),
        true,
      );
    }
    // cyclic counterpart: missing `eInd` leaves `x && !w` unabsorbed
    assertThrows(
      () => stepsYaml([items[0], items[1]]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 2. covering predecessor `PCov` alongside a single contributor `M1`
  //    (`x && k`) completed by `pred`'s own direct `curSelfPhase1` (`x && !k`)
  {
    const d = step({ id: "ccc_d2", name: "CCC_D2", run: "d", outputs: ["d"] });
    const e1 = step({
      id: "ccc_e12",
      name: "CCC_E12",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const eInd = step({
      id: "ccc_ei2",
      name: "CCC_EI2",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const r = step({ id: "ccc_r2", name: "CCC_R2", run: "r", outputs: ["o"] });
    const b = step({
      id: "ccc_b2",
      name: "CCC_B2",
      if: r.outputs.o.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const pred = step({
      id: "ccc_p2",
      name: "CCC_P2",
      run: "pred",
      outputs: ["p"],
    });
    const dRef = step.if(
      b.outputs.b.equals("1").and(pred.outputs.p.equals("1")),
    )(d);
    const cur = step({
      id: "ccc_c2",
      name: "CCC_C2",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
    });
    const predWithCur = pred.dependsOn(cur);
    const pCov = step({ id: "ccc_pc2", name: "CCC_PC2", run: "pcov" });
    const m1 = step({ id: "ccc_m12", name: "CCC_M12", run: "m1" });
    const items: StepLike[] = [
      step.if(x).dependsOn(pCov.dependsOn(predWithCur))(b),
      step.if(x.and(k)).dependsOn(m1.dependsOn(predWithCur), e1)(r),
      step.if(x.and(k.not()))(predWithCur),
      step.if(x.and(k.not()))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.ccc_b2.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CCC_D2\n") < out.indexOf("- name: CCC_C2\n") &&
          out.indexOf("- name: CCC_C2\n") < out.indexOf("- name: CCC_P2\n") &&
          out.indexOf("- name: CCC_P2\n") < out.indexOf("- name: CCC_R2\n") &&
          out.indexOf("- name: CCC_R2\n") < out.indexOf("- name: CCC_B2\n"),
        true,
      );
    }
    assertThrows(
      () => stepsYaml([items[0], items[1], items[2]]),
      Error,
      "Cycle detected in step ordering",
    );
  }

  // 3. non-vacuous cyclic probe: covering predecessor `pCov` forwarding
  //    `x || (a && failure())` supplies non-status `x` to
  //    `extraAbsorptionNonStatus`, subsuming status contributor `a2`
  //    (`x && failure()`) so non-status contributor `a1` (`a`) cannot pair with
  //    `a2` to cover `a && failure()` and spare `e` from `avoidCycle`
  {
    const a1 = step({
      id: "ccc_a3",
      name: "CCC_A3",
      run: "a1",
      outputs: ["a1"],
    });
    const a2 = step({
      id: "ccc_a32",
      name: "CCC_A32",
      run: "a2",
      outputs: ["a2"],
    });
    const pCov = step({
      id: "ccc_pc3",
      name: "CCC_PC3",
      run: "pcov",
      outputs: ["p"],
    });
    const b = step({
      id: "ccc_b3",
      name: "CCC_B3",
      if: a1.outputs.a1.equals("1")
        .and(a2.outputs.a2.equals("1"))
        .and(pCov.outputs.p.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "ccc_d3", name: "CCC_D3", run: "d", outputs: ["d"] });
    const c = step({
      id: "ccc_c3",
      name: "CCC_C3",
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: "ccc_e3",
      name: "CCC_E3",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const m = step.dependsOn(step.if(a.and(failure))(c))(
      step({ id: "ccc_m3", name: "CCC_M3", run: "m" }),
    );
    const items: StepLike[] = [
      step.if(a.and(failure)).dependsOn(m)(b),
      step.if(x.or(a.and(failure))).dependsOn(m)(pCov),
      step.if(a).dependsOn(m)(a1),
      step.if(x.and(failure)).dependsOn(m)(a2),
      step.if(y).dependsOn(e)(a1),
      step.if(a.and(failure))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. non-vacuous cyclic probe: covering classification itself applies
  //    `extraAbsorptionNonStatus` so `mMid` (`a || (x && failure())`) cannot
  //    enter `covering` when `pCov` supplies non-status `x` subsuming
  //    `x && failure()`
  {
    const a1 = step({
      id: "ccc_a4",
      name: "CCC_A4",
      run: "a1",
      outputs: ["a1"],
    });
    const pCov = step({
      id: "ccc_pc4",
      name: "CCC_PC4",
      run: "pcov",
      outputs: ["p"],
    });
    const b = step({
      id: "ccc_b4",
      name: "CCC_B4",
      if: a1.outputs.a1.equals("1").and(pCov.outputs.p.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "ccc_d4", name: "CCC_D4", run: "d", outputs: ["d"] });
    const c = step({
      id: "ccc_c4",
      name: "CCC_C4",
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: "ccc_e4",
      name: "CCC_E4",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const m = step.dependsOn(step.if(a.and(failure))(c))(
      step({ id: "ccc_m4", name: "CCC_M4", run: "m" }),
    );
    const mMid = step({ id: "ccc_mm4", name: "CCC_MM4", run: "mm4" });
    const items: StepLike[] = [
      step.if(a.and(failure)).dependsOn(m)(b),
      step.if(x.or(a.and(failure))).dependsOn(m)(pCov),
      step.if(a).dependsOn(m)(mMid),
      step.if(x.and(failure)).dependsOn(mMid.dependsOn(m))(a1),
      step.if(y).dependsOn(e)(a1),
      step.if(a.and(failure))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. non-vacuous cyclic probe: under a status-bearing `curCfg`
  //    (`p || (q && failure())`), pre-`curCfg`-subsumed `a2` (`w && failure()`,
  //    subsumed by `pCov`'s non-status `w`) cannot multiply with `q && failure()`
  //    to escape `cfgAbsorption` and pair with `a1` (`a && p`) for `cancelled()`
  {
    const p = expr("matrix.p").equals("1");
    const q = expr("matrix.q").equals("1");
    const cancelled = conditions.status.cancelled();
    const a1 = step({
      id: "ccc_a5",
      name: "CCC_A5",
      run: "a1",
      outputs: ["a1"],
    });
    const a2 = step({
      id: "ccc_a52",
      name: "CCC_A52",
      run: "a2",
      outputs: ["a2"],
    });
    const pCov = step({
      id: "ccc_pc5",
      name: "CCC_PC5",
      run: "pcov",
      outputs: ["p"],
    });
    const b = step({
      id: "ccc_b5",
      name: "CCC_B5",
      if: a1.outputs.a1.equals("1")
        .and(a2.outputs.a2.equals("1"))
        .and(pCov.outputs.p.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "ccc_d5", name: "CCC_D5", run: "d", outputs: ["d"] });
    const c = step({
      id: "ccc_c5",
      name: "CCC_C5",
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: "ccc_e5",
      name: "CCC_E5",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const mStep = step({
      id: "ccc_m5",
      name: "CCC_M5",
      if: p.or(q.and(failure)),
      run: "m",
    });
    const m = step.dependsOn(step.if(a.and(p).and(cancelled))(c))(mStep);
    const items: StepLike[] = [
      step.if(a.and(p).and(cancelled)).dependsOn(m)(b),
      step.if(w.or(cancelled)).dependsOn(m)(pCov),
      step.if(a.and(p)).dependsOn(m)(a1),
      step.if(w.and(failure)).dependsOn(step.if(w.and(failure))(m))(a2),
      step.if(y).dependsOn(e)(a2),
      step.if(a.and(p).and(cancelled))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 6. acyclic + cyclic counterpart: under `curCfg = p`, pre-`curCfg`
  //    absorption of `{m1, m2}` (`a && k && failure()`, `a && !k && failure()`)
  //    against unrelated `u1` (`a`) and `u2` (`w && failure()`, subsumed by
  //    `pCov`'s `w`) must not hide the direct split-diamond cover `{m1, m2}`
  {
    const p = expr("matrix.p").equals("1");
    const z = expr("matrix.z").equals("1");
    const d = step({ id: "ccc_d6", name: "CCC_D6", run: "d", outputs: ["d"] });
    const e1 = step({
      id: "ccc_e16",
      name: "CCC_E16",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const eInd = step({
      id: "ccc_ei6",
      name: "CCC_EI6",
      if: d.outputs.d.equals("1"),
      run: "ei",
    });
    const r = step({ id: "ccc_r6", name: "CCC_R6", run: "r", outputs: ["o"] });
    const b = step({
      id: "ccc_b6",
      name: "CCC_B6",
      if: r.outputs.o.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const pred = step({
      id: "ccc_p6",
      name: "CCC_P6",
      if: p,
      run: "pred",
      outputs: ["p"],
    });
    const dRef = step.if(
      b.outputs.b.equals("1").and(pred.outputs.p.equals("1")),
    )(d);
    const cur = step({
      id: "ccc_c6",
      name: "CCC_C6",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
    });
    const predWithCur = pred.dependsOn(step.if(a.and(p).and(failure))(cur));
    const pCov = step({ id: "ccc_pc6", name: "CCC_PC6", run: "pcov" });
    const m1 = step({ id: "ccc_m16", name: "CCC_M16", run: "m1" });
    const m2 = step({ id: "ccc_m26", name: "CCC_M26", run: "m2" });
    const u1 = step({ id: "ccc_u16", name: "CCC_U16", run: "u1" });
    const u2 = step({ id: "ccc_u26", name: "CCC_U26", run: "u2" });
    const items: StepLike[] = [
      step.if(w.or(a.and(p).and(failure))).dependsOn(
        pCov.dependsOn(predWithCur),
      )(b),
      step.if(a.or(w.and(failure))).dependsOn(
        step.if(a.and(k).and(failure))(m1.dependsOn(predWithCur)),
        step.if(a.and(k.not()).and(failure))(m2.dependsOn(predWithCur)),
        step.if(a)(u1.dependsOn(predWithCur)),
        step.if(w.and(failure))(u2.dependsOn(predWithCur)),
        step.if(a.and(p).and(z).and(failure))(e1),
      )(r),
      step.if(a.and(p).and(z.not()).and(failure))(eInd),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.ccc_b6.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: CCC_D6\n") < out.indexOf("- name: CCC_C6\n") &&
          out.indexOf("- name: CCC_C6\n") < out.indexOf("- name: CCC_P6\n") &&
          out.indexOf("- name: CCC_P6\n") < out.indexOf("- name: CCC_R6\n") &&
          out.indexOf("- name: CCC_R6\n") < out.indexOf("- name: CCC_B6\n"),
        true,
      );
    }
    assertThrows(
      () => stepsYaml([items[0], items[1]]),
      Error,
      "Cycle detected in step ordering",
    );
  }
});

Deno.test("isAbsorbedBySharedRoots accounts for boundary-pruned, split, and narrower acyclic injectors above sender", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const z = expr("matrix.z").equals("1");

  // 1. two diamond roots feeding `cur` (both referenced by `B` alongside their
  //    absorbing arms `E1`/`E2`):
  //    - Phase-1 `P1(x)` + Phase-2 `P2(x && cur.o)`
  //    - equal Phase-1 `P1(x)` + `P2(x)`
  //    - equal Phase-2 `P1(x && cur.o)` + `P2(x && cur.o)`
  //    - wider Phase-1 `P1(x)` + narrower Phase-1 `P2(x && y)`
  //    - wider Phase-1 `P1(x)` + narrower Phase-2 `P2(x && y && cur.o)`
  for (
    const mode of [
      "p1_p2_phase2",
      "p1_p2_phase1",
      "p2_p2_phase2",
      "p1_narrow_p1",
      "p1_narrow_p2",
    ] as const
  ) {
    const d = step({
      id: `sr_${mode}_d`,
      name: `SR_${mode}_D`,
      run: "d",
      outputs: ["d"],
    });
    const p1 = step({
      id: `sr_${mode}_p1`,
      name: `SR_${mode}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `sr_${mode}_p2`,
      name: `SR_${mode}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const e1 = step({
      id: `sr_${mode}_e1`,
      name: `SR_${mode}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
      outputs: ["o"],
    });
    const e2 = step({
      id: `sr_${mode}_e2`,
      name: `SR_${mode}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
      outputs: ["o"],
    });
    const b = step({
      id: `sr_${mode}_b`,
      name: `SR_${mode}_B`,
      if: z
        .and(p1.outputs.o.equals("1"))
        .and(e1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(e2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const cur = step({
      id: `sr_${mode}_c`,
      name: `SR_${mode}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "cur",
      outputs: ["o"],
    });

    const p1Item = mode === "p2_p2_phase2"
      ? step.if(x.and(cur.outputs.o.equals("1"))).dependsOn(e1)(p1)
      : step.if(x).dependsOn(cur, e1)(p1);
    const p2Item = mode === "p1_p2_phase2" || mode === "p2_p2_phase2"
      ? step.if(x.and(cur.outputs.o.equals("1"))).dependsOn(e2)(p2)
      : mode === "p1_p2_phase1"
      ? step.if(x).dependsOn(cur, e2)(p2)
      : mode === "p1_narrow_p1"
      ? step.if(x.and(y)).dependsOn(cur, e2)(p2)
      : step.if(x.and(y).and(cur.outputs.o.equals("1"))).dependsOn(e2)(p2);
    const p2Bad = mode === "p1_p2_phase2" || mode === "p2_p2_phase2"
      ? step.if(x.and(cur.outputs.o.equals("1")))(p2)
      : mode === "p1_p2_phase1"
      ? step.if(x).dependsOn(cur)(p2)
      : mode === "p1_narrow_p1"
      ? step.if(x.and(y)).dependsOn(cur)(p2)
      : step.if(x.and(y).and(cur.outputs.o.equals("1")))(p2);

    const items: StepLike[] = [p1Item, p2Item];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: SR_${mode}_B\n`), false);
      assertEquals(out.includes(`steps.sr_${mode}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: SR_${mode}_D\n`) <
            out.indexOf(`- name: SR_${mode}_C\n`) &&
          out.indexOf(`- name: SR_${mode}_D\n`) <
            out.indexOf(`- name: SR_${mode}_E1\n`) &&
          out.indexOf(`- name: SR_${mode}_D\n`) <
            out.indexOf(`- name: SR_${mode}_E2\n`) &&
          out.indexOf(`- name: SR_${mode}_C\n`) <
            out.indexOf(`- name: SR_${mode}_P1\n`) &&
          out.indexOf(`- name: SR_${mode}_C\n`) <
            out.indexOf(`- name: SR_${mode}_P2\n`) &&
          out.indexOf(`- name: SR_${mode}_E1\n`) <
            out.indexOf(`- name: SR_${mode}_P1\n`) &&
          out.indexOf(`- name: SR_${mode}_E2\n`) <
            out.indexOf(`- name: SR_${mode}_P2\n`),
        true,
      );
    }

    // cyclic counterpart: `P2` has no absorbing arm `E2`
    const bad: StepLike[] = [p1Item, p2Bad];
    for (const list of [bad, [...bad].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. covering diamond root `PCov` alongside split-diamond roots `R1`/`R2`
  //    with all intermediate and absorbing arms referenced by `B`
  {
    const d = step({
      id: "sr_cov_d",
      name: "SR_COV_D",
      run: "d",
      outputs: ["d"],
    });
    const pCov = step({
      id: "sr_cov_pc",
      name: "SR_COV_PC",
      run: "pcov",
      outputs: ["o"],
    });
    const m1 = step({
      id: "sr_cov_m1",
      name: "SR_COV_M1",
      run: "m1",
      outputs: ["o"],
    });
    const m2 = step({
      id: "sr_cov_m2",
      name: "SR_COV_M2",
      run: "m2",
      outputs: ["o"],
    });
    const eCov = step({
      id: "sr_cov_ec",
      name: "SR_COV_EC",
      if: d.outputs.d.equals("1"),
      run: "ecov",
      outputs: ["o"],
    });
    const e1 = step({
      id: "sr_cov_e1",
      name: "SR_COV_E1",
      if: d.outputs.d.equals("1"),
      run: "e1",
      outputs: ["o"],
    });
    const e2 = step({
      id: "sr_cov_e2",
      name: "SR_COV_E2",
      if: d.outputs.d.equals("1"),
      run: "e2",
      outputs: ["o"],
    });
    const r1 = step({ id: "sr_cov_r1", name: "SR_COV_R1", run: "r1" });
    const r2 = step({ id: "sr_cov_r2", name: "SR_COV_R2", run: "r2" });
    const sBad = step({ id: "sr_cov_sb", name: "SR_COV_SB", run: "sb" });
    const b = step({
      id: "sr_cov_b",
      name: "SR_COV_B",
      if: z
        .and(pCov.outputs.o.equals("1"))
        .and(eCov.outputs.o.equals("1"))
        .and(m1.outputs.o.equals("1"))
        .and(m2.outputs.o.equals("1"))
        .and(e1.outputs.o.equals("1"))
        .and(e2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const cur = step({
      id: "sr_cov_c",
      name: "SR_COV_C",
      if: dRef.outputs.d.equals("1"),
      run: "cur",
    });
    const pred = step({ id: "sr_cov_p", name: "SR_COV_P", run: "pred" });
    const predWithCur = pred.dependsOn(cur);
    const items: StepLike[] = [
      step.if(x).dependsOn(predWithCur, eCov)(pCov),
      step.if(x.and(k)).dependsOn(m1.dependsOn(predWithCur), e1)(r1),
      step.if(x.and(k.not())).dependsOn(m2.dependsOn(predWithCur), e2)(r2),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: SR_COV_B\n"), false);
      assertEquals(out.includes("steps.sr_cov_b.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: SR_COV_D\n") < out.indexOf("- name: SR_COV_C\n") &&
          out.indexOf("- name: SR_COV_C\n") <
            out.indexOf("- name: SR_COV_P\n") &&
          out.indexOf("- name: SR_COV_P\n") <
            out.indexOf("- name: SR_COV_PC\n") &&
          out.indexOf("- name: SR_COV_P\n") <
            out.indexOf("- name: SR_COV_M1\n") &&
          out.indexOf("- name: SR_COV_P\n") <
            out.indexOf("- name: SR_COV_M2\n") &&
          out.indexOf("- name: SR_COV_M1\n") <
            out.indexOf("- name: SR_COV_R1\n") &&
          out.indexOf("- name: SR_COV_M2\n") <
            out.indexOf("- name: SR_COV_R2\n"),
        true,
      );
    }

    // cyclic counterparts: `R2` lacks `E2`, an independent `sBad` has no
    // absorbing arm, a Phase-2 `qBorrow` borrows `M1 -> pred -> cur` on the
    // opposite `x && !k` slice, and cycle-member spoilers (`uAbs` alone or
    // narrowly touched by `R1`, plus `wSpoiler` via `predRefD` with no `PCov`)
    // try to absorb `qBorrow` while `M1` is pruned into
    // `avoidCycle ∩ reachesSender`
    const w = expr("matrix.w").equals("1");
    const qBorrow = step({
      id: "sr_cov_qb",
      name: "SR_COV_QB",
      if: x.and(k.not()).and(y).and(m1.outputs.o.equals("1")),
      run: "qb",
    });
    const uAbs = step({
      id: "sr_cov_ua",
      name: "SR_COV_UA",
      if: d.outputs.d.equals("1"),
      run: "ua",
      outputs: ["u"],
    });
    const bSpoiler = step({
      id: "sr_cov_bs",
      name: "SR_COV_BS",
      if: z
        .and(pCov.outputs.o.equals("1"))
        .and(eCov.outputs.o.equals("1"))
        .and(m1.outputs.o.equals("1"))
        .and(m2.outputs.o.equals("1"))
        .and(e1.outputs.o.equals("1"))
        .and(e2.outputs.o.equals("1"))
        .and(uAbs.outputs.u.equals("1")),
      run: "bs",
      outputs: ["b"],
    });
    const curS = step({
      id: "sr_cov_cs",
      name: "SR_COV_CS",
      if: step.if(bSpoiler.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "cs",
    });
    const predS = step({
      id: "sr_cov_ps",
      name: "SR_COV_PS",
      run: "ps",
      outputs: ["p"],
    });
    const predWithCurS = predS.dependsOn(curS);
    const predRefD = step.dependsOn(d)(predS);
    const wSpoiler = step({
      id: "sr_cov_ws",
      name: "SR_COV_WS",
      if: predRefD.outputs.p.equals("1"),
      run: "ws",
      outputs: ["w"],
    });
    const bWSpoiler = step({
      id: "sr_cov_bws",
      name: "SR_COV_BWS",
      if: z
        .and(m1.outputs.o.equals("1"))
        .and(m2.outputs.o.equals("1"))
        .and(e1.outputs.o.equals("1"))
        .and(e2.outputs.o.equals("1"))
        .and(wSpoiler.outputs.w.equals("1")),
      run: "bws",
      outputs: ["b"],
    });
    const curW = step({
      id: "sr_cov_cw",
      name: "SR_COV_CW",
      if: step.if(bWSpoiler.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "cw",
    });
    const predWithCurW = predS.dependsOn(curW);
    const rSpoil = step({ id: "sr_cov_rsp", name: "SR_COV_RSP", run: "rsp" });
    for (
      const bad of [
        [
          items[0],
          items[1],
          step.if(x.and(k.not())).dependsOn(m2.dependsOn(predWithCur))(r2),
        ],
        [
          ...items,
          step.if(x.and(k)).dependsOn(m1.dependsOn(predWithCur))(sBad),
        ],
        [...items, qBorrow],
        [
          step.if(x).dependsOn(predWithCurS, eCov)(pCov),
          step.if(x.and(k)).dependsOn(m1.dependsOn(predWithCurS), e1)(r1),
          step.if(x.and(k.not())).dependsOn(m2.dependsOn(predWithCurS), e2)(r2),
          step.if(x.and(k.not()).and(y)).dependsOn(m1)(uAbs),
          qBorrow,
        ],
        [
          step.if(x).dependsOn(predWithCurS, eCov)(pCov),
          step.if(x.and(k)).dependsOn(
            m1.dependsOn(predWithCurS),
            e1,
            step.if(w)(uAbs.dependsOn(m1)),
          )(r1),
          step.if(x.and(k.not())).dependsOn(m2.dependsOn(predWithCurS), e2)(r2),
          step.if(x.and(k.not()).and(y)).dependsOn(m1)(uAbs),
          qBorrow,
        ],
        [
          step.if(x.and(k)).dependsOn(m1.dependsOn(predWithCurW), e1)(r1),
          step.if(x.and(k.not())).dependsOn(m2.dependsOn(predWithCurW), e2)(r2),
          step.if(x.and(k.not()).and(y)).dependsOn(wSpoiler)(rSpoil),
          qBorrow,
        ],
        [
          step.if(x.and(k)).dependsOn(
            m1.dependsOn(predWithCurW),
            e1,
            step.if(w)(wSpoiler),
          )(r1),
          step.if(x.and(k.not())).dependsOn(m2.dependsOn(predWithCurW), e2)(r2),
          step.if(x.and(k.not()).and(y)).dependsOn(wSpoiler)(rSpoil),
          qBorrow,
        ],
      ]
    ) {
      for (const list of [bad, [...bad].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 3. non-vacuous cyclic probes: when `blockedTargets` (`b`/`b2`) is causally
  //    needed either for `sender` (`c`) to cover `senderNeed`
  //    (`!clean.excludesBlocked`) or to deliver an uncovered `sender -> from`
  //    slice (Phase-1 `c -> d(b.b)` edge rooted in `b`/`b2`), an unrelated
  //    `reachesSender` root `a` with an absorbing arm `e` in `avoidCycle` must
  //    not claim absorption via `isAbsorbedBySharedRoots`
  {
    const d = step({
      id: "sr_b3_d",
      name: "SR_B3_D",
      run: "d",
      outputs: ["d"],
    });
    const a = step({
      id: "sr_b3_a",
      name: "SR_B3_A",
      run: "a",
      outputs: ["a"],
    });
    const b = step({
      id: "sr_b3_b",
      name: "SR_B3_B",
      if: a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c1 = step({
      id: "sr_b3_c1",
      name: "SR_B3_C1",
      if: x.and(y.not()).and(dRef.outputs.d.equals("1")),
      run: "c1",
    });
    const c2 = step({
      id: "sr_b3_c2",
      name: "SR_B3_C2",
      if: x.and(dRef.outputs.d.equals("1")),
      run: "c2",
    });
    const cPlain = step({ id: "sr_b3_cp", name: "SR_B3_CP", run: "cp" });
    const m = step({ id: "sr_b3_m", name: "SR_B3_M", run: "m" });
    const e = step({
      id: "sr_b3_e",
      name: "SR_B3_E",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const p1 = step({
      id: "sr_b3_p1",
      name: "SR_B3_P1",
      run: "p1",
      outputs: ["o"],
    });
    const e1 = step({
      id: "sr_b3_e1",
      name: "SR_B3_E1",
      if: d.outputs.d.equals("1"),
      run: "e1",
      outputs: ["o"],
    });
    const b2 = step({
      id: "sr_b3_b2",
      name: "SR_B3_B2",
      if: a.outputs.a
        .equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(e1.outputs.o.equals("1")),
      run: "b2",
      outputs: ["b"],
    });
    for (
      const bad of [
        [
          step.if(x.and(y.not())).dependsOn(m.dependsOn(c1))(b),
          step.dependsOn(step.if(y)(m), step.if(x.and(y.not()))(e))(a),
        ],
        [
          step.if(x.and(y.not())).dependsOn(m.dependsOn(c2))(b),
          step.dependsOn(step.if(x.and(y))(m.dependsOn(c2)), step.if(x)(e))(a),
        ],
        [
          step.if(x).dependsOn(
            cPlain.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
          )(b),
          step.if(x)(cPlain),
          step.dependsOn(step.if(y)(cPlain), step.if(x)(e))(a),
        ],
        [
          step.if(x.and(k.not())).dependsOn(
            cPlain.dependsOn(step.if(b2.outputs.b.equals("1"))(d)),
          )(b2),
          step.if(x.and(k)).dependsOn(
            cPlain.dependsOn(step.if(b2.outputs.b.equals("1"))(d)),
            e1,
          )(p1),
          step.if(x)(cPlain),
          step.dependsOn(step.if(y)(cPlain), step.if(x)(e))(a),
        ],
      ]
    ) {
      for (const list of [bad, [...bad].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }
});

Deno.test("StepRef.dependencies does not teleport propagatedDirect past unprocessed blockedTargets", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const failure = conditions.status.failure();

  // 1. unprocessed `b` in `blockedTargets` must not teleport `propagatedDirect`
  //    into `a -> a2` (bypassing `noBlockedBase` / `causalStopNodes`)
  {
    const d = step({ id: "tp1_d", name: "TP1_D", run: "d", outputs: ["d"] });
    const e = step({
      id: "tp1_e",
      name: "TP1_E",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const a = step({ id: "tp1_a", name: "TP1_A", run: "a", outputs: ["a"] });
    const b = step({
      id: "tp1_b",
      name: "TP1_B",
      if: a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: "tp1_c",
      name: "TP1_C",
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const a2 = step({
      id: "tp1_a2",
      name: "TP1_A2",
      if: c.outputs.c.equals("1"),
      run: "a2",
      outputs: ["a2"],
    });
    const bRef = step.dependsOn(a.dependsOn(a2))(b);
    const q = step({
      id: "tp1_q",
      name: "TP1_Q",
      if: x.and(bRef.outputs.b.equals("1")),
      run: "q",
    });
    const bad: StepLike[] = [
      q,
      step.if(y).dependsOn(e)(a),
      step.if(x)(c),
      step.if(x)(e),
    ];
    for (const list of [bad, [...bad].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. StepRef counterpart of absorbing arm hidden behind `blockedTargets`
  //    step `b` (`runOnlyRootsSim` must not seed `e` past excluded `b`):
  //    directly on unprocessed `b`, via `pDone` processed before the SCC (both
  //    direct and via Phase-2 `r3Ref`), via composite `StepRef.dependencies`,
  //    and with `failure()` through an unconditional `mid` under `b`
  {
    const d = step({ id: "tp2_d", name: "TP2_D", run: "d", outputs: ["d"] });
    const a = step({ id: "tp2_a", name: "TP2_A", run: "a", outputs: ["a"] });
    const a2 = step({
      id: "tp2_a2",
      name: "TP2_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const mid = step({
      id: "tp2_mid",
      name: "TP2_MID",
      run: "mid",
      outputs: ["m"],
    });
    const b = step({
      id: "tp2_b",
      name: "TP2_B",
      if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const bMid = step({
      id: "tp2_bm",
      name: "TP2_BM",
      if: a.outputs.a.equals("1")
        .and(a2.outputs.a2.equals("1"))
        .and(mid.outputs.m.equals("1")),
      run: "bm",
      outputs: ["b"],
    });
    const e = step({
      id: "tp2_e",
      name: "TP2_E",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const bRef = step.dependsOn(a.dependsOn(e))(b);
    const r = step({
      id: "tp2_r",
      name: "TP2_R",
      if: x.and(bRef.outputs.b.equals("1")),
      run: "r",
    });
    assertThrows(
      () =>
        stepsYaml([
          step.dependsOn(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(r),
        ]),
      Error,
      "Cycle detected in step ordering",
    );

    // `pDone` processed after `r2` (before the SCC)
    const pDone = step({
      id: "tp2_pd",
      name: "TP2_PD",
      run: "pd",
      outputs: ["p"],
    });
    const pDoneRef = step.dependsOn(b.dependsOn(a.dependsOn(e)))(pDone);
    const r2 = step({
      id: "tp2_r2",
      name: "TP2_R2",
      if: x.and(pDoneRef.outputs.p.equals("1")),
      run: "r2",
    });
    // Phase-2 `r3Ref` delivering `pDoneRef` before `pDone` runs ahead of the
    // SCC (stopping at unprocessed `b`)
    const r3 = step({
      id: "tp2_r3",
      name: "TP2_R3",
      run: "r3",
      outputs: ["r3"],
    });
    const r3Ref = step.if(x.and(pDoneRef.outputs.p.equals("1")))(r3);
    const pre = step({
      id: "tp2_pre",
      name: "TP2_PRE",
      if: r3Ref.outputs.r3.equals("1"),
      run: "pre",
    });
    // composite `StepRef.dependencies` behind `b`
    const padComp = step({ id: "tp2_pc", name: "TP2_PC", run: "pc" });
    const bCompRef = step.dependsOn(step.dependsOn(e)(step(a, padComp)))(b);
    const rComp = step({
      id: "tp2_rc",
      name: "TP2_RC",
      if: x.and(bCompRef.outputs.b.equals("1")),
      run: "rc",
    });
    // `failure()` through blocked `bMid -> unconditional mid -> a -> e`
    const bMidRef = step.dependsOn(mid.dependsOn(a.dependsOn(e)))(bMid);
    const rFail = step({
      id: "tp2_rf",
      name: "TP2_RF",
      if: failure.and(bMidRef.outputs.b.equals("1")),
      run: "rf",
    });
    // multi-root `singles`: `rMulti` receives `{p1}` (with `b -> a -> e`) and
    // `{p2}` (without absorbing arm) so `onSubDelivery` runs on `{p2}`
    const rMulti = step({ id: "tp2_rm", name: "TP2_RM", run: "rm" });
    const pMulti1 = step({ id: "tp2_pm1", name: "TP2_PM1", run: "pm1" });
    const pMulti2 = step({ id: "tp2_pm2", name: "TP2_PM2", run: "pm2" });

    for (
      const bad of [
        [
          step.if(y)(pDone),
          step.dependsOn(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(r2),
        ],
        [
          step.if(y)(pDone),
          step.dependsOn(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(r3),
          step.if(x)(pre),
        ],
        [
          step.dependsOn(a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(
            rComp,
          ),
        ],
        [
          mid,
          step.dependsOn(a2.dependsOn(step.if(bMid.outputs.b.equals("1"))(d)))(
            rFail,
          ),
        ],
        [
          step.if(x).dependsOn(
            step.if(bRef.outputs.b.equals("1"))(
              rMulti.dependsOn(
                a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
              ),
            ),
          )(pMulti1),
          step.if(y).dependsOn(
            step.if(bRef.outputs.b.equals("1"))(
              rMulti.dependsOn(
                a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
              ),
            ),
          )(pMulti2),
        ],
      ]
    ) {
      for (const list of [bad, [...bad].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 3. acyclic counterparts: non-blocked `rIn` (processed before the SCC,
  //    unprocessed inside the SCC when `b` references `rIn`, via `pDone`
  //    processed before the SCC directly or through Phase-2 `q3Ref`, and via
  //    composite deps) still delivers both diamond arms via
  //    `initialDepDeliveries` and drops `b`
  {
    for (const rInInScc of [false, true]) {
      const tag = rInInScc ? "in" : "pre";
      const d = step({
        id: `tp3_${tag}_d`,
        name: "TP3_D",
        run: "d",
        outputs: ["d"],
      });
      const a = step({
        id: `tp3_${tag}_a`,
        name: "TP3_A",
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `tp3_${tag}_a2`,
        name: "TP3_A2",
        run: "a2",
        outputs: ["a2"],
      });
      const rIn = step({
        id: `tp3_${tag}_ri`,
        name: "TP3_RI",
        run: "ri",
        outputs: ["o"],
      });
      const b = step({
        id: `tp3_${tag}_b`,
        name: "TP3_B",
        if: rInInScc
          ? a.outputs.a.equals("1")
            .and(a2.outputs.a2.equals("1"))
            .and(rIn.outputs.o.equals("1"))
          : a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const e = step({
        id: `tp3_${tag}_e`,
        name: "TP3_E",
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const rInRef = step.dependsOn(
        a.dependsOn(e),
        a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
      )(rIn);
      const q1 = step({
        id: `tp3_${tag}_q1`,
        name: "TP3_Q1",
        if: x.and(rInRef.outputs.o.equals("1")),
        run: "q1",
      });
      const rInCompRef = step.dependsOn(
        step(
          a.dependsOn(e),
          a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
        ),
      )(rIn);
      const qComp = step({
        id: `tp3_${tag}_qc`,
        name: "TP3_QC",
        if: x.and(rInCompRef.outputs.o.equals("1")),
        run: "qc",
      });
      const pDone = step({
        id: `tp3_${tag}_pd`,
        name: "TP3_PD",
        run: "pd",
        outputs: ["p"],
      });
      const pDoneRef = step.dependsOn(
        rIn.dependsOn(
          a.dependsOn(e),
          a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
        ),
      )(pDone);
      const q2 = step({
        id: `tp3_${tag}_q2`,
        name: "TP3_Q2",
        if: x.and(pDoneRef.outputs.p.equals("1")),
        run: "q2",
      });
      // Phase-2 `q3Ref` delivering `pDoneRef` before `pDone` runs ahead of the
      // SCC
      const q3 = step({
        id: `tp3_${tag}_q3`,
        name: "TP3_Q3",
        run: "q3",
        outputs: ["q3"],
      });
      const q3Ref = step.if(x.and(pDoneRef.outputs.p.equals("1")))(q3);
      const pre3 = step({
        id: `tp3_${tag}_pre3`,
        name: "TP3_PRE3",
        if: q3Ref.outputs.q3.equals("1"),
        run: "pre3",
      });
      for (
        const items of [
          [q1],
          [qComp],
          [step.if(y)(pDone), q2],
          [q2, step.if(y)(pDone)],
          [step.if(y)(pDone), step.if(x)(pre3)],
          [step.if(x)(pre3), step.if(y)(pDone)],
        ]
      ) {
        const out = stepsYaml(items);
        assertEquals(out.includes("- name: TP3_B\n"), false);
        assertEquals(out.includes(`steps.tp3_${tag}_b.outputs.b`), false);
        assertEquals(
          out.indexOf("- name: TP3_D\n") < out.indexOf("- name: TP3_E\n") &&
            out.indexOf("- name: TP3_E\n") < out.indexOf("- name: TP3_A\n") &&
            out.indexOf("- name: TP3_D\n") < out.indexOf("- name: TP3_A2\n") &&
            out.indexOf("- name: TP3_A\n") < out.indexOf("- name: TP3_RI\n") &&
            out.indexOf("- name: TP3_A2\n") < out.indexOf("- name: TP3_RI\n"),
          true,
        );
      }
    }
  }

  // 4. unconditional `srcStep` / intermediate `mid` in `StepRef.dependencies`:
  //    - Phase-2 `widensDep` preserves widening of downstream Phase-1 `a -> e`
  //      both when `pUncond` is processed before the SCC and when inside it
  //    - `failure()` triggers through unconditional `rIn` or intermediate `mid`
  //      inside the SCC still replay `initialDepDeliveries` onto both arms
  {
    for (const inScc of [false, true]) {
      const tag = inScc ? "in" : "pre";
      const d = step({
        id: `tp4_${tag}_d`,
        name: "TP4_D",
        run: "d",
        outputs: ["d"],
      });
      const e2 = step({
        id: `tp4_${tag}_e2`,
        name: "TP4_E2",
        if: d.outputs.d.equals("1"),
        run: "e2",
      });
      const a = step({
        id: `tp4_${tag}_a`,
        name: "TP4_A",
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `tp4_${tag}_a2`,
        name: "TP4_A2",
        run: "a2",
        outputs: ["a2"],
      });
      const pUncond = step({
        id: `tp4_${tag}_p`,
        name: "TP4_P",
        run: "p",
        outputs: ["p"],
      });
      const b = step({
        id: `tp4_${tag}_b`,
        name: "TP4_B",
        if: inScc
          ? a.outputs.a.equals("1")
            .and(a2.outputs.a2.equals("1"))
            .and(pUncond.outputs.p.equals("1"))
          : a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const e = step({ id: `tp4_${tag}_e`, name: "TP4_E", run: "e" });
      const pUncondRef = step.dependsOn(a, a2.dependsOn(e2))(pUncond);
      const q = step({
        id: `tp4_${tag}_q`,
        name: "TP4_Q",
        if: x.and(pUncondRef.outputs.p.equals("1")),
        run: "q",
      });
      const items: StepLike[] = [
        pUncond,
        q,
        step.if(y).dependsOn(e.dependsOn(step.if(b.outputs.b.equals("1"))(d)))(
          a,
        ),
        step.if(y)(d),
      ];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes("- name: TP4_B\n"), false);
        assertEquals(out.includes(`steps.tp4_${tag}_b.outputs.b`), false);
        assertEquals(
          out.indexOf("- name: TP4_D\n") < out.indexOf("- name: TP4_E\n") &&
            out.indexOf("- name: TP4_E\n") < out.indexOf("- name: TP4_A\n") &&
            out.indexOf("- name: TP4_D\n") < out.indexOf("- name: TP4_E2\n") &&
            out.indexOf("- name: TP4_E2\n") < out.indexOf("- name: TP4_A2\n"),
          true,
        );
      }
    }

    // `failure()` through unconditional `rIn` or conditional `rIn -> uncond mid`
    for (const viaMid of [false, true]) {
      const tag = viaMid ? "mid" : "dir";
      const d = step({
        id: `tp5_${tag}_d`,
        name: "TP5_D",
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `tp5_${tag}_e`,
        name: "TP5_E",
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const a = step({
        id: `tp5_${tag}_a`,
        name: "TP5_A",
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `tp5_${tag}_a2`,
        name: "TP5_A2",
        run: "a2",
        outputs: ["a2"],
      });
      const mid = step({
        id: `tp5_${tag}_m`,
        name: "TP5_M",
        run: "m",
        outputs: ["m"],
      });
      const rIn = step({
        id: `tp5_${tag}_r`,
        name: "TP5_R",
        run: "r",
        outputs: ["o"],
      });
      const b = step({
        id: `tp5_${tag}_b`,
        name: "TP5_B",
        if: viaMid
          ? a.outputs.a.equals("1")
            .and(a2.outputs.a2.equals("1"))
            .and(rIn.outputs.o.equals("1"))
            .and(mid.outputs.m.equals("1"))
          : a.outputs.a.equals("1")
            .and(a2.outputs.a2.equals("1"))
            .and(rIn.outputs.o.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const rInRef = viaMid
        ? step.dependsOn(
          mid.dependsOn(
            a.dependsOn(e),
            a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
          ),
        )(rIn)
        : step.dependsOn(
          a.dependsOn(e),
          a2.dependsOn(step.if(b.outputs.b.equals("1"))(d)),
        )(rIn);
      const q = step({
        id: `tp5_${tag}_q`,
        name: "TP5_Q",
        if: failure.and(rInRef.outputs.o.equals("1")),
        run: "q",
      });
      const items: StepLike[] = viaMid ? [mid, q] : [rIn, q];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes("- name: TP5_B\n"), false);
        assertEquals(out.includes(`steps.tp5_${tag}_b.outputs.b`), false);
        assertEquals(
          out.indexOf("- name: TP5_D\n") < out.indexOf("- name: TP5_E\n") &&
            out.indexOf("- name: TP5_E\n") < out.indexOf("- name: TP5_A\n") &&
            out.indexOf("- name: TP5_D\n") < out.indexOf("- name: TP5_A2\n") &&
            out.indexOf("- name: TP5_A\n") < out.indexOf("- name: TP5_R\n") &&
            out.indexOf("- name: TP5_A2\n") < out.indexOf("- name: TP5_R\n"),
          true,
        );
      }
    }
  }
});

Deno.test("sub-simulations in isPreservedEdgeAcyclicallyAbsorbed pin phantom edges and skip cyclic blocked-target direct branches", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");

  // 1. acyclic: Phase-1-dead `q -> c` (absorbed by `a1 -> q` under `x`) must
  //    not spuriously un-absorb in `testBoundaryGroup`, `runOnlyRootsSim`, or
  //    `simKeepInjectors` when `a1` is excluded/blocked
  {
    const a1 = step({
      id: "ph1_a1",
      name: "PH1_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const b = step({
      id: "ph1_b",
      name: "PH1_B",
      if: a1.outputs.a1.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({ id: "ph1_d", name: "PH1_D", run: "d", outputs: ["d"] });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c = step({
      id: "ph1_c",
      name: "PH1_C",
      if: dRef.outputs.d.equals("1"),
      run: "c",
      outputs: ["c"],
    });
    const e1 = step({
      id: "ph1_e1",
      name: "PH1_E1",
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const q = step({ id: "ph1_q", name: "PH1_Q", run: "q" });
    const items: StepLike[] = [
      step.if(x).dependsOn(c, e1, q)(a1),
      step.if(x.and(c.outputs.c.equals("1"))).dependsOn(
        step.if(y)(c),
        step.if(y)(e1),
      )(q),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PH1_B\n"), false);
      assertEquals(out.includes("steps.ph1_b.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: PH1_D\n") < out.indexOf("- name: PH1_C\n") &&
          out.indexOf("- name: PH1_D\n") < out.indexOf("- name: PH1_E1\n") &&
          out.indexOf("- name: PH1_C\n") < out.indexOf("- name: PH1_Q\n") &&
          out.indexOf("- name: PH1_E1\n") < out.indexOf("- name: PH1_Q\n") &&
          out.indexOf("- name: PH1_Q\n") < out.indexOf("- name: PH1_A1\n"),
        true,
      );
    }
  }

  // 2. cyclic: in `runOnlyRootsSim({r})`, excluding `b ∈ blockedTargets` must
  //    not un-absorb Phase-1-dead `q -> e` into a phantom absorbing arm nor seed
  //    a `b`-guarded direct branch onto `e2` (absorbed or live cycle `b -> e2 -> b`)
  {
    const d = step({ id: "ph2_d", name: "PH2_D", run: "d", outputs: ["d"] });
    const a2 = step({
      id: "ph2_a2",
      name: "PH2_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const b = step({
      id: "ph2_b",
      name: "PH2_B",
      if: a2.outputs.a2.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c = step({
      id: "ph2_c",
      name: "PH2_C",
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: "ph2_e",
      name: "PH2_E",
      if: d.outputs.d.equals("1"),
      run: "e",
      outputs: ["e"],
    });
    const e2 = step({
      id: "ph2_e2",
      name: "PH2_E2",
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const q = step({ id: "ph2_q", name: "PH2_Q", run: "q" });
    const r = step({ id: "ph2_r", name: "PH2_R", run: "r" });
    const m = step({ id: "ph2_m", name: "PH2_M", run: "m", outputs: ["m"] });
    const mIfB = step({
      id: "ph2_mb",
      name: "PH2_MB",
      if: b.outputs.b.equals("1"),
      run: "mb",
      outputs: ["m"],
    });
    const mIfMB = step({
      id: "ph2_m2",
      name: "PH2_M2",
      if: mIfB.outputs.m.equals("1"),
      run: "m2",
      outputs: ["m"],
    });
    const mRefB = step.dependsOn(b)(m);
    const m2 = step({
      id: "ph2_m2c",
      name: "PH2_M2C",
      run: "m2c",
      outputs: ["m2"],
    });
    const m2Ref = step.if(mRefB.outputs.m.equals("1"))(m2);
    const rOut = step({
      id: "ph2_ro",
      name: "PH2_RO",
      run: "ro",
      outputs: ["r"],
    });
    const rIn = step({
      id: "ph2_ri",
      name: "PH2_RI",
      run: "ri",
      outputs: ["o"],
    });
    const bWithRIn = step({
      id: "ph2_br",
      name: "PH2_BR",
      if: a2.outputs.a2.equals("1").and(rIn.outputs.o.equals("1")),
      run: "br",
      outputs: ["b"],
    });
    const dRefBr = step.if(bWithRIn.outputs.b.equals("1"))(d);
    const cBr = step({
      id: "ph2_cbr",
      name: "PH2_CBR",
      if: dRefBr.outputs.d.equals("1"),
      run: "cbr",
    });
    const rInRef = step.dependsOn(
      a2.dependsOn(cBr),
      step.if(bWithRIn.outputs.b.equals("1"))(e2),
    )(rIn);
    const pIn = step({
      id: "ph2_p",
      name: "PH2_P",
      if: x.and(rInRef.outputs.o.equals("1")),
      run: "p",
    });
    for (
      const bad of [
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(q, e2),
            step.if(e.outputs.e.equals("1"))(q),
          )(r),
        ],
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(e2),
            step.if(b.outputs.b.equals("1"))(e2),
          )(r),
        ],
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            step.if(y)(b.dependsOn(e2)),
            step.if(b.outputs.b.equals("1"))(e2),
          )(r),
        ],
        // 2-hop cyclic direct branch `b -> m -> e2 -> m`
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(m.dependsOn(e2)),
            step.if(m.outputs.m.equals("1"))(e2),
          )(r),
        ],
        // un-entered/pruned intermediate `b -> e2 -> mIfB -> b`
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(e2),
            step.if(mIfB.outputs.m.equals("1"))(e2),
          )(r),
        ],
        // 2-hop un-entered chain `b -> e2 -> mIfMB -> mIfB -> b`
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(e2),
            step.if(mIfMB.outputs.m.equals("1"))(e2),
          )(r),
        ],
        // StepRef dependency cycle on un-entered `mRefB`
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(e2),
            step.if(mRefB.outputs.m.equals("1"))(e2),
          )(r),
        ],
        // nested StepRef dependency cycle inside `m2Ref.condition`
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(e2),
            step.if(m2Ref.outputs.m2.equals("1"))(e2),
          )(r),
        ],
        // processed root cycle `rOut -> b -> e2 -> rOut`
        [
          step.if(x).dependsOn(
            a2.dependsOn(c),
            b.dependsOn(e2),
            step.if(rOut.outputs.r.equals("1"))(e2),
          )(rOut),
        ],
        // in-SCC `rInRef` forwarding cyclic `bWithRIn`-guarded `dependsOn` edge
        [
          step.if(x).dependsOn(bWithRIn.dependsOn(e2))(pIn),
        ],
      ]
    ) {
      assertThrows(
        () => stepsYaml(bad),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. acyclic counterpart: `eAfter` stays in `scope` via Phase-1-absorbed
  //    `a2 -> eAfter` while outside `b`'s forward reachability, both alone and
  //    when an independent root `r2` widens `eAfter`
  {
    const d = step({ id: "ph3_d", name: "PH3_D", run: "d", outputs: ["d"] });
    const a2 = step({
      id: "ph3_a2",
      name: "PH3_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const e1 = step({
      id: "ph3_e1",
      name: "PH3_E1",
      if: d.outputs.d.equals("1"),
      run: "e1",
      outputs: ["e1"],
    });
    const b = step({
      id: "ph3_b",
      name: "PH3_B",
      if: a2.outputs.a2.equals("1").and(e1.outputs.e1.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c = step({
      id: "ph3_c",
      name: "PH3_C",
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const eAfter = step({
      id: "ph3_ea",
      name: "PH3_EA",
      if: d.outputs.d.equals("1"),
      run: "ea",
      outputs: ["ea"],
    });
    const r1 = step({ id: "ph3_r1", name: "PH3_R1", run: "r1" });
    const r2 = step({ id: "ph3_r2", name: "PH3_R2", run: "r2" });
    const mDead = step({
      id: "ph3_md",
      name: "PH3_MD",
      run: "md",
      outputs: ["m"],
    });
    const mDeadRef = step.dependsOn(step.if(conditions.isFalse())(eAfter))(
      mDead,
    );
    const r1Item = step.if(x).dependsOn(
      a2.dependsOn(c),
      step.if(eAfter.outputs.ea.equals("1"))(a2),
      step.if(k.not())(e1),
      step.if(k.and(b.outputs.b.equals("1")))(eAfter),
    )(r1);
    const r2Item = step.if(x.and(k)).dependsOn(eAfter)(r2);

    // dead StepRef dependency targeting `eAfter` does not mark `mDeadRef` cyclic
    const outDeadDep = stepsYaml([
      step.if(x).dependsOn(
        a2.dependsOn(c),
        step.if(eAfter.outputs.ea.equals("1"))(a2),
        step.if(k.not())(e1),
        step.if(k.and(mDeadRef.outputs.m.equals("1")))(eAfter),
      )(r1),
    ]);
    assertEquals(outDeadDep.includes("- name: PH3_B\n"), false);
    assertEquals(outDeadDep.includes("- name: PH3_MD\n"), true);
    assertEquals(outDeadDep.includes("- name: PH3_EA\n"), true);

    const outAlone = stepsYaml([r1Item]);
    assertEquals(outAlone.includes("- name: PH3_B\n"), true);
    assertEquals(outAlone.includes("- name: PH3_EA\n"), true);
    assertEquals(
      outAlone.indexOf("- name: PH3_D\n") <
          outAlone.indexOf("- name: PH3_C\n") &&
        outAlone.indexOf("- name: PH3_C\n") <
          outAlone.indexOf("- name: PH3_A2\n") &&
        outAlone.indexOf("- name: PH3_A2\n") <
          outAlone.indexOf("- name: PH3_B\n") &&
        outAlone.indexOf("- name: PH3_E1\n") <
          outAlone.indexOf("- name: PH3_B\n") &&
        outAlone.indexOf("- name: PH3_B\n") <
          outAlone.indexOf("- name: PH3_EA\n") &&
        outAlone.indexOf("- name: PH3_EA\n") <
          outAlone.indexOf("- name: PH3_R1\n"),
      true,
    );

    for (const list of [[r1Item, r2Item], [r2Item, r1Item]]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: PH3_B\n"), false);
      assertEquals(out.includes("steps.ph3_b.outputs.b"), false);
      assertEquals(out.includes("- name: PH3_EA\n"), true);
      assertEquals(
        out.indexOf("- name: PH3_D\n") < out.indexOf("- name: PH3_C\n") &&
          out.indexOf("- name: PH3_C\n") < out.indexOf("- name: PH3_A2\n") &&
          out.indexOf("- name: PH3_D\n") < out.indexOf("- name: PH3_E1\n") &&
          out.indexOf("- name: PH3_D\n") < out.indexOf("- name: PH3_EA\n") &&
          out.indexOf("- name: PH3_EA\n") < out.indexOf("- name: PH3_R1\n") &&
          out.indexOf("- name: PH3_EA\n") < out.indexOf("- name: PH3_R2\n"),
        true,
      );
    }
  }
});

Deno.test("coversCondition does not let subsumed status branches synthesize always() from tautologies", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();
  const always = conditions.status.always();

  const buildProbe = (
    prefix: string,
    opts: {
      mIf?: Condition;
      needCond?: Condition;
      pCovCond?: Condition;
      withA3?: boolean;
      extraItems: (
        m: StepLike,
        a1: Step<"a1">,
        a2: Step<"a2">,
        a3?: Step<"a3">,
      ) => StepLike[];
    },
  ): StepLike[] => {
    const needCond = opts.needCond ?? a.and(failure);
    const pCovCond = opts.pCovCond ?? x.or(needCond);
    const a1 = step({
      id: `${prefix}_a1`,
      name: `${prefix}_A1`,
      run: "a1",
      outputs: ["a1"],
    });
    const a2 = step({
      id: `${prefix}_a2`,
      name: `${prefix}_A2`,
      run: "a2",
      outputs: ["a2"],
    });
    const a3 = opts.withA3
      ? step({
        id: `${prefix}_a3`,
        name: `${prefix}_A3`,
        run: "a3",
        outputs: ["a3"],
      })
      : undefined;
    const pCov = step({
      id: `${prefix}_pc`,
      name: `${prefix}_PC`,
      run: "pc",
      outputs: ["p"],
    });
    let bIf = a1.outputs.a1.equals("1")
      .and(a2.outputs.a2.equals("1"))
      .and(pCov.outputs.p.equals("1"));
    if (a3) bIf = bIf.and(a3.outputs.a3.equals("1"));
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: bIf,
      run: "b",
      outputs: ["b"],
    });
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const m = step.dependsOn(step.if(needCond)(c))(
      step({
        id: `${prefix}_m`,
        name: `${prefix}_M`,
        if: opts.mIf,
        run: "m",
      }),
    );
    return [
      step.if(needCond).dependsOn(m)(b),
      step.if(pCovCond).dependsOn(m)(pCov),
      ...opts.extraItems(m, a1, a2, a3),
      step.if(y).dependsOn(e)(a1),
      step.if(needCond)(e),
    ];
  };

  // 1. cyclic probes: `x && failure()` is subsumed by `pCov`'s `x`, so
  //    combining it with a post-expansion tautology (`k && (p || !p)` + `!k`),
  //    a pre-expansion tautology (`k` + `!k`, single or split), a tautological
  //    or non-tautological `curCfg`, or complementary status branches
  //    (`x && failure()` + `x && !failure()`) must not synthesize `always()`
  //    and spare `e`
  const cyclicCases: StepLike[][] = [
    buildProbe("csa_post", {
      extraItems: (m, a1, a2) => [
        step.if(k.and(p.or(p.not()))).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(x.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_pre", {
      extraItems: (m, a1, a2) => [
        step.if(k).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(x.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_split", {
      withA3: true,
      extraItems: (m, a1, a2, a3) => [
        step.if(k).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a3!),
        step.if(x.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_cfg", {
      mIf: q.or(q.not()),
      extraItems: (m, a1, a2) => [
        step.if(k.and(p.or(p.not()))).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(x.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_cfg_pre", {
      mIf: q.or(q.not()),
      extraItems: (m, a1, a2) => [
        step.if(k).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(x.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_cfg_p", {
      mIf: p,
      needCond: a.and(p).and(failure),
      extraItems: (m, a1, a2) => [
        step.if(k).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(x.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_comp", {
      needCond: a.and(x).and(cancelled),
      extraItems: (m, a1, a2) => [
        step.if(x.and(failure)).dependsOn(m)(a1),
        step.if(x.and(failure.not())).dependsOn(m)(a2),
      ],
    }),
    // non-status tautology `k || !k` paired with `z && failure()` evaluates to
    // `success() || (z && failure())` and does not cover `a && failure()`
    buildProbe("csa_ok_z", {
      extraItems: (m, a1, a2) => [
        step.if(k.and(p.or(p.not()))).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(z.and(failure)).dependsOn(m)(a2),
      ],
    }),
    buildProbe("csa_ok_pre_z", {
      extraItems: (m, a1, a2) => [
        step.if(k).dependsOn(m)(a1),
        step.if(k.not()).dependsOn(m)(a1),
        step.if(z.and(failure)).dependsOn(m)(a2),
      ],
    }),
  ];
  for (const items of cyclicCases) {
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. acyclic counterparts: explicit `always()` or complementary status pair
  //    legitimately covers the status-check need
  for (
    const [prefix, items] of [
      [
        "csa_ok_alw",
        buildProbe("csa_ok_alw", {
          extraItems: (m, a1, a2) => [
            step.if(always).dependsOn(m)(a1),
            step.if(x.and(failure)).dependsOn(m)(a2),
          ],
        }),
      ],
      [
        "csa_ok_comp",
        buildProbe("csa_ok_comp", {
          needCond: a.and(x).and(always),
          pCovCond: z.or(a.and(x).and(always)),
          extraItems: (m, a1, a2) => [
            step.if(x.and(failure)).dependsOn(m)(a1),
            step.if(x.and(failure.not())).dependsOn(m)(a2),
          ],
        }),
      ],
    ] as const
  ) {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_D\n`), true);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), true);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_C\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_M\n`) &&
          out.indexOf(`- name: ${prefix}_M\n`) <
            out.indexOf(`- name: ${prefix}_A1\n`) &&
          out.indexOf(`- name: ${prefix}_A1\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }
});

Deno.test("findMinimal and forwardPropGroup match factored and merged suppressor status branches", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const v = expr("matrix.v").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const u1 = expr("matrix.u1").equals("1");
  const u2 = expr("matrix.u2").equals("1");
  const bCond = expr("matrix.b").equals("1");
  const k = expr("matrix.k").equals("1");
  const c1 = expr("matrix.c1").equals("1");
  const c2 = expr("matrix.c2").equals("1");
  const d1 = expr("matrix.d1").equals("1");
  const d2 = expr("matrix.d2").equals("1");
  const failure = conditions.status.failure();

  // 1. `findMinimal`: factored/merged suppressors, OR-covered status branches
  //    on a needed root (`r2`), and multiple `sourceRoots` where one also
  //    carries a suppressor
  {
    const buildFindMinimalCase = (
      prefix: string,
      opts: {
        factor: Condition;
        pConjIf?: Condition;
        mergedSuppressors?: boolean;
        r2OrStatus?: boolean;
        r2Absorbs?: boolean;
      },
    ): StepLike[] => {
      const f = opts.factor;
      const effP = opts.pConjIf ? f.and(opts.pConjIf).and(p) : f.and(p);
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const a = step({
        id: `${prefix}_a`,
        name: `${prefix}_A`,
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `${prefix}_a2`,
        name: `${prefix}_A2`,
        run: "a2",
        outputs: ["a2"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const a2RefConj = step.dependsOn(
        step.if(effP.and(failure).and(bStep.outputs.b.equals("1")))(d),
      )(a2);
      const pConj = step({
        id: `${prefix}_pc`,
        name: `${prefix}_PC`,
        if: opts.pConjIf,
        run: "pc",
      });
      const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
      const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
      const r2Deps: StepLike[] = [step.if(f.and(u1))(pConj)];
      if (opts.r2OrStatus) {
        r2Deps.push(
          step.if(f.and(u2))(pConj),
          step.if(f.and(u1.or(u2)).and(failure))(pConj),
        );
      }
      if (opts.r2Absorbs) {
        r2Deps.push(step.if(effP.and(failure))(a.dependsOn(e)));
      }
      const r2Item = step.dependsOn(...r2Deps)(r2);

      if (opts.mergedSuppressors) {
        const rSup1 = step({
          id: `${prefix}_rs1`,
          name: `${prefix}_RS1`,
          run: "rs1",
        });
        const rSup2 = step({
          id: `${prefix}_rs2`,
          name: `${prefix}_RS2`,
          run: "rs2",
        });
        return [
          step.if(f.and(p))(pConj),
          step.if(f.and(u1).and(failure))(pConj),
          step.if(f.and(p).and(failure).and(a2RefConj.outputs.a2.equals("1")))(
            pConj,
          ),
          r2Item,
          step.if(f.and(z).and(bCond).and(failure)).dependsOn(pConj)(rSup1),
          step.if(f.and(z).and(bCond.not()).and(failure)).dependsOn(pConj)(
            rSup2,
          ),
          step.dependsOn(
            step.if(f.and(u1))(pConj),
            step.if(f.and(z))(pConj),
            step.if(effP.and(failure))(a.dependsOn(e)),
          )(r),
        ];
      }
      const rSup = step({
        id: `${prefix}_rs`,
        name: `${prefix}_RS`,
        run: "rs",
      });
      return [
        step.if(f.and(p))(pConj),
        step.if(f.and(u1).and(failure))(pConj),
        step.if(f.and(p).and(failure).and(a2RefConj.outputs.a2.equals("1")))(
          pConj,
        ),
        r2Item,
        step.if(f.and(bCond).and(failure)).dependsOn(pConj)(rSup),
        step.dependsOn(
          step.if(f.and(u1))(pConj),
          step.if(f.and(bCond))(pConj),
          step.if(effP.and(failure))(a.dependsOn(e)),
        )(r),
      ];
    };

    const buildMultiSourceRootCase = (
      prefix: string,
      r2Absorbs: boolean,
    ): StepLike[] => {
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const a = step({
        id: `${prefix}_a`,
        name: `${prefix}_A`,
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `${prefix}_a2`,
        name: `${prefix}_A2`,
        run: "a2",
        outputs: ["a2"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const a2RefConj = step.dependsOn(
        step.if(x.and(p).and(failure).and(bStep.outputs.b.equals("1")))(d),
      )(a2);
      const pConj = step({
        id: `${prefix}_pc`,
        name: `${prefix}_PC`,
        run: "pc",
      });
      const p1 = step({ id: `${prefix}_p1`, name: `${prefix}_P1`, run: "p1" });
      const p2 = step({ id: `${prefix}_p2`, name: `${prefix}_P2`, run: "p2" });
      const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
      const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
      const r2Item = r2Absorbs
        ? step.dependsOn(
          step.if(x.and(u1))(pConj),
          step.if(x.and(p).and(failure))(a.dependsOn(e)),
        )(r2)
        : step.if(x.and(u1)).dependsOn(pConj)(r2);
      return [
        step.dependsOn(
          step.if(x.and(p))(pConj),
          step.if(x.and(u1).and(failure))(pConj),
          step.if(x.and(v).and(failure))(pConj),
          step.if(x.and(p).and(failure).and(a2RefConj.outputs.a2.equals("1")))(
            pConj,
          ),
        )(p1),
        step.dependsOn(
          step.if(x.and(p))(pConj),
          step.if(x.and(u1).and(failure))(pConj),
          step.if(x.and(p).and(failure).and(a2RefConj.outputs.a2.equals("1")))(
            pConj,
          ),
        )(p2),
        r2Item,
        step.dependsOn(
          step.if(x.and(u1))(pConj),
          step.if(x.and(v))(pConj),
          step.if(x.and(p).and(failure))(a.dependsOn(e)),
        )(r),
      ];
    };

    for (
      const items of [
        buildFindMinimalCase("fms_x", { factor: x }),
        buildFindMinimalCase("fms_xy", { factor: x.and(y), pConjIf: q }),
        buildFindMinimalCase("fms_mrg", { factor: x, mergedSuppressors: true }),
        buildFindMinimalCase("fms_or", {
          factor: x,
          mergedSuppressors: true,
          r2OrStatus: true,
        }),
        buildMultiSourceRootCase("fms_ms", false),
      ]
    ) {
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }

    // separate non-status `f && p` does not subsume `f && p && failure() && a2RefConj.a2`,
    // so `pConj` independently injects `a2RefConj` without `r`/`r2`
    for (
      const items of [
        buildFindMinimalCase("fms_ok", { factor: x, r2Absorbs: true }),
        buildFindMinimalCase("fms_or_ok", {
          factor: x,
          mergedSuppressors: true,
          r2OrStatus: true,
          r2Absorbs: true,
        }),
        buildMultiSourceRootCase("fms_ms_ok", true),
      ]
    ) {
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 2. `forwardPropGroup`: Phase-2 forwarding on a conditional `mid` with
  //    multi-disjunct common factors, over-32 sibling branches, and factored /
  //    merged status suppressors must keep merged branch attribution exact
  //    without hitting root-enumeration truncation or hiding cycles
  {
    const buildStatusFpgCase = (
      prefix: string,
      opts: {
        factor: Condition;
        mergedSuppressors?: boolean;
        allAbsorb: boolean;
      },
    ): StepLike[] => {
      const f = opts.factor;
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const a = step({
        id: `${prefix}_a`,
        name: `${prefix}_A`,
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `${prefix}_a2`,
        name: `${prefix}_A2`,
        run: "a2",
        outputs: ["a2"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        if: f.and(p).and(failure).and(dRef.outputs.d.equals("1")),
        run: "c",
      });
      const mid = step({
        id: `${prefix}_mid`,
        name: `${prefix}_MID`,
        run: "mid",
        outputs: ["m"],
      });
      const ae = step.if(f.and(p).and(failure))(a.dependsOn(e));
      const makePhase2 = (
        id: string,
        cond: Condition,
        withAe: boolean,
      ): StepLike => {
        const inner = step({
          id: `${prefix}_${id}_i`,
          name: `${prefix}_${id}_I`,
          run: id,
        });
        const outer = step({
          id: `${prefix}_${id}`,
          name: `${prefix}_${id.toUpperCase()}`,
          run: id,
        });
        const innerRef = step.if(cond.and(mid.outputs.m.equals("1")))(inner);
        return withAe
          ? step.dependsOn(innerRef, ae)(outer)
          : step.dependsOn(innerRef)(outer);
      };

      const items: StepLike[] = [
        step.if(y).dependsOn(
          a2.dependsOn(c),
          step.if(y.and(failure))(a.dependsOn(e)),
        )(mid),
        makePhase2("p1b", f.and(p).and(k).and(failure), opts.allAbsorb),
        makePhase2("p2", f.and(p).and(k.not()).and(failure), opts.allAbsorb),
        makePhase2("p3", f.and(p), true),
        makePhase2(
          "pabs",
          f.and(
            (opts.mergedSuppressors ? z : bCond).or(p.and(k).and(failure)),
          ),
          true,
        ),
      ];
      if (opts.mergedSuppressors) {
        items.push(
          makePhase2("ps1", f.and(z).and(bCond).and(failure), true),
          makePhase2("ps2", f.and(z).and(bCond.not()).and(failure), true),
        );
      } else {
        items.push(makePhase2("ps", f.and(bCond).and(failure), true));
      }
      for (let i = 0; i < 6; i++) {
        const si = expr(`matrix.s${i}`).equals("1");
        for (const suf of ["a", "b"]) {
          items.push(makePhase2(`s${i}${suf}`, f.and(si), true));
        }
      }
      return items;
    };

    const buildNonStatusFpgCase = (
      prefix: string,
      opts: {
        factor: Condition;
        siblingCount: number;
        allAbsorb: boolean;
      },
    ): StepLike[] => {
      const f = opts.factor;
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const a = step({
        id: `${prefix}_a`,
        name: `${prefix}_A`,
        run: "a",
        outputs: ["a"],
      });
      const a2 = step({
        id: `${prefix}_a2`,
        name: `${prefix}_A2`,
        run: "a2",
        outputs: ["a2"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: a.outputs.a.equals("1").and(a2.outputs.a2.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        if: f.and(p).and(dRef.outputs.d.equals("1")),
        run: "c",
      });
      const mid = step({
        id: `${prefix}_mid`,
        name: `${prefix}_MID`,
        run: "mid",
        outputs: ["m"],
      });
      const np1 = step({
        id: `${prefix}_np1`,
        name: `${prefix}_NP1`,
        if: f.and(p).and(k).and(mid.outputs.m.equals("1")),
        run: "np1",
      });
      const np2 = step({
        id: `${prefix}_np2`,
        name: `${prefix}_NP2`,
        if: f.and(p).and(k.not()).and(mid.outputs.m.equals("1")),
        run: "np2",
      });
      const ae = step.if(f.and(p))(a.dependsOn(e));
      const items: StepLike[] = [
        step.if(y).dependsOn(a2.dependsOn(c), step.if(y)(a.dependsOn(e)))(mid),
        opts.allAbsorb ? step.dependsOn(ae)(np1) : np1,
        opts.allAbsorb ? step.dependsOn(ae)(np2) : np2,
      ];
      for (let i = 0; i < opts.siblingCount; i++) {
        const si = expr(`matrix.s${i}`).equals("1");
        const sufs = i < 6 ? ["a", "b"] : ["a"];
        for (const suf of sufs) {
          const s = step({
            id: `${prefix}_s${i}${suf}`,
            name: `${prefix}_S${i}${suf}`,
            if: f.and(si).and(mid.outputs.m.equals("1")),
            run: `s${i}${suf}`,
          });
          items.push(step.dependsOn(ae)(s));
        }
      }
      return items;
    };

    for (
      const { prefix, items } of [
        {
          prefix: "fpg_sx_ok",
          items: buildStatusFpgCase("fpg_sx_ok", {
            factor: x,
            allAbsorb: true,
          }),
        },
        {
          prefix: "fpg_sm_ok",
          items: buildStatusFpgCase("fpg_sm_ok", {
            factor: c1.or(c2).and(d1.or(d2)),
            mergedSuppressors: true,
            allAbsorb: true,
          }),
        },
        {
          prefix: "fpg_nmd_ok",
          items: buildNonStatusFpgCase("fpg_nmd_ok", {
            factor: c1.or(c2),
            siblingCount: 6,
            allAbsorb: true,
          }),
        },
        {
          prefix: "fpg_n34_ok",
          items: buildNonStatusFpgCase("fpg_n34_ok", {
            factor: x,
            siblingCount: 34,
            allAbsorb: true,
          }),
        },
      ]
    ) {
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_E\n`) &&
            out.indexOf(`- name: ${prefix}_E\n`) <
              out.indexOf(`- name: ${prefix}_A\n`),
          true,
        );
      }
    }

    for (
      const items of [
        buildStatusFpgCase("fpg_sx_cyc", { factor: x, allAbsorb: false }),
        buildStatusFpgCase("fpg_sm_cyc", {
          factor: c1.or(c2).and(d1.or(d2)),
          mergedSuppressors: true,
          allAbsorb: false,
        }),
        buildNonStatusFpgCase("fpg_nmd_cyc", {
          factor: c1.or(c2),
          siblingCount: 6,
          allAbsorb: false,
        }),
        buildNonStatusFpgCase("fpg_n34_cyc", {
          factor: x,
          siblingCount: 34,
          allAbsorb: false,
        }),
      ]
    ) {
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }
});

Deno.test("unconditional steps preserve non-status slices of factored status-bearing conditions", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const k = expr("matrix.k").equals("1");
  const failure = conditions.status.failure();

  // 1. direct factored status-bearing delivery onto a globally unconditional
  //    step (`u.dependsOn(e)`), including nested factors and >256-branch products
  {
    let wideUCond: Condition = expr("matrix.a0").equals("1").or(
      expr("matrix.b0").equals("1").and(failure),
    );
    let wideCCond: Condition = expr("matrix.a0").equals("1");
    for (let i = 1; i < 9; i++) {
      const ai = expr(`matrix.a${i}`).equals("1");
      const bi = expr(`matrix.b${i}`).equals("1");
      wideUCond = wideUCond.and(ai.or(bi.and(failure)));
      wideCCond = wideCCond.and(ai);
    }

    for (
      const { prefix, uCond, cCond } of [
        {
          prefix: "usf_basic",
          uCond: x.and(a.or(b.and(failure))),
          cCond: x.and(a),
        },
        {
          prefix: "usf_nested",
          uCond: x.and(y.or(k.and(failure))).and(a.or(b.and(failure))),
          cCond: x.and(y).and(a),
        },
        {
          prefix: "usf_wide",
          uCond: wideUCond,
          cCond: wideCCond,
        },
      ]
    ) {
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const u = step({
        id: `${prefix}_u`,
        name: `${prefix}_U`,
        run: "u",
        outputs: ["u"],
      });
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        run: "c",
        outputs: ["c"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
      const items: StepLike[] = [
        u,
        step.dependsOn(
          step.if(uCond)(u.dependsOn(e)),
          step.if(cCond)(step.if(dRef.outputs.d.equals("1"))(c)),
        )(r),
      ];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_E\n`) &&
            out.indexOf(`- name: ${prefix}_E\n`) <
              out.indexOf(`- name: ${prefix}_U\n`),
          true,
        );
      }
    }
  }

  // 2. unconditional step with its own `e -> d` dependency across Phase-1
  //    directContexts, Phase-2 propagatedDirect, in-SCC `applyBranch`, and
  //    in-SCC `deliveryQueue`: non-status `x && a` resolves acyclically while
  //    the status-bearing disjunct `x && b && failure()` stays blocked
  {
    const buildOwnDepCase = (
      prefix: string,
      mode: "direct" | "phase2" | "inscc_apply" | "inscc_delivery",
      cCond: Condition,
    ): StepLike[] => {
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
        outputs: ["e"],
      });
      const u = step({
        id: `${prefix}_u`,
        name: `${prefix}_U`,
        if: e.outputs.e.equals("1"),
        run: "u",
        outputs: ["u"],
      });
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        run: "c",
        outputs: ["c"],
      });
      const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
      const factored = x.and(a.or(b.and(failure)));

      if (mode === "direct") {
        const bStep = step({
          id: `${prefix}_b`,
          name: `${prefix}_B`,
          if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
          run: "b",
          outputs: ["b"],
        });
        const dRef = step.if(bStep.outputs.b.equals("1"))(d);
        return [
          u,
          step.dependsOn(
            step.if(factored)(u),
            step.if(cCond)(step.if(dRef.outputs.d.equals("1"))(c)),
          )(r),
        ];
      }

      if (mode === "phase2") {
        const bStep = step({
          id: `${prefix}_b`,
          name: `${prefix}_B`,
          if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
          run: "b",
          outputs: ["b"],
        });
        const dRef = step.if(bStep.outputs.b.equals("1"))(d);
        const mid = step({
          id: `${prefix}_mid`,
          name: `${prefix}_MID`,
          run: "mid",
          outputs: ["m"],
        });
        const q = step({
          id: `${prefix}_q`,
          name: `${prefix}_Q`,
          if: factored.and(mid.outputs.m.equals("1")),
          run: "q",
        });
        return [
          u,
          step.dependsOn(
            q,
            step.if(y).dependsOn(u)(mid),
            step.if(cCond)(step.if(dRef.outputs.d.equals("1"))(c)),
          )(r),
        ];
      }

      const m = step({
        id: `${prefix}_m`,
        name: `${prefix}_M`,
        if: mode === "inscc_apply"
          ? factored.and(u.outputs.u.equals("1"))
          : undefined,
        run: "m",
        outputs: ["m"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: u.outputs.u.equals("1")
          .and(c.outputs.c.equals("1"))
          .and(m.outputs.m.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      return [
        u,
        step.dependsOn(
          mode === "inscc_apply" ? m : step.if(factored)(m.dependsOn(u)),
          step.if(cCond)(step.if(dRef.outputs.d.equals("1"))(c)),
        )(r),
      ];
    };

    for (
      const mode of [
        "direct",
        "phase2",
        "inscc_apply",
        "inscc_delivery",
      ] as const
    ) {
      const okPrefix = `usf_${mode}_ok`;
      const okItems = buildOwnDepCase(okPrefix, mode, x.and(a));
      for (const list of [okItems, [...okItems].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${okPrefix}_B\n`), false);
        assertEquals(out.includes(`steps.${okPrefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${okPrefix}_D\n`) <
              out.indexOf(`- name: ${okPrefix}_E\n`) &&
            out.indexOf(`- name: ${okPrefix}_E\n`) <
              out.indexOf(`- name: ${okPrefix}_U\n`),
          true,
        );
      }

      const cycItems = buildOwnDepCase(
        `usf_${mode}_cyc`,
        mode,
        x.and(b).and(failure),
      );
      for (const list of [cycItems, [...cycItems].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 3. wrapper-only `&&` / `||` step sources and contradictory non-status
  //    slices inside factored status-bearing conditions must not leak or
  //    widen to `isTrue()` on globally unconditional steps
  {
    const z = expr("matrix.z").equals("1");
    for (
      const { prefix, isOrWrapper } of [
        { prefix: "usf_wand", isOrWrapper: false },
        { prefix: "usf_wor", isOrWrapper: true },
      ]
    ) {
      const s = step({
        id: `${prefix}_s`,
        name: `${prefix}_S`,
        run: "s",
        outputs: ["o"],
      });
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
        outputs: ["e"],
      });
      const u = step({
        id: `${prefix}_u`,
        name: `${prefix}_U`,
        if: e.outputs.e.equals("1"),
        run: "u",
        outputs: ["u"],
      });
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        run: "c",
        outputs: ["c"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
      const untypedS = expr(`steps.${prefix}_s.outputs.o`).equals("1");
      const typedFactored = isOrWrapper
        ? a.or(untypedS.and(failure))
        : x.and(a.or(untypedS.and(failure)));
      const rawFactored = new ExpressionValue(
        typedFactored.toExpression(),
        s,
      );
      const items: StepLike[] = [
        s,
        u,
        step.dependsOn(
          step.if(typedFactored)(u),
          step.if(rawFactored)(u),
          step.if(z)(step.if(dRef.outputs.d.equals("1"))(c)),
        )(r),
      ];
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }

    // contradictory non-status slice `s.o == '1' && s.o != '1'` inside a
    // satisfiable factored condition `s.o == '1' && (s.o != '1' || (b && failure()))`
    const s = step({
      id: "usf_con_s",
      name: "usf_con_S",
      run: "s",
      outputs: ["o"],
    });
    const d = step({
      id: "usf_con_d",
      name: "usf_con_D",
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: "usf_con_e",
      name: "usf_con_E",
      if: d.outputs.d.equals("1"),
      run: "e",
      outputs: ["e"],
    });
    const u = step({
      id: "usf_con_u",
      name: "usf_con_U",
      if: e.outputs.e.equals("1"),
      run: "u",
      outputs: ["u"],
    });
    const c = step({
      id: "usf_con_c",
      name: "usf_con_C",
      run: "c",
      outputs: ["c"],
    });
    const bStep = step({
      id: "usf_con_b",
      name: "usf_con_B",
      if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const r = step({ id: "usf_con_r", name: "usf_con_R", run: "r" });
    const items: StepLike[] = [
      s,
      u,
      step.dependsOn(
        step.if(
          s.outputs.o.equals("1").and(
            s.outputs.o.notEquals("1").or(b.and(failure)),
          ),
        )(u),
        step.if(x.and(b).and(failure))(step.if(dRef.outputs.d.equals("1"))(c)),
      )(r),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. >256-branch factored status trigger on globally unconditional `u`
  //    through `uncondTriggerRoots` and in-SCC `widensDep` `deliveryQueue`
  //    when the non-status disjunct carries a cyclic step reference
  {
    const b8 = expr("matrix.b8").equals("1");
    for (
      const mode of ["uncond_trigger", "inscc_delivery_trigger"] as const
    ) {
      const prefix = `usf_${mode}`;
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const u = step({
        id: `${prefix}_u`,
        name: `${prefix}_U`,
        run: "u",
        outputs: ["u"],
      });
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        run: "c",
        outputs: ["c"],
      });
      const m = step({
        id: `${prefix}_m`,
        name: `${prefix}_M`,
        run: "m",
        outputs: ["m"],
      });
      const bStep = mode === "uncond_trigger"
        ? step({
          id: `${prefix}_b`,
          name: `${prefix}_B`,
          if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
          run: "b",
          outputs: ["b"],
        })
        : step({
          id: `${prefix}_b`,
          name: `${prefix}_B`,
          if: u.outputs.u.equals("1")
            .and(c.outputs.c.equals("1"))
            .and(m.outputs.m.equals("1")),
          run: "b",
          outputs: ["b"],
        });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const cyc = step({
        id: `${prefix}_cyc`,
        name: `${prefix}_CYC`,
        if: bStep.outputs.b.equals("1"),
        run: "cyc",
        outputs: ["o"],
      });

      const factors: Condition[] = [];
      let needCond: Condition = expr("matrix.a0").equals("1");
      for (let i = 0; i < 8; i++) {
        const ai = expr(`matrix.a${i}`).equals("1");
        const bi = expr(`matrix.b${i}`).equals("1");
        factors.push(ai.or(bi.and(failure)));
        if (i > 0) needCond = needCond.and(ai);
      }
      // place the cyclic factor in the middle so breadth-first expansion of
      // outer factors hits a 256-branch cap before reaching it
      factors.splice(4, 0, cyc.outputs.o.equals("1").or(b8.and(failure)));
      let wideCond: Condition = factors[0];
      for (let i = 1; i < factors.length; i++) {
        wideCond = wideCond.and(factors[i]);
      }
      needCond = needCond.and(b8).and(failure);

      const uRef = step.if(wideCond)(u.dependsOn(e));
      const p = step({ id: `${prefix}_p`, name: `${prefix}_P`, run: "p" });
      const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
      const items: StepLike[] = mode === "uncond_trigger"
        ? [
          u,
          step.dependsOn(
            step.if(uRef.outputs.u.equals("1"))(p),
            step.if(needCond)(step.if(dRef.outputs.d.equals("1"))(c)),
          )(r),
        ]
        : [
          u,
          step.dependsOn(
            step.if(m.dependsOn(uRef).outputs.m.equals("1"))(p),
            step.if(needCond)(step.if(dRef.outputs.d.equals("1"))(c)),
          )(r),
        ];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_E\n`) &&
            out.indexOf(`- name: ${prefix}_E\n`) <
              out.indexOf(`- name: ${prefix}_U\n`),
          true,
        );
      }
    }
  }
});

Deno.test("restrictNeedToForwarded and stripStatusConjuncts preserve disjuncts inside factored status needs", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const k = expr("matrix.k").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const cCond = expr("matrix.c").equals("1");
  const fCond = expr("matrix.f").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. `restrictNeedToForwarded`: factored status need `x && (a || (b && failure()))`
  //    and 2-level nested factored need `x && (a || (b && (c || (f && failure()))))`
  //    must retain `(a || b)` / `(a || (b && (c || f)))` instead of collapsing
  //    to `isTrue()` when `predProps` covers the stripped non-status skeleton
  {
    const buildRestrictCase = (
      prefix: string,
      opts: { nested?: boolean; isCyclic: boolean },
    ): StepLike[] => {
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e1 = step({
        id: `${prefix}_e1`,
        name: `${prefix}_E1`,
        if: d.outputs.d.equals("1"),
        run: "e1",
      });
      const e2 = step({
        id: `${prefix}_e2`,
        name: `${prefix}_E2`,
        if: d.outputs.d.equals("1"),
        run: "e2",
      });
      const gp = step({
        id: `${prefix}_gp`,
        name: `${prefix}_GP`,
        run: "gp",
        outputs: ["gp"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: gp.outputs.gp.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const s = step({
        id: `${prefix}_s`,
        name: `${prefix}_S`,
        if: dRef.outputs.d.equals("1"),
        run: "s",
      });
      const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });

      if (opts.nested) {
        const comb = a.or(b.and(cCond)).or(b.and(fCond).and(failure));
        const gpRef = gp.dependsOn(
          step.if(a)(m.dependsOn(step.if(a)(s))),
          step.if(b.and(cCond))(m.dependsOn(step.if(b.and(cCond))(s))),
          step.if(b.and(fCond))(
            m.dependsOn(step.if(b.and(fCond).and(failure))(s)),
          ),
          step.if(opts.isCyclic ? k.and(a.or(b.and(cCond))) : k.and(comb))(e1),
          step.if(y)(e2),
        );
        return [
          step.if(x)(gpRef),
          step.if(x.and(k.not()).and(comb))(e2),
        ];
      }

      const comb = a.or(b.and(failure));
      const gpRef = gp.dependsOn(
        step.if(a)(m.dependsOn(step.if(a)(s))),
        step.if(b)(m.dependsOn(step.if(b.and(failure))(s))),
        step.if(opts.isCyclic ? k.and(a) : k.and(comb))(e1),
        step.if(y)(e2),
      );
      return [
        step.if(x)(gpRef),
        step.if(x.and(k.not()).and(comb))(e2),
      ];
    };

    for (
      const { prefix, nested } of [
        { prefix: "rnf_basic", nested: false },
        { prefix: "rnf_nested", nested: true },
      ]
    ) {
      const okItems = buildRestrictCase(`${prefix}_ok`, {
        nested,
        isCyclic: false,
      });
      for (const list of [okItems, [...okItems].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${prefix}_ok_B\n`), false);
        assertEquals(out.includes(`steps.${prefix}_ok_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_ok_D\n`) <
              out.indexOf(`- name: ${prefix}_ok_E1\n`) &&
            out.indexOf(`- name: ${prefix}_ok_E1\n`) <
              out.indexOf(`- name: ${prefix}_ok_GP\n`),
          true,
        );
      }

      const cycItems = buildRestrictCase(`${prefix}_cyc`, {
        nested,
        isCyclic: true,
      });
      for (const list of [cycItems, [...cycItems].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 2. `narrowToUncovered` + `stripStatusConjuncts`: contributing predecessor
  //    `m1` widened to `z` by an unrelated listing must narrow against
  //    `stripStatusConjuncts(x && (a || (b && failure()))) = x && (a || b)`
  //    so `gp` (`x && z && (a || b)`) is retained as a causal stop node
  {
    const buildNarrowStripCase = (
      prefix: string,
      isCyclic: boolean,
    ): StepLike[] => {
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const e1 = step({
        id: `${prefix}_e1`,
        name: `${prefix}_E1`,
        if: d.outputs.d.equals("1"),
        run: "e1",
      });
      const e2 = step({
        id: `${prefix}_e2`,
        name: `${prefix}_E2`,
        if: d.outputs.d.equals("1"),
        run: "e2",
      });
      const gp = step({
        id: `${prefix}_gp`,
        name: `${prefix}_GP`,
        run: "gp",
        outputs: ["gp"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: gp.outputs.gp.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const s = step({
        id: `${prefix}_s`,
        name: `${prefix}_S`,
        if: x.and(dRef.outputs.d.equals("1")),
        run: "s",
      });
      const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
      const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
      const a2 = step({ id: `${prefix}_a2`, name: `${prefix}_A2`, run: "a2" });
      const comb = a.or(b.and(failure));

      const gpRef = gp.dependsOn(
        step.if(z.and(a))(m1.dependsOn(step.if(a)(s))),
        step.if(z.and(b))(m1.dependsOn(step.if(b.and(failure))(s))),
        step.if(isCyclic ? k.and(a) : k.and(comb))(e1),
        step.if(y)(e2),
      );
      return [
        step.if(x)(gpRef),
        step.if(z)(m1),
        step.if(x.and(z.not())).dependsOn(
          step.if(a)(m2.dependsOn(step.if(a)(s))),
          step.if(b)(m2.dependsOn(step.if(b.and(failure))(s))),
          step.if(comb)(e2),
        )(a2),
        step.if(x.and(k.not()).and(comb))(e2),
      ];
    };

    const okItems = buildNarrowStripCase("rnf_narrow_ok", false);
    for (const list of [okItems, [...okItems].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("- name: rnf_narrow_ok_B\n"), false);
      assertEquals(out.includes("steps.rnf_narrow_ok_b.outputs.b"), false);
      assertEquals(
        out.indexOf("- name: rnf_narrow_ok_D\n") <
            out.indexOf("- name: rnf_narrow_ok_E1\n") &&
          out.indexOf("- name: rnf_narrow_ok_E1\n") <
            out.indexOf("- name: rnf_narrow_ok_GP\n"),
        true,
      );
    }

    const cycItems = buildNarrowStripCase("rnf_narrow_cyc", true);
    for (const list of [cycItems, [...cycItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. `forwarded.some(containsStatusCheck)` in `restrictNeedToForwarded`:
  //    (a) acyclic: `m` carries subsumed `x && p && cancelled()` alongside
  //        `x && p`, `x && a`, `x && b` (`hasUnabsorbedStatusCover = false`),
  //        so `coversCondition(m.predProps, curNeed)` returns false and
  //        `restrictNeedToForwarded` must expand and strip `failure()` on `b`
  //    (b) cyclic: `need = x && cancelled() && (a || b)` where `m` carries
  //        `x && a && cancelled()` from `p1` (subsumed by `gp`'s `x && a`) and
  //        `x && b` from `p2`; expanding `(a || b)` preserves `cancelled()` on
  //        `a` so non-status `gp` stays out of `stopNodes` and `avoidCycle`
  //        retains `gp -> e1`
  {
    const p = expr("matrix.p").equals("1");

    // (a) acyclic mixed-status `forwardedHasStatus` case
    {
      const d = step({
        id: "rnf_mix_ok_d",
        name: "rnf_mix_ok_D",
        run: "d",
        outputs: ["d"],
      });
      const e1 = step({
        id: "rnf_mix_ok_e1",
        name: "rnf_mix_ok_E1",
        if: d.outputs.d.equals("1"),
        run: "e1",
      });
      const e2 = step({
        id: "rnf_mix_ok_e2",
        name: "rnf_mix_ok_E2",
        if: d.outputs.d.equals("1"),
        run: "e2",
      });
      const gp = step({
        id: "rnf_mix_ok_gp",
        name: "rnf_mix_ok_GP",
        run: "gp",
        outputs: ["gp"],
      });
      const bStep = step({
        id: "rnf_mix_ok_b",
        name: "rnf_mix_ok_B",
        if: gp.outputs.gp.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(bStep.outputs.b.equals("1"))(d);
      const s = step({
        id: "rnf_mix_ok_s",
        name: "rnf_mix_ok_S",
        if: dRef.outputs.d.equals("1"),
        run: "s",
      });
      const m = step({ id: "rnf_mix_ok_m", name: "rnf_mix_ok_M", run: "m" });
      const comb = a.or(b.and(failure));
      const gpRef = gp.dependsOn(
        step.if(p)(m),
        step.if(p.and(cancelled))(m),
        step.if(a)(m.dependsOn(step.if(a)(s))),
        step.if(b)(m.dependsOn(step.if(b.and(failure))(s))),
        step.if(k.and(comb))(e1),
        step.if(y)(e2),
      );
      const items: StepLike[] = [
        step.if(x)(gpRef),
        step.if(x.and(k.not()).and(comb))(e2),
      ];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes("- name: rnf_mix_ok_B\n"), false);
        assertEquals(out.includes("steps.rnf_mix_ok_b.outputs.b"), false);
        assertEquals(
          out.indexOf("- name: rnf_mix_ok_D\n") <
              out.indexOf("- name: rnf_mix_ok_E1\n") &&
            out.indexOf("- name: rnf_mix_ok_E1\n") <
              out.indexOf("- name: rnf_mix_ok_GP\n"),
          true,
        );
      }
    }

    // (b) cyclic probe: common-factored `x && cancelled() && (a || b)` must
    //     keep `cancelled()` on `a` rather than stripping it to `x && (a || b)`
    {
      const d = step({
        id: "rnf_mix_cyc_d",
        name: "rnf_mix_cyc_D",
        run: "d",
        outputs: ["d"],
      });
      const e1 = step({
        id: "rnf_mix_cyc_e1",
        name: "rnf_mix_cyc_E1",
        if: d.outputs.d.equals("1"),
        run: "e1",
      });
      const gp = step({
        id: "rnf_mix_cyc_gp",
        name: "rnf_mix_cyc_GP",
        run: "gp",
        outputs: ["gp"],
      });
      const p1 = step({
        id: "rnf_mix_cyc_p1",
        name: "rnf_mix_cyc_P1",
        run: "p1",
        outputs: ["o"],
      });
      const p2 = step({
        id: "rnf_mix_cyc_p2",
        name: "rnf_mix_cyc_P2",
        run: "p2",
        outputs: ["o"],
      });
      const bStep = step({
        id: "rnf_mix_cyc_b",
        name: "rnf_mix_cyc_B",
        if: gp.outputs.gp.equals("1")
          .and(p1.outputs.o.equals("1"))
          .and(p2.outputs.o.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const dRef = step.if(x.and(a.or(b)).and(bStep.outputs.b.equals("1")))(d);
      const c = step({
        id: "rnf_mix_cyc_c",
        name: "rnf_mix_cyc_C",
        if: dRef.outputs.d.equals("1"),
        run: "c",
      });
      const n = step({ id: "rnf_mix_cyc_n", name: "rnf_mix_cyc_N", run: "n" });
      const nRef = n.dependsOn(step.if(x.and(cancelled).and(a.or(b)))(c));
      const m = step({ id: "rnf_mix_cyc_m", name: "rnf_mix_cyc_M", run: "m" });
      const items: StepLike[] = [
        step.dependsOn(
          step.if(x.and(a))(m),
          step.if(y)(e1),
        )(gp),
        step.if(x.and(cancelled).and(a.or(b)))(e1),
        step.if(x.and(a).and(cancelled)).dependsOn(
          m.dependsOn(step.if(a)(nRef)),
        )(p1),
        step.if(x.and(b)).dependsOn(
          m.dependsOn(step.if(b.and(cancelled))(nRef)),
        )(p2),
      ];
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }
});

Deno.test("hasLiveStatusBranch detects cross-conjunct contradictions after skipping cyclic branches", () => {
  setup();
  const a0 = expr("matrix.a0").equals("1");
  const b0 = expr("matrix.b0").equals("1");
  const c0 = expr("matrix.c0").equals("1");
  const p0 = expr("matrix.p0").equals("1");
  const x = expr("matrix.x").equals("1");
  const z = expr("matrix.z").equals("1");
  const failure = conditions.status.failure();
  const always = conditions.status.always();

  // 7 leading 3-way partial clauses `(a0 || ci || di)` that remain 2-way under
  // `!a0` so unit-clause prioritization must run ahead of them
  let leadPartial: Condition = a0.or(expr("matrix.c1").equals("1")).or(
    expr("matrix.d1").equals("1"),
  );
  for (let i = 2; i <= 7; i++) {
    leadPartial = leadPartial.and(
      a0.or(expr(`matrix.c${i}`).equals("1")).or(
        expr(`matrix.d${i}`).equals("1"),
      ),
    );
  }

  const runCase = (
    prefix: string,
    mode: "uncond_trigger" | "in_scc",
    makeWide: (cycOut: ExpressionValue) => Condition,
    cGuard: Condition,
    expectCycle: boolean,
  ) => {
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      run: "u",
      outputs: ["u"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      run: "c",
      outputs: ["c"],
    });
    const m = step({
      id: `${prefix}_m`,
      name: `${prefix}_M`,
      run: "m",
      outputs: ["m"],
    });
    const bStep = mode === "uncond_trigger"
      ? step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: u.outputs.u.equals("1").and(c.outputs.c.equals("1")),
        run: "b",
        outputs: ["b"],
      })
      : step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: u.outputs.u.equals("1")
          .and(c.outputs.c.equals("1"))
          .and(m.outputs.m.equals("1")),
        run: "b",
        outputs: ["b"],
      });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const cyc = step({
      id: `${prefix}_cyc`,
      name: `${prefix}_CYC`,
      if: bStep.outputs.b.equals("1"),
      run: "cyc",
      outputs: ["o"],
    });
    const uRef = step.if(makeWide(cyc.outputs.o))(u.dependsOn(e));
    const p = step({ id: `${prefix}_p`, name: `${prefix}_P`, run: "p" });
    const r = step({ id: `${prefix}_r`, name: `${prefix}_R`, run: "r" });
    const items: StepLike[] = mode === "uncond_trigger"
      ? [
        u,
        step.dependsOn(
          step.if(uRef.outputs.u.equals("1"))(p),
          step.if(cGuard)(step.if(dRef.outputs.d.equals("1"))(c)),
        )(r),
      ]
      : [
        u,
        step.dependsOn(
          step.if(m.dependsOn(uRef).outputs.m.equals("1"))(p),
          step.if(cGuard)(step.if(dRef.outputs.d.equals("1"))(c)),
        )(r),
      ];
    for (const list of [items, [...items].reverse()]) {
      if (expectCycle) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      } else {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_E\n`) &&
            out.indexOf(`- name: ${prefix}_E\n`) <
              out.indexOf(`- name: ${prefix}_U\n`),
          true,
        );
      }
    }
  };

  for (const mode of ["uncond_trigger", "in_scc"] as const) {
    // 1. direct outer-conjunct contradiction after skipping `cyc`
    runCase(
      `hlb_${mode}_direct_cyc`,
      mode,
      (cycOut) =>
        a0.and(cycOut.equals("1").or(a0.not().and(failure))).and(failure),
      a0.and(failure),
      true,
    );
    runCase(
      `hlb_${mode}_direct_ok`,
      mode,
      (cycOut) => a0.and(cycOut.equals("1").or(z.and(failure))).and(failure),
      a0.and(z).and(failure),
      false,
    );

    // 2. non-status contradiction with a separate status-bearing factor
    runCase(
      `hlb_${mode}_sep_cyc`,
      mode,
      (cycOut) => a0.and(cycOut.equals("1").or(a0.not())).and(x.or(failure)),
      a0.and(failure),
      true,
    );
    runCase(
      `hlb_${mode}_sep_ok`,
      mode,
      (cycOut) => a0.and(cycOut.equals("1").or(z)).and(x.or(failure)),
      a0.and(z).and(failure),
      false,
    );

    // 3. multi-OR-factor contradiction after collapsing sibling factors
    runCase(
      `hlb_${mode}_multi_cyc`,
      mode,
      (cycOut) =>
        a0.or(b0)
          .and(cycOut.equals("1").or(a0.not()))
          .and(cycOut.equals("1").or(b0.not()))
          .and(failure),
      a0.or(b0).and(failure),
      true,
    );
    runCase(
      `hlb_${mode}_multi_ok`,
      mode,
      (cycOut) =>
        a0.or(b0)
          .and(cycOut.equals("1").or(z))
          .and(cycOut.equals("1").or(b0.not()))
          .and(failure),
      a0.and(z).and(b0.not()).and(failure),
      false,
    );

    // 4. collapsed OR-to-AND exposing an inner composite OR against a later
    //    collapsed literal or sibling OR while a non-status disjunct survives
    runCase(
      `hlb_${mode}_collapse_lit_cyc`,
      mode,
      (cycOut) =>
        cycOut.equals("1").or(b0.and(x.or(a0.not().and(failure))))
          .and(cycOut.equals("1").or(a0)),
      x.not().and(a0).and(b0).and(always),
      true,
    );
    runCase(
      `hlb_${mode}_collapse_lit_ok`,
      mode,
      (cycOut) =>
        cycOut.equals("1").or(b0.and(x.or(z.and(failure))))
          .and(cycOut.equals("1").or(a0)),
      x.not().and(a0).and(b0).and(z).and(always),
      false,
    );
    runCase(
      `hlb_${mode}_collapse_or_cyc`,
      mode,
      (cycOut) =>
        cycOut.equals("1").or(b0.and(x.or(a0.not().and(c0.not()).and(failure))))
          .and(a0.or(c0)),
      x.not().and(a0).and(b0).and(always),
      true,
    );
    runCase(
      `hlb_${mode}_collapse_or_ok`,
      mode,
      (cycOut) =>
        cycOut.equals("1").or(b0.and(x.or(z.and(failure))))
          .and(a0.or(c0)),
      x.not().and(a0).and(b0).and(z).and(always),
      false,
    );

    // 5. nested cross-OR combining an outer sibling OR with an inner sibling OR
    runCase(
      `hlb_${mode}_nested_cross_cyc`,
      mode,
      (cycOut) =>
        a0.or(p0).and(
          c0.or(
            b0.or(p0.not()).and(
              cycOut.equals("1").or(x).or(a0.not().and(b0.not()).and(failure)),
            ),
          ),
        ),
      a0.and(b0).and(c0.not()).and(x.not()).and(always),
      true,
    );
    runCase(
      `hlb_${mode}_nested_cross_ok`,
      mode,
      (cycOut) =>
        a0.or(p0).and(
          c0.or(
            b0.or(p0.not()).and(
              cycOut.equals("1").or(x).or(z.and(failure)),
            ),
          ),
        ),
      a0.and(b0).and(c0.not()).and(x.not()).and(z).and(always),
      false,
    );

    // 6. leading 3-way partial clauses ahead of a non-collapsing cross-OR
    //    unit-propagation chain
    runCase(
      `hlb_${mode}_lead_unit_cyc`,
      mode,
      (cycOut) =>
        leadPartial.and(a0.or(p0)).and(b0.or(p0.not())).and(
          cycOut.equals("1").or(x).or(a0.not().and(b0.not()).and(failure)),
        ),
      leadPartial.and(a0).and(b0).and(x.not()).and(always),
      true,
    );
    runCase(
      `hlb_${mode}_lead_unit_ok`,
      mode,
      (cycOut) =>
        leadPartial.and(a0.or(p0)).and(b0.or(p0.not())).and(
          cycOut.equals("1").or(x).or(z.and(failure)),
        ),
      leadPartial.and(a0).and(b0).and(x.not()).and(z).and(always),
      false,
    );
  }
});

Deno.test("coversCondition preserves hasDirectStatus for explicit always() and tautology-status conjuncts", () => {
  setup();
  const w = expr("matrix.w").equals("1");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const k = expr("matrix.k").equals("1");
  const always = conditions.status.always();
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  const stepBlock = (yaml: string, name: string): string => {
    const marker = `- name: ${name}\n`;
    const start = yaml.indexOf(marker);
    assertEquals(start >= 0, true);
    const next = yaml.indexOf("\n      - name: ", start + marker.length);
    return next >= 0 ? yaml.slice(start, next) : yaml.slice(start);
  };

  // 1. direct explicit `x && always()` alongside subsuming non-status `x`
  //    (with and without `curCfg`, plus tautology-OR `x && (z || always())`)
  for (
    const [
      prefix,
      cIf,
      aNonStatusCond,
      aAlwaysCond,
      eAlwaysCond,
      expectDContains,
    ] of [
      [
        "cads_direct",
        undefined,
        x,
        x.and(always),
        x.and(always),
        "matrix.x == '1' && always()",
      ],
      [
        "cads_cfg",
        p,
        x,
        x.and(always),
        x.and(p).and(always),
        "matrix.x == '1' && matrix.p == '1' && always()",
      ],
      [
        "cads_taut_or",
        undefined,
        x,
        x.and(z.or(always)),
        x.and(always),
        "always()",
      ],
    ] as const
  ) {
    const a = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: a.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const dRef = step.if(b.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: cIf
        ? cIf.and(dRef.outputs.d.equals("1"))
        : dRef.outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const items: StepLike[] = [
      step.if(eAlwaysCond)(b),
      step.if(aNonStatusCond).dependsOn(c)(a),
      step.if(aAlwaysCond).dependsOn(c)(a),
      step.if(y).dependsOn(e)(a),
      step.if(cIf ? x.and(cIf) : x)(e),
      step.if(eAlwaysCond)(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertStringIncludes(stepBlock(out, `${prefix}_D`), expectDContains);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_A\n`) &&
          out.indexOf(`- name: ${prefix}_A\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  // 2. raw distribution and expansion of factored explicit `always()` branches
  //    through an intermediate `m` (`curCfg = undefined`):
  //    (a) `cads_expand`: `(x || z) && always()` subsumed by `x || z` requires
  //        raw `expandOrBranches` to expose `x && always()` with `hasDirectStatus`
  //    (b) `cads_dist`: over-cap `big` (64 > 32 branches) with `big && (w ||
  //        (z && always()))` subsumed by `big && z` requires raw
  //        `distributeStatusDisjuncts` to expose `big && z && always()`
  {
    let big: Condition = expr("matrix.a0").equals("1").or(
      expr("matrix.b0").equals("1"),
    );
    for (let i = 1; i < 6; i++) {
      big = big.and(
        expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
      );
    }
    for (
      const [prefix, aNonStatus, aStatus, needCond] of [
        ["cads_expand", x.or(z), x.or(z).and(always), x.and(always)],
        [
          "cads_dist",
          big.and(z),
          big.and(w.or(z.and(always))),
          big.and(z).and(always),
        ],
      ] as const
    ) {
      const a = step({
        id: `${prefix}_a`,
        name: `${prefix}_A`,
        run: "a",
        outputs: ["a"],
      });
      const b = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: a.outputs.a.equals("1"),
        run: "b",
        outputs: ["b"],
      });
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
        run: "c",
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const pCov = step({
        id: `${prefix}_pc`,
        name: `${prefix}_PC`,
        run: "pc",
      });
      const m = step.dependsOn(step.if(needCond)(c))(
        step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" }),
      );
      const items: StepLike[] = [
        step.if(needCond)(b),
        step.if(aNonStatus).dependsOn(m)(pCov),
        step.if(aStatus).dependsOn(m)(a),
        step.if(y).dependsOn(e)(a),
        step.if(needCond)(e),
      ];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertStringIncludes(stepBlock(out, `${prefix}_D`), "always()");
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_A\n`) &&
            out.indexOf(`- name: ${prefix}_A\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      }
    }
  }

  // 3. cyclic probe: `coversWithConfig` must still reject `always()` synthesized
  //    from subsumed complementary status branches (`x && failure()` +
  //    `x && !failure()`) combined with `curCfg = p`
  {
    const a1 = step({
      id: "cads_comp_cfg_a1",
      name: "cads_comp_cfg_A1",
      run: "a1",
      outputs: ["a1"],
    });
    const a2 = step({
      id: "cads_comp_cfg_a2",
      name: "cads_comp_cfg_A2",
      run: "a2",
      outputs: ["a2"],
    });
    const pCov = step({
      id: "cads_comp_cfg_pc",
      name: "cads_comp_cfg_PC",
      run: "pc",
      outputs: ["p"],
    });
    const b = step({
      id: "cads_comp_cfg_b",
      name: "cads_comp_cfg_B",
      if: a1.outputs.a1.equals("1")
        .and(a2.outputs.a2.equals("1"))
        .and(pCov.outputs.p.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const d = step({
      id: "cads_comp_cfg_d",
      name: "cads_comp_cfg_D",
      run: "d",
      outputs: ["d"],
    });
    const c = step({
      id: "cads_comp_cfg_c",
      name: "cads_comp_cfg_C",
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: "cads_comp_cfg_e",
      name: "cads_comp_cfg_E",
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const needCond = q.and(x).and(p).and(cancelled);
    const m = step.dependsOn(step.if(needCond)(c))(
      step({
        id: "cads_comp_cfg_m",
        name: "cads_comp_cfg_M",
        if: p,
        run: "m",
      }),
    );
    const items: StepLike[] = [
      step.if(needCond).dependsOn(m)(b),
      step.if(x.or(needCond)).dependsOn(m)(pCov),
      step.if(x.and(failure)).dependsOn(m)(a1),
      step.if(x.and(failure.not())).dependsOn(m)(a2),
      step.if(k).dependsOn(e)(a1),
      step.if(needCond)(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("coversCondition applies common-factor reduction across over-cap branches", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const c = expr("matrix.c").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 6 disjunctive factors (64 > 32) overflow `expandOrBranches`
  let big: Condition = expr("matrix.a0").equals("1").or(
    expr("matrix.b0").equals("1"),
  );
  for (let i = 1; i < 6; i++) {
    big = big.and(
      expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
    );
  }

  const runCase = (
    prefix: string,
    branch1: Condition,
    branch2: Condition,
    needCond: Condition,
    expectCycle: boolean,
  ) => {
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(branch1)(m.dependsOn(s)),
      step.if(branch2)(m.dependsOn(s)),
      step.if(k.and(needCond))(e1),
      step.if(y)(e2),
    );
    const items: StepLike[] = [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(needCond))(e2),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (expectCycle) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      } else {
        const out = stepsYaml(list);
        assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_E1\n`) &&
            out.indexOf(`- name: ${prefix}_E1\n`) <
              out.indexOf(`- name: ${prefix}_GP\n`),
          true,
        );
      }
    }
  };

  // 1. 2-branch non-status common-factor complement reduction over `big`
  runCase(
    "ccfr_nonstatus_ok",
    big.and(a.or(b)),
    big.and(a.not()),
    big,
    false,
  );
  runCase(
    "ccfr_nonstatus_cyc",
    big.and(a.or(b)),
    big.and(c),
    big.and(a.or(b)),
    true,
  );

  // 2. 2-branch status-bearing common-factor reduction over `big`
  runCase(
    "ccfr_status_ok",
    big.and(a.or(b)).and(failure),
    big.and(a.not()).and(failure),
    big.and(failure),
    false,
  );

  // 3. 2-branch partial-reduction factoring: `big && ((p && a) || q)` ||
  //    `big && p && !a` reduces to `big && (p || q)`
  runCase(
    "ccfr_partial_ok",
    big.and(p.and(a).or(q)),
    big.and(p.and(a.not())),
    big.and(p.or(q)),
    false,
  );
  runCase(
    "ccfr_partial_cyc",
    big.and(p.and(a).or(q)),
    big.and(p.and(c)),
    big.and(p.and(a).or(q)),
    true,
  );

  // 4. cyclic soundness probes: common-factor reduction of subsumed
  //    complementary status branches must not synthesize `always()` either at
  //    top level (`big && (a || failure())` + `big && !failure()`) or inside a
  //    disjunctive AND-child (`big && (p || (q && failure()))` +
  //    `big && q && !failure()`)
  {
    const always = conditions.status.always();
    for (
      const [prefix, a1Cond, a2Cond, needCond] of [
        [
          "ccfr_comp",
          big.and(a.or(failure)),
          big.and(failure.not()),
          q.and(big).and(cancelled),
        ],
        [
          "ccfr_comp_disj",
          big.and(p.or(q.and(failure))),
          big.and(q.and(failure.not())),
          x.and(big).and(p.or(always.and(q))),
        ],
      ] as const
    ) {
      const a1 = step({
        id: `${prefix}_a1`,
        name: `${prefix}_A1`,
        run: "a1",
        outputs: ["a1"],
      });
      const a2 = step({
        id: `${prefix}_a2`,
        name: `${prefix}_A2`,
        run: "a2",
        outputs: ["a2"],
      });
      const pCov = step({
        id: `${prefix}_pc`,
        name: `${prefix}_PC`,
        run: "pc",
        outputs: ["p"],
      });
      const bStep = step({
        id: `${prefix}_b`,
        name: `${prefix}_B`,
        if: a1.outputs.a1.equals("1")
          .and(a2.outputs.a2.equals("1"))
          .and(pCov.outputs.p.equals("1")),
        run: "b",
        outputs: ["b"],
      });
      const d = step({
        id: `${prefix}_d`,
        name: `${prefix}_D`,
        run: "d",
        outputs: ["d"],
      });
      const s = step({
        id: `${prefix}_s`,
        name: `${prefix}_S`,
        if: step.if(bStep.outputs.b.equals("1"))(d).outputs.d.equals("1"),
        run: "s",
      });
      const e = step({
        id: `${prefix}_e`,
        name: `${prefix}_E`,
        if: d.outputs.d.equals("1"),
        run: "e",
      });
      const m = step.dependsOn(step.if(needCond)(s))(
        step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" }),
      );
      const items: StepLike[] = [
        step.if(needCond).dependsOn(m)(bStep),
        step.if(big.or(needCond)).dependsOn(m)(pCov),
        step.if(a1Cond).dependsOn(m)(a1),
        step.if(a2Cond).dependsOn(m)(a2),
        step.if(y).dependsOn(e)(a1),
        step.if(needCond)(e),
      ];
      for (const list of [items, [...items].reverse()]) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }
});

Deno.test("resolveBranchSenderNeed narrows factored ORs inside senderNeed", () => {
  setup();
  const aCond = expr("matrix.a").equals("1");
  const bCond = expr("matrix.b").equals("1");
  const b1Cond = expr("matrix.b1").equals("1");
  const b2Cond = expr("matrix.b2").equals("1");
  const cCond = expr("matrix.c").equals("1");
  const c1Cond = expr("matrix.c1").equals("1");
  const c2Cond = expr("matrix.c2").equals("1");
  const dCond = expr("matrix.d").equals("1");
  const y = expr("matrix.y").equals("1");
  const failure = conditions.status.failure();

  // 6 disjunctive factors (64 > 32) overflow `expandOrBranches`
  let big: Condition = expr("matrix.a0").equals("1").or(
    expr("matrix.b0").equals("1"),
  );
  for (let i = 1; i < 6; i++) {
    big = big.and(
      expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
    );
  }

  const runCase = (
    prefix: string,
    opts: {
      bToC: Condition;
      r1ToC: Condition;
      extraC?: Condition;
      edgeGuard: Condition;
      eCond: Condition;
      unconditionalR1?: boolean;
      expectCycle: boolean;
    },
  ) => {
    const r1 = step({
      id: `${prefix}_r1`,
      name: `${prefix}_R1`,
      run: "r1",
      outputs: ["r"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: r1.outputs.r.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(opts.edgeGuard.and(b.outputs.b.equals("1")))(d)
        .outputs.d.equals("1"),
      run: "c",
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const items: StepLike[] = [
      step.if(opts.bToC).dependsOn(c)(b),
      ...(opts.unconditionalR1
        ? [step.dependsOn(step.if(opts.r1ToC)(c), step.if(y)(e))(r1)]
        : [
          step.if(opts.r1ToC).dependsOn(step.if(opts.r1ToC)(c))(r1),
          step.if(y).dependsOn(e)(r1),
        ]),
      ...(opts.extraC ? [step.if(opts.extraC)(c)] : []),
      step.if(opts.eCond)(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (opts.expectCycle) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      } else {
        const out = stepsYaml(list);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_R1\n`) &&
            out.indexOf(`- name: ${prefix}_R1\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      }
    }
  };

  // 1. simple factored OR `A && (C || B)` narrowed to `A && B`
  runCase("rbsn_factored_ok", {
    bToC: aCond.and(cCond),
    r1ToC: aCond.and(bCond),
    edgeGuard: bCond,
    eCond: aCond.and(bCond),
    expectCycle: false,
  });
  runCase("rbsn_factored_cyc", {
    bToC: aCond.and(bCond),
    r1ToC: aCond.and(cCond),
    edgeGuard: bCond,
    eCond: aCond.and(bCond),
    expectCycle: true,
  });

  // 2. over-cap factored OR `big && (C || B)` (>32 branches) narrowed to `big && B`
  runCase("rbsn_big_ok", {
    bToC: big.and(cCond),
    r1ToC: big.and(bCond),
    edgeGuard: bCond,
    eCond: big.and(bCond),
    unconditionalR1: true,
    expectCycle: false,
  });
  runCase("rbsn_big_cyc", {
    bToC: big.and(bCond),
    r1ToC: big.and(cCond),
    edgeGuard: bCond,
    eCond: big.and(bCond),
    unconditionalR1: true,
    expectCycle: true,
  });

  // 3. multi-disjunct top-level OR with absorbed sibling
  //    `(A && C) || (A && B) || D`
  runCase("rbsn_top_or_ok", {
    bToC: aCond.and(cCond),
    r1ToC: aCond.and(bCond),
    extraC: dCond,
    edgeGuard: bCond,
    eCond: aCond.and(bCond).or(dCond.and(bCond)),
    expectCycle: false,
  });
  runCase("rbsn_top_or_cyc", {
    bToC: aCond.and(bCond),
    r1ToC: aCond.and(cCond),
    extraC: dCond,
    edgeGuard: bCond,
    eCond: aCond.and(bCond).or(dCond.and(bCond)),
    expectCycle: true,
  });

  // 4. genuinely nested factored OR inside top-level OR `(A && (C || B)) || D`
  //    via intermediate step `m` whose effective condition is `A && (C || B)`
  for (
    const [prefix, bToM, r1ToM, expectCycle] of [
      ["rbsn_nested_ok", aCond.and(cCond), aCond.and(bCond), false],
      ["rbsn_nested_cyc", aCond.and(bCond), aCond.and(cCond), true],
    ] as const
  ) {
    const r1 = step({
      id: `${prefix}_r1`,
      name: `${prefix}_R1`,
      run: "r1",
      outputs: ["r"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: r1.outputs.r.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(bCond.and(b.outputs.b.equals("1")))(d)
        .outputs.d.equals("1"),
      run: "c",
    });
    const m = step.dependsOn(c)(
      step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" }),
    );
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const items: StepLike[] = [
      step.if(bToM).dependsOn(m)(b),
      step.if(r1ToM).dependsOn(step.if(r1ToM)(m))(r1),
      step.if(dCond)(c),
      step.if(y).dependsOn(e)(r1),
      step.if(aCond.and(bCond).or(dCond.and(bCond)))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (expectCycle) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      } else {
        const out = stepsYaml(list);
        assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_R1\n`) &&
            out.indexOf(`- name: ${prefix}_R1\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      }
    }
  }

  // 5. unabsorbed multi-literal OR `A && ((C1 && B2) || (B1 && C2) ||
  //    (B1 && B2))` and multi-factor `A && (C1 || B1) && (C2 || B2)`
  runCase("rbsn_unabsorbed_or_ok", {
    bToC: aCond.and(c1Cond).and(b2Cond).or(aCond.and(b1Cond).and(c2Cond)),
    r1ToC: aCond.and(b1Cond).and(b2Cond),
    edgeGuard: b1Cond.and(b2Cond),
    eCond: aCond.and(b1Cond).and(b2Cond),
    expectCycle: false,
  });
  runCase("rbsn_unabsorbed_or_cyc", {
    bToC: aCond.and(b1Cond).and(b2Cond),
    r1ToC: aCond.and(c1Cond).and(b2Cond),
    edgeGuard: b1Cond.and(b2Cond),
    eCond: aCond.and(b1Cond).and(b2Cond),
    expectCycle: true,
  });
  runCase("rbsn_multi_factor_ok", {
    bToC: aCond.and(c1Cond).and(c2Cond)
      .or(aCond.and(c1Cond).and(b2Cond))
      .or(aCond.and(b1Cond).and(c2Cond)),
    r1ToC: aCond.and(b1Cond).and(b2Cond),
    edgeGuard: b1Cond.and(b2Cond),
    eCond: aCond.and(b1Cond).and(b2Cond),
    expectCycle: false,
  });
  runCase("rbsn_multi_factor_cyc", {
    bToC: aCond.and(b1Cond).and(b2Cond),
    r1ToC: aCond.and(c1Cond).and(c2Cond)
      .or(aCond.and(c1Cond).and(b2Cond))
      .or(aCond.and(b1Cond).and(c2Cond)),
    edgeGuard: b1Cond.and(b2Cond),
    eCond: aCond.and(b1Cond).and(b2Cond),
    expectCycle: true,
  });

  // 6. status-bearing `edgeGuard = B && failure()` with both non-status
  //    factored `A && (C || B)` and status-bearing `A && (C || (B && failure()))`
  runCase("rbsn_edge_status_ok", {
    bToC: aCond.and(cCond),
    r1ToC: aCond.and(bCond),
    edgeGuard: bCond.and(failure),
    eCond: aCond.and(bCond).and(failure),
    expectCycle: false,
  });
  runCase("rbsn_edge_status_cyc", {
    bToC: aCond.and(bCond),
    r1ToC: aCond.and(cCond),
    edgeGuard: bCond.and(failure),
    eCond: aCond.and(bCond).and(failure),
    expectCycle: true,
  });
  runCase("rbsn_status_ok", {
    bToC: aCond.and(cCond),
    r1ToC: aCond.and(bCond).and(failure),
    edgeGuard: bCond.and(failure),
    eCond: aCond.and(bCond).and(failure),
    expectCycle: false,
  });
  runCase("rbsn_status_cyc", {
    bToC: aCond.and(bCond).and(failure),
    r1ToC: aCond.and(cCond),
    edgeGuard: bCond.and(failure),
    eCond: aCond.and(bCond).and(failure),
    expectCycle: true,
  });
});

Deno.test("causalStopNodes strips blocked target disjuncts from unsplit OR contexts and edge conditions", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const x1 = expr("matrix.x1").equals("1");
  const x2 = expr("matrix.x2").equals("1");
  const y1 = expr("matrix.y1").equals("1");
  const y2 = expr("matrix.y2").equals("1");
  const k = expr("matrix.k").equals("1");

  const stepBlock = (yaml: string, name: string): string => {
    const marker = `- name: ${name}\n`;
    const start = yaml.indexOf(marker);
    assertEquals(start >= 0, true);
    const next = yaml.indexOf("\n      - name: ", start + marker.length);
    return next >= 0 ? yaml.slice(start, next) : yaml.slice(start);
  };

  const runDualBlocked = (
    prefix: string,
    opts: {
      makeGp1If?: (b2Out: ExpressionValue) => Condition;
      makeGp2If?: (b2Out: ExpressionValue) => Condition;
      makeGp1ConfigIf?: (b2Out: ExpressionValue) => Condition;
      makeGp2ConfigIf?: (b2Out: ExpressionValue) => Condition;
      makeGp1Edge?: (b2Out: ExpressionValue) => Condition;
      makeGp2Edge?: (b2Out: ExpressionValue) => Condition;
      s1Need: Condition;
      s2Need: Condition;
      expectCycle: boolean;
    },
  ) => {
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const e4 = step({
      id: `${prefix}_e4`,
      name: `${prefix}_E4`,
      if: d.outputs.d.equals("1"),
      run: "e4",
    });
    const b2 = step({
      id: `${prefix}_b2`,
      name: `${prefix}_B2`,
      run: "b2",
      outputs: ["b2"],
    });
    const gp1 = step({
      id: `${prefix}_gp1`,
      name: `${prefix}_GP1`,
      ...(opts.makeGp1ConfigIf
        ? { if: opts.makeGp1ConfigIf(b2.outputs.b2) }
        : {}),
      run: "gp1",
      outputs: ["gp1"],
    });
    const gp2 = step({
      id: `${prefix}_gp2`,
      name: `${prefix}_GP2`,
      ...(opts.makeGp2ConfigIf
        ? { if: opts.makeGp2ConfigIf(b2.outputs.b2) }
        : {}),
      run: "gp2",
      outputs: ["gp2"],
    });
    const b1 = step({
      id: `${prefix}_b1`,
      name: `${prefix}_B1`,
      if: gp1.outputs.gp1.equals("1").and(gp2.outputs.gp2.equals("1")),
      run: "b1",
      outputs: ["b1"],
    });
    const dRef1 = step.if(b1.outputs.b1.equals("1"))(d);
    const dRef2 = step.if(b2.outputs.b2.equals("1"))(d);
    const s1 = step({
      id: `${prefix}_s1`,
      name: `${prefix}_S1`,
      if: dRef1.outputs.d.equals("1"),
      run: "s1",
    });
    const s2 = step({
      id: `${prefix}_s2`,
      name: `${prefix}_S2`,
      if: dRef2.outputs.d.equals("1"),
      run: "s2",
    });
    const gp1Deps = step.dependsOn(
      step.if(
        opts.makeGp1Edge ? opts.makeGp1Edge(b2.outputs.b2) : opts.s1Need,
      )(s1),
      step.if(k.and(opts.s1Need))(e1),
    );
    const gp2Deps = step.dependsOn(
      step.if(
        opts.makeGp2Edge ? opts.makeGp2Edge(b2.outputs.b2) : opts.s2Need,
      )(s2),
      step.if(k.and(opts.s2Need))(e3),
    );
    const items: StepLike[] = [
      opts.makeGp1If
        ? step.if(opts.makeGp1If(b2.outputs.b2))(gp1Deps(gp1))
        : gp1Deps(gp1),
      opts.makeGp2If
        ? step.if(opts.makeGp2If(b2.outputs.b2))(gp2Deps(gp2))
        : gp2Deps(gp2),
      step.if(y1).dependsOn(step.if(y1)(s1))(b2),
      step.if(y2).dependsOn(step.if(y2)(s2))(b1),
      step.if(k.not().and(opts.s1Need).or(y1))(e2),
      step.if(k.not().and(opts.s2Need).or(y2))(e4),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (opts.expectCycle) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      } else {
        const out = stepsYaml(list);
        const dBlock = stepBlock(out, `${prefix}_D`);
        assertEquals(dBlock.includes(`steps.${prefix}_b1`), false);
        assertEquals(dBlock.includes(`steps.${prefix}_b2`), false);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_S1\n`) &&
            out.indexOf(`- name: ${prefix}_S1\n`) <
              out.indexOf(`- name: ${prefix}_GP1\n`) &&
            out.indexOf(`- name: ${prefix}_GP1\n`) <
              out.indexOf(`- name: ${prefix}_B1\n`) &&
            out.indexOf(`- name: ${prefix}_S1\n`) <
              out.indexOf(`- name: ${prefix}_B2\n`) &&
            out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_S2\n`) &&
            out.indexOf(`- name: ${prefix}_S2\n`) <
              out.indexOf(`- name: ${prefix}_B1\n`),
          true,
        );
      }
    }
  };

  // 1. unsplit OR Phase-1 context `x || b2.b2 == '1'` preserves independent `x`
  runDualBlocked("btf_or_ok", {
    makeGp1If: (b2Out) => x1.or(b2Out.equals("1")),
    makeGp2If: (b2Out) => x2.or(b2Out.equals("1")),
    s1Need: x1,
    s2Need: x2,
    expectCycle: false,
  });

  // 2. factored OR Phase-1 context `a && (x || b2.b2 == '1')` preserves `a && x`
  runDualBlocked("btf_factored_ok", {
    makeGp1If: (b2Out) => a.and(x1.or(b2Out.equals("1"))),
    makeGp2If: (b2Out) => a.and(x2.or(b2Out.equals("1"))),
    s1Need: a.and(x1),
    s2Need: a.and(x2),
    expectCycle: false,
  });

  // 3. unsplit OR dependsOn edge condition `x || b2.b2 == '1'` preserves `x`
  runDualBlocked("btf_edge_or_ok", {
    makeGp1If: () => x1,
    makeGp2If: () => x2,
    makeGp1ConfigIf: () => x1,
    makeGp2ConfigIf: () => x2,
    makeGp1Edge: (b2Out) => x1.or(b2Out.equals("1")),
    makeGp2Edge: (b2Out) => x2.or(b2Out.equals("1")),
    s1Need: x1,
    s2Need: x2,
    expectCycle: false,
  });

  // 3b. unsplit OR `config.if: x || b2.b2 == '1'` (unconditional and
  //     conditional listings) preserves independent `x`
  runDualBlocked("btf_cfg_uncond_ok", {
    makeGp1ConfigIf: (b2Out) => x1.or(b2Out.equals("1")),
    makeGp2ConfigIf: (b2Out) => x2.or(b2Out.equals("1")),
    s1Need: x1,
    s2Need: x2,
    expectCycle: false,
  });
  runDualBlocked("btf_cfg_cond_ok", {
    makeGp1If: () => a,
    makeGp2If: () => a,
    makeGp1ConfigIf: (b2Out) => x1.or(b2Out.equals("1")),
    makeGp2ConfigIf: (b2Out) => x2.or(b2Out.equals("1")),
    s1Need: a.and(x1),
    s2Need: a.and(x2),
    expectCycle: false,
  });

  // 4. Phase-2 condition-source edges (`cleanCondEdgeForwarded`) with unsplit
  //    OR contexts (`predSim.contexts`), `config.if` (`eff`), and `StepRef.if`
  //    edge conditions
  const z = expr("matrix.z").equals("1");
  const runDualBlockedCondEdge = (
    prefix: string,
    opts: {
      mode: "ctx" | "ref" | "cfg";
      useAnd: boolean;
      expectCycle: boolean;
    },
  ) => {
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const e4 = step({
      id: `${prefix}_e4`,
      name: `${prefix}_E4`,
      if: d.outputs.d.equals("1"),
      run: "e4",
    });
    const b2 = step({
      id: `${prefix}_b2`,
      name: `${prefix}_B2`,
      run: "b2",
      outputs: ["b2"],
    });
    const dRef2 = step.if(b2.outputs.b2.equals("1"))(d);
    const s2 = step({
      id: `${prefix}_s2`,
      name: `${prefix}_S2`,
      if: dRef2.outputs.d.equals("1"),
      run: "s2",
      outputs: ["s2"],
    });
    const mix = (x: Condition) =>
      opts.useAnd
        ? x.and(b2.outputs.b2.equals("1"))
        : x.or(b2.outputs.b2.equals("1"));
    const gp2 = step({
      id: `${prefix}_gp2`,
      name: `${prefix}_GP2`,
      if: opts.mode === "ref"
        ? x2.and(step.if(mix(x2))(s2).outputs.s2.equals("1"))
        : opts.mode === "cfg"
        ? opts.useAnd
          ? step.if(x2)(s2).outputs.s2.equals("1")
            .and(b2.outputs.b2.equals("1"))
            .or(z)
          : x2.and(step.if(x2)(s2).outputs.s2.equals("1"))
            .or(b2.outputs.b2.equals("1"))
        : step.if(x2)(s2).outputs.s2.equals("1"),
      run: "gp2",
      outputs: ["gp2"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["p1"],
    });
    const b1 = step({
      id: `${prefix}_b1`,
      name: `${prefix}_B1`,
      if: p1.outputs.p1.equals("1").and(gp2.outputs.gp2.equals("1")),
      run: "b1",
      outputs: ["b1"],
    });
    const dRef1 = step.if(b1.outputs.b1.equals("1"))(d);
    const s1 = step({
      id: `${prefix}_s1`,
      name: `${prefix}_S1`,
      if: dRef1.outputs.d.equals("1"),
      run: "s1",
      outputs: ["s1"],
    });
    const gp1 = step({
      id: `${prefix}_gp1`,
      name: `${prefix}_GP1`,
      if: opts.mode === "ref"
        ? x1.and(step.if(mix(x1))(s1).outputs.s1.equals("1"))
        : opts.mode === "cfg"
        ? opts.useAnd
          ? step.if(x1)(s1).outputs.s1.equals("1")
            .and(b2.outputs.b2.equals("1"))
            .or(z)
          : x1.and(step.if(x1)(s1).outputs.s1.equals("1"))
            .or(b2.outputs.b2.equals("1"))
        : step.if(x1)(s1).outputs.s1.equals("1"),
      run: "gp1",
      outputs: ["gp1"],
    });
    const items: StepLike[] = [
      step.if(opts.mode === "ctx" ? mix(x1) : x1).dependsOn(
        step.if(opts.mode === "ctx" ? mix(x1) : x1)(gp1),
        step.if(k.and(x1))(e1),
      )(p1),
      step.if(opts.mode === "ctx" ? mix(x2) : x2).dependsOn(
        step.if(k.and(x2))(e3),
      )(gp2),
      step.if(y1).dependsOn(step.if(y1)(s1))(b2),
      step.if(y2).dependsOn(step.if(y2)(s2))(b1),
      step.if(k.not().and(x1).or(y1))(e2),
      step.if(k.not().and(x2).or(y2))(e4),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (opts.expectCycle) {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      } else {
        const out = stepsYaml(list);
        const dBlock = stepBlock(out, `${prefix}_D`);
        assertEquals(dBlock.includes(`steps.${prefix}_b1`), false);
        assertEquals(dBlock.includes(`steps.${prefix}_b2`), false);
      }
    }
  };
  runDualBlockedCondEdge("btf_cond_ctx_ok", {
    mode: "ctx",
    useAnd: false,
    expectCycle: false,
  });
  runDualBlockedCondEdge("btf_cond_ctx_cyc", {
    mode: "ctx",
    useAnd: true,
    expectCycle: true,
  });
  runDualBlockedCondEdge("btf_cond_ref_ok", {
    mode: "ref",
    useAnd: false,
    expectCycle: false,
  });
  runDualBlockedCondEdge("btf_cond_ref_cyc", {
    mode: "ref",
    useAnd: true,
    expectCycle: true,
  });
  runDualBlockedCondEdge("btf_cond_cfg_ok", {
    mode: "cfg",
    useAnd: false,
    expectCycle: false,
  });
  runDualBlockedCondEdge("btf_cond_cfg_cyc", {
    mode: "cfg",
    useAnd: true,
    expectCycle: true,
  });

  // 5. cyclic probes: `&&`-coupled `x && b2.b2 == '1'` (context, config.if,
  //    edge) must not preserve a false cover
  runDualBlocked("btf_and_cyc", {
    makeGp1If: (b2Out) => x1.and(b2Out.equals("1")),
    makeGp2If: (b2Out) => x2.and(b2Out.equals("1")),
    s1Need: x1,
    s2Need: x2,
    expectCycle: true,
  });
  runDualBlocked("btf_cfg_and_cyc", {
    makeGp1ConfigIf: (b2Out) => x1.and(b2Out.equals("1")),
    makeGp2ConfigIf: (b2Out) => x2.and(b2Out.equals("1")),
    s1Need: x1,
    s2Need: x2,
    expectCycle: true,
  });
  runDualBlocked("btf_edge_and_cyc", {
    makeGp1If: () => x1,
    makeGp2If: () => x2,
    makeGp1ConfigIf: () => x1,
    makeGp2ConfigIf: () => x2,
    makeGp1Edge: (b2Out) => x1.and(b2Out.equals("1")),
    makeGp2Edge: (b2Out) => x2.and(b2Out.equals("1")),
    s1Need: x1,
    s2Need: x2,
    expectCycle: true,
  });

  // 6. contradiction-after-stripping status probes across `stripBlockedBranches`,
  //    `propagatableOfContexts`, `cleanCondEdgeForwarded` (`eff` and `targetCond`),
  //    and `forwardedDownDepEdge`: dead `a && !a && failure()` must not supply a
  //    false unabsorbed status cover in `coversCondition`
  const failure = conditions.status.failure();
  const runContradictionProbe = (
    mode: "strip" | "prop_ctx" | "cond_eff" | "cond_ref" | "dep_edge",
  ) => {
    const prefix = `btf_contra_${mode}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const eSucc1 = step({
      id: `${prefix}_es1`,
      name: `${prefix}_ES1`,
      if: d.outputs.d.equals("1"),
      run: "es1",
    });
    const eSucc2 = step({
      id: `${prefix}_es2`,
      name: `${prefix}_ES2`,
      if: d.outputs.d.equals("1"),
      run: "es2",
    });
    const e1a = step({
      id: `${prefix}_e1a`,
      name: `${prefix}_E1A`,
      if: d.outputs.d.equals("1"),
      run: "e1a",
    });
    const e1b = step({
      id: `${prefix}_e1b`,
      name: `${prefix}_E1B`,
      if: d.outputs.d.equals("1"),
      run: "e1b",
    });
    const e2a = step({
      id: `${prefix}_e2a`,
      name: `${prefix}_E2A`,
      if: d.outputs.d.equals("1"),
      run: "e2a",
    });
    const e2b = step({
      id: `${prefix}_e2b`,
      name: `${prefix}_E2B`,
      if: d.outputs.d.equals("1"),
      run: "e2b",
    });
    const r1 = step({ id: `${prefix}_r1`, name: `${prefix}_R1`, run: "r1" });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const b1 = step({
      id: `${prefix}_b1`,
      name: `${prefix}_B1`,
      if: y2,
      run: "b1",
      outputs: ["b1"],
    });
    const b2 = step({
      id: `${prefix}_b2`,
      name: `${prefix}_B2`,
      if: y1,
      run: "b2",
      outputs: ["b2"],
    });
    const dRef1 = step.if(b1.outputs.b1.equals("1"))(d);
    const dRef2 = step.if(b2.outputs.b2.equals("1"))(d);
    const s1 = step({
      id: `${prefix}_s1`,
      name: `${prefix}_S1`,
      if: dRef1.outputs.d.equals("1"),
      run: "s1",
      outputs: ["s1"],
    });
    const s2 = step({
      id: `${prefix}_s2`,
      name: `${prefix}_S2`,
      if: dRef2.outputs.d.equals("1"),
      run: "s2",
      outputs: ["s2"],
    });

    let items: StepLike[];
    if (mode === "prop_ctx" || mode === "cond_eff") {
      const m1 = step({
        id: `${prefix}_m1`,
        name: `${prefix}_M1`,
        run: "m1",
        outputs: ["m1"],
      });
      const m2 = step({
        id: `${prefix}_m2`,
        name: `${prefix}_M2`,
        run: "m2",
        outputs: ["m2"],
      });
      const m1Ref = m1.dependsOn(step.if(x1)(s1));
      const m2Ref = m2.dependsOn(step.if(x2)(s2));
      const gp1 = step({
        id: `${prefix}_gp1`,
        name: `${prefix}_GP1`,
        if: mode === "cond_eff"
          ? a.not().and(failure).and(m1.outputs.m1.equals("1"))
          : a.not().and(failure),
        run: "gp1",
      });
      const gp2 = step({
        id: `${prefix}_gp2`,
        name: `${prefix}_GP2`,
        if: mode === "cond_eff"
          ? a.not().and(failure).and(m2.outputs.m2.equals("1"))
          : a.not().and(failure),
        run: "gp2",
      });
      const gpIf = a.or(b2.outputs.b2.equals("1"));
      items = [
        step.if(x1).dependsOn(m1Ref)(r1),
        step.if(x2).dependsOn(m2Ref)(r2),
        step.if(x1.or(y1))(eSucc1),
        step.if(x2.or(y2))(eSucc2),
        step.if(gpIf).dependsOn(
          ...(mode === "prop_ctx" ? [m1Ref] : []),
          step.if(x1.and(failure))(e1a),
        )(gp1),
        step.if(gpIf).dependsOn(
          ...(mode === "prop_ctx" ? [m2Ref] : []),
          step.if(x2.and(failure))(e2a),
        )(gp2),
        step.if(y1).dependsOn(step.if(y1)(s1))(b2),
        step.if(y2).dependsOn(
          step.if(y2)(s2),
          step.if(y2.and(a))(gp1),
          step.if(y2.and(a))(gp2),
        )(b1),
      ];
    } else {
      const s3 = step({
        id: `${prefix}_s3`,
        name: `${prefix}_S3`,
        if: d.outputs.d.equals("1"),
        run: "s3",
      });
      const s4 = step({
        id: `${prefix}_s4`,
        name: `${prefix}_S4`,
        if: d.outputs.d.equals("1"),
        run: "s4",
      });
      const makeTrap = (x: Condition) =>
        a.not().or(x.and(b2.outputs.b2.equals("1"))).and(failure);
      if (mode === "strip" || mode === "dep_edge") {
        const gp1 = step({
          id: `${prefix}_gp1`,
          name: `${prefix}_GP1`,
          run: "gp1",
        });
        const gp2 = step({
          id: `${prefix}_gp2`,
          name: `${prefix}_GP2`,
          run: "gp2",
        });
        items = [
          step.if(x1).dependsOn(s1)(r1),
          step.if(x2).dependsOn(s2)(r2),
          step.if(x1.or(y1))(eSucc1),
          step.if(x2.or(y2))(eSucc2),
          step.if(
            mode === "strip"
              ? k.not().and(a).and(a.not().or(x1)).and(failure)
              : k.not().and(a).and(failure),
          )(e1b),
          step.if(
            mode === "strip"
              ? k.not().and(a).and(a.not().or(x2)).and(failure)
              : k.not().and(a).and(failure),
          )(e2b),
          step.if(mode === "strip" ? a.and(makeTrap(x1)) : a).dependsOn(
            mode === "dep_edge" ? step.if(makeTrap(x1))(s1) : s1,
            step.if(k.and(failure))(e1a),
          )(gp1),
          step.if(mode === "strip" ? a.and(makeTrap(x2)) : a).dependsOn(
            mode === "dep_edge" ? step.if(makeTrap(x2))(s2) : s2,
            step.if(k.and(failure))(e2a),
          )(gp2),
          step.if(y1).dependsOn(step.if(y1)(s3))(b2),
          step.if(y2).dependsOn(
            step.if(y2)(s4),
            step.if(y2.and(a))(gp1),
            step.if(y2.and(a))(gp2),
          )(b1),
        ];
      } else {
        const gp1 = step({
          id: `${prefix}_gp1`,
          name: `${prefix}_GP1`,
          if: step.if(makeTrap(x1))(s1).outputs.s1.equals("1"),
          run: "gp1",
        });
        const gp2 = step({
          id: `${prefix}_gp2`,
          name: `${prefix}_GP2`,
          if: step.if(makeTrap(x2))(s2).outputs.s2.equals("1"),
          run: "gp2",
        });
        items = [
          step.if(x1).dependsOn(s1)(r1),
          step.if(x2).dependsOn(s2)(r2),
          step.if(x1.or(y1))(eSucc1),
          step.if(x2.or(y2))(eSucc2),
          step.if(k.not().and(a).and(failure))(e1b),
          step.if(k.not().and(a).and(failure))(e2b),
          step.if(a).dependsOn(step.if(k.and(failure))(e1a))(gp1),
          step.if(a).dependsOn(step.if(k.and(failure))(e2a))(gp2),
          step.if(y1).dependsOn(step.if(y1)(s3))(b2),
          step.if(y2).dependsOn(
            step.if(y2)(s4),
            step.if(y2.and(a))(gp1),
            step.if(y2.and(a))(gp2),
          )(b1),
        ];
      }
    }
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  };
  for (
    const mode of [
      "strip",
      "prop_ctx",
      "cond_eff",
      "cond_ref",
      "dep_edge",
    ] as const
  ) {
    runContradictionProbe(mode);
  }
});

Deno.test("restrictNeedToForwarded strips status on over-cap unexpanded ORs when outgoing edge or config supplies status", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();
  let big: Condition = expr("matrix.a0").equals("1").or(
    expr("matrix.b0").equals("1"),
  );
  for (let i = 1; i < 6; i++) {
    big = big.and(
      expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
    );
  }

  const assertAcyclic = (prefix: string, items: StepLike[]) => {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E1\n`) &&
          out.indexOf(`- name: ${prefix}_E1\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  };

  // 1. edge `m -> s` supplies `failure()` on over-cap `big` while `m` also
  //    carries unrelated subsumed `p && cancelled()`
  {
    const prefix = "rnf_cap_edge_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      step.if(big)(m.dependsOn(step.if(failure)(s))),
      step.if(k.and(big).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(big).and(failure))(e2),
    ]);
  }

  // 2. `curCfg` (`s.config.if`) supplies `failure()` over an unguarded `m -> s`
  //    edge on over-cap `big` alongside unrelated subsumed `p && cancelled()`
  {
    const prefix = "rnf_cap_cfg_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: failure.and(dRef.outputs.d.equals("1")),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      step.if(big)(m.dependsOn(s)),
      step.if(k.and(big).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(big).and(failure))(e2),
    ]);
  }

  // 3. mixed-status over-cap `x && big && (a || (b && failure()))`
  {
    const prefix = "rnf_cap_mix_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const comb = big.and(a.or(b.and(failure)));
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      step.if(big.and(a))(m.dependsOn(step.if(a)(s))),
      step.if(big.and(b))(m.dependsOn(step.if(b.and(failure))(s))),
      step.if(k.and(comb))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(comb))(e2),
    ]);
  }

  // 4. cyclic probe: over-cap split edges (`a` non-status and `b && cancelled()`)
  //    must not strip `cancelled()` via non-status `a` borrowing status from `b`
  {
    const prefix = "rnf_cap_mix_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(
      x.and(big).and(a.or(b)).and(bStep.outputs.b.equals("1")),
    )(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(
      step.if(x.and(big).and(cancelled).and(a.or(b)))(c),
    );
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big).and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(cancelled).and(a.or(b)))(e1),
      step.if(x.and(big).and(a).and(cancelled)).dependsOn(
        m.dependsOn(step.if(a)(nRef)),
      )(p1),
      step.if(x.and(big).and(b)).dependsOn(
        m.dependsOn(step.if(b.and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. cyclic probe: over-cap single mixed edge `a || (!a && cancelled())`
  //    must drop non-status disjunct `a` before testing direct status cover
  {
    const prefix = "rnf_cap_or_edge_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x.and(big))(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const mixedEdge = a.or(a.not().and(cancelled));
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big).and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(cancelled))(e1),
      step.if(x.and(big).and(a).and(cancelled)).dependsOn(
        m.dependsOn(step.if(mixedEdge)(nRef)),
      )(p1),
      step.if(x.and(big).and(a.not())).dependsOn(
        m.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 6. explicit raw direct-status match on `m -> s` still strips `failure()`
  //    even when `s` carries a subsuming non-status context `x && big`
  {
    const prefix = "rnf_cap_subsumed_direct_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({ id: `${prefix}_s`, name: `${prefix}_S`, run: "s" });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      step.if(big)(m.dependsOn(step.if(failure)(s.dependsOn(dRef)))),
      step.if(k.and(big).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(big))(s),
      step.if(x.and(k.not()).and(big).and(failure))(e2),
    ]);
  }

  // 7. outgoing edge or `curCfg` adding an extra non-status conjunct `q`
  //    alongside `failure()` while `m` covers `x && big`
  const q = expr("matrix.q").equals("1");
  for (const viaCfg of [false, true]) {
    const prefix = viaCfg ? "rnf_cap_cfg_q_ok" : "rnf_cap_edge_q_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: viaCfg
        ? q.and(failure).and(dRef.outputs.d.equals("1"))
        : dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      step.if(big)(
        m.dependsOn(viaCfg ? s : step.if(q.and(failure))(s)),
      ),
      step.if(k.and(big).and(q).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(big).and(q).and(failure))(e2),
    ]);
  }

  // 8. cyclic probes for mixed `curCfg` (`a || (!a && cancelled())`) and
  //    subsumed complementary status branches in `curCfg` alongside an
  //    unabsorbed sibling (`!a && cancelled()`)
  for (const withSubsumedComp of [false, true]) {
    const prefix = withSubsumedComp
      ? "rnf_cap_cfg_comp_cyc"
      : "rnf_cap_cfg_mix_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const w = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const nCfg = withSubsumedComp
      ? a.and(k)
        .or(a.and(k.not()))
        .or(a.and(failure))
        .or(a.and(failure.not()))
        .or(a.not().and(cancelled))
      : a.or(a.not().and(cancelled));
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: nCfg,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(big))(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big).and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(cancelled))(e1),
      step.if(x.and(big).and(cancelled)).dependsOn(c)(w),
      step.if(x.and(big).and(a).and(cancelled)).dependsOn(m.dependsOn(nRef))(
        p1,
      ),
      step.if(x.and(big).and(a.not())).dependsOn(
        m.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (withSubsumedComp) {
        // `(a && failure()) || (a && !failure())` merges to `always() && a`,
        // dominating bare `a` on `n.config.if` so `gp` supplies an explicit cover
        const out = stepsYaml(list);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_C\n`) &&
            out.indexOf(`- name: ${prefix}_C\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      } else {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 9. cyclic probes for pre-`curCfg` complementary status synthesis
  //    (`failure()` + `!failure()` under `curCfg = k`) and contradictory
  //    `livePreStatus && curCfg` disjuncts (`failure() && (k || !failure())`)
  for (const mode of ["pre_synth", "contra_cfg"] as const) {
    const prefix = `rnf_cap_${mode}_cyc`;
    const buildJob = job(`${prefix}_build`, {
      runsOn: "ubuntu-latest",
      steps: [
        step({
          id: "out",
          run: "echo ok=1 >> $GITHUB_OUTPUT",
          outputs: ["ok"],
        }),
      ],
      outputs: { ok: expr("steps.out.outputs.ok") },
    });
    const inner = mode === "pre_synth"
      ? k.and(conditions.status.always())
      : k.and(failure).or(k.and(cancelled));
    const rawNeg = new ExpressionValue(inner.toExpression(), buildJob).not();
    const wrapperJobOr = inner.not().and(rawNeg).not();

    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const w = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: mode === "pre_synth" ? k : k.or(failure.not()),
      run: "n",
    });
    const nRef = mode === "pre_synth"
      ? n.dependsOn(step.if(x.and(big))(c))
      : n.dependsOn(step.if(x.and(big).and(wrapperJobOr))(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(k))(n),
      step.if(x.and(big).and(wrapperJobOr))(e1),
      step.if(x.and(big).and(wrapperJobOr)).dependsOn(c)(w),
      step.if(x.and(big).and(cancelled)).dependsOn(
        mode === "pre_synth"
          ? m.dependsOn(step.if(failure)(nRef), step.if(failure.not())(nRef))
          : m.dependsOn(step.if(failure)(nRef), step.if(k)(nRef)),
      )(p1),
      (mode === "pre_synth"
        ? step.if(x.and(big).and(failure))
        : step.if(x.and(big).and(k).and(failure))).dependsOn(nRef)(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () =>
          workflow({
            name: "test",
            on: {},
            jobs: [
              buildJob,
              { id: "j", runsOn: "ubuntu-latest", steps: list },
            ],
          }).toYamlString(),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("narrowToUncovered strips edge- and config-supplied status checks from status-bearing contributing candidates", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const r = expr("matrix.r").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();
  let big: Condition = expr("matrix.a0").equals("1").or(
    expr("matrix.b0").equals("1"),
  );
  for (let i = 1; i < 6; i++) {
    big = big.and(
      expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
    );
  }

  const assertAcyclic = (prefix: string, items: StepLike[]) => {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E1\n`) &&
          out.indexOf(`- name: ${prefix}_E1\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  };

  // 1. outgoing edge `m1 -> s` or `curCfg` supplies `failure()` while `m1`
  //    carries over-cap `big && (z || p || (p && cancelled()))`
  for (const viaCfg of [false, true]) {
    const prefix = viaCfg ? "ntu_cfg_ok" : "ntu_edge_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: viaCfg
        ? x.and(failure).and(dRef.outputs.d.equals("1"))
        : x.and(dRef.outputs.d.equals("1")),
      run: "s",
    });
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const a2 = step({ id: `${prefix}_a2`, name: `${prefix}_A2`, run: "a2" });
    const gpRef = gp.dependsOn(
      step.if(z.and(big))(m1.dependsOn(viaCfg ? s : step.if(failure)(s))),
      step.if(p.and(big))(m1),
      step.if(p.and(cancelled).and(big))(m1),
      step.if(k.and(big).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(z.and(big))(m1),
      step.if(p.and(big))(m1),
      step.if(p.and(cancelled).and(big))(m1),
      step.if(x.and(z.not()).and(big)).dependsOn(
        m2.dependsOn(viaCfg ? s : step.if(failure)(s)),
        step.if(failure)(e2),
      )(a2),
      step.if(x.and(k.not()).and(big).and(failure))(e2),
    ]);
  }

  // 2. explicit raw direct-status match in contributing still strips status
  //    when `s` also carries a subsuming non-status context `x && big`
  {
    const prefix = "ntu_subsumed_direct_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s2 = step({
      id: `${prefix}_s2`,
      name: `${prefix}_S2`,
      if: dRef.outputs.d.equals("1"),
      run: "s2",
    });
    const s = step({ id: `${prefix}_s`, name: `${prefix}_S`, if: x, run: "s" });
    const sRef = s.dependsOn(s2);
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const a2 = step({ id: `${prefix}_a2`, name: `${prefix}_A2`, run: "a2" });
    const gpRef = gp.dependsOn(
      step.if(z.and(big))(m1.dependsOn(step.if(failure)(sRef))),
      step.if(p.and(big))(m1),
      step.if(p.and(cancelled).and(big))(m1),
      step.if(k.and(big).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(big))(s),
      step.if(z.and(big))(m1),
      step.if(p.and(big))(m1),
      step.if(p.and(cancelled).and(big))(m1),
      step.if(x.and(z.not()).and(big)).dependsOn(
        m2.dependsOn(step.if(failure)(sRef)),
        step.if(failure)(e2),
      )(a2),
      step.if(x.and(k.not()).and(big).and(failure))(e2),
    ]);
  }

  // 3. extracts only genuine non-status disjuncts from `cand` without
  //    inventing non-status `p` from status-only `p && cancelled()`
  {
    const prefix = "ntu_extract_nonstatus_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: x.and(dRef.outputs.d.equals("1")),
      run: "s",
    });
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const a2 = step({ id: `${prefix}_a2`, name: `${prefix}_A2`, run: "a2" });
    const gpRef = gp.dependsOn(
      step.if(z.and(big))(m1.dependsOn(step.if(failure)(s))),
      step.if(r.and(big))(m1),
      step.if(k.and(big).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(z.and(big))(m1),
      step.if(r.and(big))(m1),
      step.if(p.and(cancelled).and(big))(m1),
      step.if(x.and(z.not()).and(big)).dependsOn(
        m2.dependsOn(step.if(failure)(s)),
        step.if(failure)(e2),
      )(a2),
      step.if(x.and(k.not()).and(big).and(failure))(e2),
    ]);
  }

  // 4. cyclic probe: unguarded `m1 -> n` must not strip status from `m1` by
  //    borrowing `hasUnabsorbedStatusCover` from sibling contributor `m2`
  {
    const prefix = "ntu_borrow_others_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, if: x, run: "n" });
    const nRef = n.dependsOn(step.if(x.and(big))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(big).and(z))(m1),
        step.if(x.and(big).and(p))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(big).and(cancelled))(e1),
      step.if(x.and(big).and(z).and(cancelled)).dependsOn(m1.dependsOn(nRef))(
        p1,
      ),
      step.if(x.and(big).and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. cyclic probes: mixed `curCfg` and subsumed complementary status
  //    branches in `curCfg` alongside `!a && cancelled()` in contributing
  for (const withSubsumedComp of [false, true]) {
    const prefix = withSubsumedComp ? "ntu_cfg_comp_cyc" : "ntu_cfg_mix_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const w = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const nCfg = withSubsumedComp
      ? a.and(k)
        .or(a.and(k.not()))
        .or(a.and(failure))
        .or(a.and(failure.not()))
        .or(a.not().and(cancelled))
      : a.or(a.not().and(cancelled));
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: nCfg,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(big))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(big).and(z).and(a))(m1),
        step.if(x.and(big).and(b))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(big).and(cancelled))(e1),
      step.if(x.and(big).and(cancelled)).dependsOn(c)(w),
      step.if(x.and(big).and(z).and(a).and(cancelled)).dependsOn(
        m1.dependsOn(nRef),
      )(p1),
      step.if(x.and(big).and(z).and(a.not())).dependsOn(
        m1.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
      step.if(x.and(big).and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p3),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (withSubsumedComp) {
        // `(a && failure()) || (a && !failure())` merges to `always() && a`,
        // dominating bare `a` on `n.config.if` so `gp` supplies an explicit cover
        const out = stepsYaml(list);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_C\n`) &&
            out.indexOf(`- name: ${prefix}_C\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      } else {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }
});

Deno.test("restrictNeedToForwarded verifies direct status cover on non-over-cap branches", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  const assertAcyclic = (prefix: string, items: StepLike[]) => {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E1\n`) &&
          out.indexOf(`- name: ${prefix}_E1\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  };

  // 1. non-over-cap cyclic mixed-edge probe (`a || (!a && cancelled())`)
  {
    const prefix = "rnf_gen_or_edge_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const mixedEdge = a.or(a.not().and(cancelled));
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(a).and(cancelled)).dependsOn(
        m.dependsOn(step.if(mixedEdge)(nRef)),
      )(p1),
      step.if(x.and(a.not())).dependsOn(
        m.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. non-over-cap cyclic mixed-`curCfg` and subsumed-complementary-`curCfg`
  //    probes
  for (const withSubsumedComp of [false, true]) {
    const prefix = withSubsumedComp
      ? "rnf_gen_cfg_comp_cyc"
      : "rnf_gen_cfg_mix_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const w = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const nCfg = withSubsumedComp
      ? a.and(k)
        .or(a.and(k.not()))
        .or(a.and(failure))
        .or(a.and(failure.not()))
        .or(a.not().and(cancelled))
      : a.or(a.not().and(cancelled));
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: nCfg,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(cancelled)).dependsOn(c)(w),
      step.if(x.and(a).and(cancelled)).dependsOn(m.dependsOn(nRef))(p1),
      step.if(x.and(a.not())).dependsOn(
        m.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (withSubsumedComp) {
        const out = stepsYaml(list);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_C\n`) &&
            out.indexOf(`- name: ${prefix}_C\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      } else {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 3. non-over-cap acyclic probes: outgoing edge or `curCfg` supplying direct
  //    status strips status from `x && q && failure()` when `m` also carries a
  //    subsumed status check
  for (const viaCfg of [false, true]) {
    const prefix = viaCfg ? "rnf_gen_cfg_ok" : "rnf_gen_edge_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: viaCfg
        ? q.and(failure).and(dRef.outputs.d.equals("1"))
        : dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      m.dependsOn(viaCfg ? s : step.if(q.and(failure))(s)),
      step.if(k.and(q).and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(q).and(failure))(e2),
    ]);
  }

  // 4. non-over-cap acyclic split-status diamonds: status coverage split across
  //    `predProps` and outgoing edge(s) or `curCfg` (depth 1 and depth 2)
  for (
    const mode of ["sep_edges", "mixed_edge", "mixed_cfg", "depth2"] as const
  ) {
    const prefix = `rnf_gen_split_${mode}_ok`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.or(a.not().and(cancelled)),
      run: "n",
    });
    const n2 = step({ id: `${prefix}_n2`, name: `${prefix}_N2`, run: "n2" });
    const mDeps: StepLike[] = mode === "sep_edges"
      ? [
        step.if(a)(m),
        step.if(a.not())(m.dependsOn(step.if(a.not().and(cancelled))(s))),
        step.if(a.and(cancelled))(m.dependsOn(step.if(a)(s))),
      ]
      : mode === "mixed_edge"
      ? [
        step.if(a)(m),
        step.if(a.not())(m.dependsOn(step.if(a.not().and(cancelled))(s))),
        step.if(a.and(cancelled))(
          m.dependsOn(step.if(a.or(a.not().and(cancelled)))(s)),
        ),
      ]
      : mode === "mixed_cfg"
      ? [
        step.if(a)(m),
        step.if(a.not())(
          m.dependsOn(
            step.if(a.not().and(cancelled))(n),
            step.if(a.not().and(cancelled))(n2.dependsOn(s)),
          ),
        ),
        step.if(a.and(cancelled))(m.dependsOn(n.dependsOn(s))),
      ]
      : [
        step.if(a.and(b))(m),
        step.if(a.and(b.not()))(
          m.dependsOn(step.if(a.and(b.not()).and(cancelled))(s)),
        ),
        step.if(a.not())(m.dependsOn(step.if(a.not().and(cancelled))(s))),
        step.if(a.and(b).and(cancelled))(m.dependsOn(step.if(a.and(b))(s))),
      ];
    const gpRef = gp.dependsOn(
      ...mDeps,
      step.if(k.and(cancelled))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(cancelled))(e2),
    ]);
  }

  // 5. pure-status `nb` (`stripped == null`) with subsumed-status `m.config.if`
  //    strips to `conditions.isTrue()` when `curCfg` directly supplies status
  {
    const prefix = "rnf_gen_pure_status_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const m = step({
      id: `${prefix}_m`,
      name: `${prefix}_M`,
      if: a.or(a.not()).or(a.and(cancelled)),
      run: "m",
    });
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: failure.and(dRef.outputs.d.equals("1")),
      run: "s",
    });
    const gpRef = gp.dependsOn(
      m.dependsOn(step.if(p)(s), step.if(p.not())(s)),
      step.if(k.and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      gpRef,
      step.if(k.not().and(failure))(e2),
    ]);
  }

  // 6. non-over-cap explicit raw direct-status match under a subsuming
  //    non-status context on `s`
  {
    const prefix = "rnf_gen_subsumed_direct_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({ id: `${prefix}_s`, name: `${prefix}_S`, run: "s" });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      m.dependsOn(step.if(failure)(s.dependsOn(dRef))),
      step.if(k.and(failure))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x)(s),
      step.if(x.and(k.not()).and(failure))(e2),
    ]);
  }
});

Deno.test("causalStopNodes candidateCovers prevents contributing branch subsets from borrowing status from others", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const q2 = expr("matrix.q2").equals("1");
  const w = expr("matrix.w").equals("1");
  const cVar = expr("matrix.c").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  let big: Condition = expr("matrix.a0").equals("1").or(
    expr("matrix.b0").equals("1"),
  );
  for (let i = 1; i < 6; i++) {
    big = big.and(
      expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
    );
  }

  const assertAcyclic = (prefix: string, items: StepLike[]) => {
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E1\n`) &&
          out.indexOf(`- name: ${prefix}_E1\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  };

  // 1. `bStep`-hosted cyclic probe: `candidateCovers([x && z])` must not borrow
  //    `cancelled()` from sibling contributor `m2`
  {
    const prefix = "cc_h3_bstep_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, if: x, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(z))(m1),
        step.if(x.and(p))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(z).and(cancelled)).dependsOn(m1.dependsOn(nRef))(bStep),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(bStep),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. non-over-cap and unfactored over-cap (`big` + sibling `q`) cyclic probes
  for (const withBigAndQ of [false, true]) {
    const prefix = withBigAndQ
      ? "cc_big_plus_q_cyc"
      : "cc_borrow_others_nobig_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, if: x, run: "n" });
    const baseX = withBigAndQ ? x.and(big) : x;
    const nRef = n.dependsOn(step.if(baseX)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const gpDeps: StepLike[] = [
      step.if(baseX.and(z))(m1),
      step.if(baseX.and(p))(m1),
      ...(withBigAndQ ? [step.if(q)(m1)] : []),
      step.if(y)(e1),
    ];
    const items: StepLike[] = [
      step.dependsOn(...gpDeps)(gp),
      step.if(baseX.and(cancelled))(e1),
      step.if(baseX.and(z).and(cancelled)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(baseX.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. non-over-cap mixed-`curCfg` and subsumed-complementary-`curCfg` probes
  for (const withSubsumedComp of [false, true]) {
    const prefix = withSubsumedComp
      ? "cc_cfg_comp_nobig_cyc"
      : "cc_cfg_mix_nobig_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const w = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const nCfg = withSubsumedComp
      ? a.and(k)
        .or(a.and(k.not()))
        .or(a.and(failure))
        .or(a.and(failure.not()))
        .or(a.not().and(cancelled))
      : a.or(a.not().and(cancelled));
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: nCfg,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(z).and(a))(m1),
        step.if(x.and(b))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(cancelled)).dependsOn(c)(w),
      step.if(x.and(z).and(a).and(cancelled)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z).and(a.not())).dependsOn(
        m1.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p3),
    ];
    for (const list of [items, [...items].reverse()]) {
      if (withSubsumedComp) {
        const out = stepsYaml(list);
        assertEquals(
          out.indexOf(`- name: ${prefix}_D\n`) <
              out.indexOf(`- name: ${prefix}_C\n`) &&
            out.indexOf(`- name: ${prefix}_C\n`) <
              out.indexOf(`- name: ${prefix}_B\n`),
          true,
        );
      } else {
        assertThrows(
          () => stepsYaml(list),
          Error,
          "Cycle detected in step ordering",
        );
      }
    }
  }

  // 4. unsubsumed-status branch pruning probe: `m1` carrying `[x && z, q && cancelled()]`
  //    alongside irrelevant `p` from `gp` must accept `[x && z, q && cancelled()]`
  //    in `enumerateMinimalCovers` so `p` is dropped and `gp` stays out of `stopNodes`
  {
    const prefix = "cc_unsubsumed_prune_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(step.if(p)(m1), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(p))(e2),
      step.if(x.and(z))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.dependsOn(
        step.if(x.and(z))(m1.dependsOn(nRef)),
        step.if(q.and(cancelled))(m1.dependsOn(nRef)),
      )(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. acyclic split-status contributing diamonds (edge and `curCfg`):
  //    `gp` only enters `stopNodes` via `m1`, whose status coverage is split
  //    between `predProps` (`a && cancelled()`) and outgoing edge/`curCfg`
  //    (`!a && cancelled()`)
  for (const viaCfg of [false, true]) {
    const prefix = viaCfg ? "cc_split_cfg_ok" : "cc_split_edge_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: viaCfg ? a.or(a.not().and(cancelled)) : undefined,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const m1EdgeA = viaCfg
      ? m1.dependsOn(nRef)
      : m1.dependsOn(step.if(a)(nRef));
    const gpRef = gp.dependsOn(
      step.if(z.and(a))(m1),
      step.if(z.and(a.not()))(
        m1.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      ),
      step.if(z.and(a).and(cancelled))(m1EdgeA),
      step.if(b)(m1),
      step.if(z.and(k).and(cancelled))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
        step.if(cancelled)(e3),
      )(r2),
      step.if(x.and(z).and(k.not()).and(cancelled))(e2),
    ]);
  }

  // 6. acyclic non-over-cap edge/config-supplied direct status cover in
  //    contributing path: `[x && z]` still passes `candidateCovers` when
  //    outgoing edge or `curCfg` directly supplies `cancelled()`
  for (const viaCfg of [false, true]) {
    const prefix = viaCfg ? "cc_direct_cfg_ok" : "cc_direct_edge_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: viaCfg ? cancelled : undefined,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const m1Edge = viaCfg
      ? m1.dependsOn(nRef)
      : m1.dependsOn(step.if(cancelled)(nRef));
    const gpRef = gp.dependsOn(
      step.if(z)(m1Edge),
      step.if(p)(m1),
      step.if(p.and(failure))(m1),
      step.if(z.and(k).and(cancelled))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
        step.if(cancelled)(e3),
      )(r2),
      step.if(x.and(z).and(k.not()).and(cancelled))(e2),
    ]);
  }

  // 7. `others` covering its slice via post-`curCfg` non-status + unsubsumed
  //    status must still accept `item`'s direct-status cover so irrelevant
  //    sibling `p` from `gp` is pruned instead of hitting the unpruned fallback
  {
    const prefix = "cc_others_cfg_nonstatus_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1a = step({
      id: `${prefix}_p1a`,
      name: `${prefix}_P1A`,
      run: "p1a",
      outputs: ["o"],
    });
    const p1b = step({
      id: `${prefix}_p1b`,
      name: `${prefix}_P1B`,
      run: "p1b",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1a.outputs.o.equals("1"))
        .and(p1b.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.or(a.not().and(cancelled)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(step.if(p)(m1), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(p).and(a))(e2),
      step.if(x.and(a))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z)).dependsOn(m1.dependsOn(nRef))(p1a),
      step.if(x.and(z).and(cancelled)).dependsOn(m1.dependsOn(nRef))(p1b),
      step.if(x.and(z.not())).dependsOn(m2.dependsOn(nRef))(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 8. irrelevant subsumed status (`x && p && failure()`) on a non-status
  //    contributor must not disable branch pruning and leak `gp` into `stopNodes`
  {
    const prefix = "cc_irrelevant_subsumed_status_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(p))(m1),
        step.if(x.and(p).and(failure))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(p))(e2),
      step.if(x.and(z))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 9. `narrowToUncovered` must not erase an unsubsumed status branch
  //    (`q && cancelled()`) into `x && z && cancelled()` via `resolvePiece` or
  //    the intersection fallback
  {
    const prefix = "cc_resolve_preserve_unsubsumed_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1a = step({
      id: `${prefix}_p1a`,
      name: `${prefix}_P1A`,
      run: "p1a",
      outputs: ["o"],
    });
    const p1b = step({
      id: `${prefix}_p1b`,
      name: `${prefix}_P1B`,
      run: "p1b",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1a.outputs.o.equals("1"))
        .and(p1b.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.not().and(q2).and(failure))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.not().and(q2))(n),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(z))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z)).dependsOn(m1.dependsOn(nRef))(p1a),
      step.if(q.and(cancelled)).dependsOn(m1.dependsOn(nRef))(p1b),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 10. mixed over-cap OR branch whose own status disjunct is subsumed must not
  //     trigger the unsubsumed-status fast-path by multiplying its non-status
  //     disjuncts with `curCfg`
  {
    const prefix = "cc_mixed_or_curcfg_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.or(a.not().and(cancelled)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(big.and(x))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const s1 = big.and(
      x.and(z).and(a)
        .or(x.not().and(b))
        .or(k.and(a).and(failure)),
    );
    const items: StepLike[] = [
      step.dependsOn(
        step.if(s1)(m1),
        step.if(big.and(k).and(a))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(big.and(x).and(cancelled))(e1),
      step.if(big.and(x).and(a))(e2),
      step.if(big.and(x).and(cancelled)).dependsOn(c)(bStep),
      step.if(big.and(x).and(z).and(a).and(cancelled)).dependsOn(
        m1.dependsOn(nRef),
      )(p1),
      step.dependsOn(
        step.if(big.and(x).and(z.not()))(m2.dependsOn(nRef)),
        step.if(big.and(x).and(z).and(a.not()))(m2.dependsOn(nRef)),
        step.if(q.and(cancelled))(m2.dependsOn(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 11. per-branch status resolution when `uncoveredNeed` mixes status and
  //     non-status disjuncts (`(x && cancelled()) || (x && !a && w)`) drops
  //     unneeded non-status slice `x && z && a` so `gp` stays out of `stopNodes`
  {
    const prefix = "cc_split_mixed_uncovered_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(z).and(a))(m1), step.if(y)(e1))(gp),
      step.if(x.and(cancelled).or(x.and(a.not()).and(w)))(e1),
      step.if(x.and(z).and(a))(e2),
      step.if(x.and(z).and(a.not()))(e2),
      step.if(x.and(cancelled).or(x.and(a.not()).and(w))).dependsOn(c)(bStep),
      step.dependsOn(
        step.if(x.and(z).and(a).and(cancelled))(
          m1.dependsOn(step.if(a)(nRef)),
        ),
        step.if(x.and(z).and(a.not()))(
          m1.dependsOn(
            step.if(a.not().and(cancelled))(nRef),
            step.if(a.not().and(w))(nRef),
          ),
        ),
      )(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled.or(a.not().and(w)))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 12. depth-3 acyclic split-status contributing diamond where `resolvePiece`
  //     hits its depth cap must narrow without fabricating `x && z && cancelled()`
  {
    const prefix = "cc_depth3_fallback_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const abc = a.and(b).and(cVar);
    const gpRef = gp.dependsOn(
      step.if(z)(
        m1.dependsOn(
          step.if(a.not().and(cancelled))(c),
          step.if(a.and(b.not()).and(cancelled))(c),
          step.if(a.and(b).and(cVar.not()).and(cancelled))(c),
        ),
      ),
      step.if(z.and(abc).and(cancelled))(m1.dependsOn(step.if(abc)(c))),
      step.if(w)(m1),
      step.if(z.and(k).and(cancelled))(e1),
      step.if(y)(e2),
    );
    assertAcyclic(prefix, [
      step.if(x)(gpRef),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(c)),
        step.if(cancelled)(e3),
      )(r2),
      step.if(x.and(z).and(k.not()).and(cancelled))(e2),
    ]);
  }

  // 13. pure non-status `others` (`m2` with `x && !z`) alongside `item`
  //     supplying unsubsumed status (`m1` with `[a, !a && cancelled()]`) must
  //     still enforce direct status on `m1`'s `a` slice so `p1`'s status is not
  //     dropped in favor of `gp`'s non-status `x && z && a`
  {
    const prefix = "cc_others_nonstatus_item_unsubsumed_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(z).and(a))(m1),
        step.if(x.and(b))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(z.not()))(e2),
      step.if(x.and(z).and(a))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z).and(a).and(cancelled)).dependsOn(
        m1.dependsOn(step.if(a)(nRef)),
      )(p1),
      step.if(x.and(z).and(a.not())).dependsOn(
        m1.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
      step.if(x.and(z.not())).dependsOn(m2.dependsOn(nRef))(p3),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 14. partial direct-status contributor (`p1` sends `x && z && a && cancelled()`
  //     while `p2` sends non-status `x && z && !a` borrowing `m2`'s `cancelled()`)
  //     must still enforce direct status on the `a` slice and narrow `x && z` to
  //     `(x && z && a && cancelled()) || (x && z && !a)` so `gp` stays out of
  //     `stopNodes`, while irrelevant sibling `x && p && cancelled()` stays pruned
  for (const variant of ["partial_direct", "irrelevant_cancelled"] as const) {
    const prefix = variant === "partial_direct"
      ? "cc_partial_direct_status_mixed_cyc"
      : "cc_irrelevant_subsumed_cancelled_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: variant === "partial_direct"
        ? gp.outputs.gp.equals("1")
          .and(p1.outputs.o.equals("1"))
          .and(p2.outputs.o.equals("1"))
          .and(p3.outputs.o.equals("1"))
        : gp.outputs.gp.equals("1")
          .and(p1.outputs.o.equals("1"))
          .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = variant === "partial_direct"
      ? [
        step.dependsOn(step.if(x.and(z).and(a))(m1), step.if(y)(e1))(gp),
        step.if(x.and(cancelled))(e1),
        step.if(x.and(z).and(a.not()))(e2),
        step.if(x.and(z).and(a))(e2),
        step.if(x.and(cancelled)).dependsOn(c)(bStep),
        step.if(x.and(z).and(a).and(cancelled)).dependsOn(
          m1.dependsOn(nRef),
        )(p1),
        step.if(x.and(z).and(a.not())).dependsOn(m1.dependsOn(nRef))(p2),
        step.if(x.and(z.not())).dependsOn(
          m2.dependsOn(step.if(cancelled)(nRef)),
        )(p3),
      ]
      : [
        step.dependsOn(
          step.if(x.and(p))(m1),
          step.if(x.and(p).and(cancelled))(m1),
          step.if(y)(e1),
        )(gp),
        step.if(x.and(cancelled))(e1),
        step.if(x.and(p))(e2),
        step.if(x.and(z))(e2),
        step.if(x.and(cancelled)).dependsOn(c)(bStep),
        step.if(x.and(z)).dependsOn(m1.dependsOn(nRef))(p1),
        step.if(x.and(z.not())).dependsOn(
          m2.dependsOn(step.if(cancelled)(nRef)),
        )(p2),
      ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 15. partial direct-status contributor with pure non-status `others` (`m2`)
  //     and unsubsumed outgoing status on a third slice (`!a && !b && cancelled()`)
  //     must still resolve the non-status `!a && b` slice via `pieceAvoidsDirectSlices`
  {
    const prefix = "cc_partial_direct_item_unsubsumed_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const p4 = step({
      id: `${prefix}_p4`,
      name: `${prefix}_P4`,
      run: "p4",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1"))
        .and(p4.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(z).and(a))(m1), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(z.not()))(e2),
      step.if(x.and(z).and(a))(e2),
      step.if(x.and(z).and(a.not()).and(b))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z).and(a).and(cancelled)).dependsOn(
        m1.dependsOn(step.if(a)(nRef)),
      )(p1),
      step.if(x.and(z).and(a.not()).and(b)).dependsOn(
        m1.dependsOn(step.if(a.not().and(b))(nRef)),
      )(p2),
      step.if(x.and(z).and(a.not()).and(b.not())).dependsOn(
        m1.dependsOn(step.if(a.not().and(b.not()).and(cancelled))(nRef)),
      )(p4),
      step.if(x.and(z.not())).dependsOn(m2.dependsOn(nRef))(p3),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("causalStopNodes contributing groups by raw forwarded structure and guards fallback enqueue", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const a = expr("matrix.a").equals("1");
  const bVar = expr("matrix.b").equals("1");
  const w = expr("matrix.w").equals("1");
  const failure = conditions.status.failure();
  const always = conditions.status.always();
  const cancelled = conditions.status.cancelled();

  // 1. split complementary status edges (`[x && failure(), x && !failure()]`)
  //    and multi-edge factored complementary status (`[x && (failure() || !failure()),
  //    x && w]`) share simplified expression `always() && x` / `x && always()`
  //    with explicit `always()`, yet cannot synthesize `always()` when `x` is
  //    subsumed on `m`
  for (const variant of ["split_edges", "factored_edge"] as const) {
    for (const qeOnExplicit of [true, false]) {
      for (const order of ["subsumed_first", "explicit_first"] as const) {
        const prefix = `cg_${variant}_${qeOnExplicit ? "ok" : "cyc"}_${order}`;
        const d = step({
          id: `${prefix}_d`,
          name: `${prefix}_D`,
          run: "d",
          outputs: ["d"],
        });
        const e = step({
          id: `${prefix}_e`,
          name: `${prefix}_E`,
          if: d.outputs.d.equals("1"),
          run: "e",
        });
        const q = step({ id: `${prefix}_q`, name: `${prefix}_Q`, run: "q" });
        const p1 = step({
          id: `${prefix}_p1`,
          name: `${prefix}_P1`,
          run: "p1",
          outputs: ["p1"],
        });
        const p2 = step({
          id: `${prefix}_p2`,
          name: `${prefix}_P2`,
          run: "p2",
          outputs: ["p2"],
        });
        const p3 = step({
          id: `${prefix}_p3`,
          name: `${prefix}_P3`,
          run: "p3",
          outputs: ["p3"],
        });
        const pCov = step({
          id: `${prefix}_pcov`,
          name: `${prefix}_PCov`,
          run: "pcov",
          outputs: ["pc"],
        });
        const b = step({
          id: `${prefix}_b`,
          name: `${prefix}_B`,
          if: p1.outputs.p1.equals("1")
            .and(p2.outputs.p2.equals("1"))
            .and(p3.outputs.p3.equals("1"))
            .and(pCov.outputs.pc.equals("1")),
          run: "b",
          outputs: ["b"],
        });
        const c = step({
          id: `${prefix}_c`,
          name: `${prefix}_C`,
          if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
          run: "c",
        });
        const m = step.dependsOn(step.if(x.or(y).and(cancelled))(c))(
          step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" }),
        );
        const qe = step.if(z)(q.dependsOn(e));

        const p1Deps: StepLike[] = variant === "split_edges"
          ? [step.if(failure)(m), step.if(failure.not())(m)]
          : [step.if(failure.or(failure.not()))(m), step.if(w)(m)];
        const p1Item = step.if(x).dependsOn(
          ...p1Deps,
          ...(qeOnExplicit ? [] : [qe]),
        )(p1);
        const p2Cond = variant === "split_edges"
          ? always.and(x)
          : x.and(always);
        const p2Item = step.if(p2Cond).dependsOn(
          m,
          ...(qeOnExplicit ? [qe] : []),
        )(p2);

        const pair: StepLike[] = order === "subsumed_first"
          ? [p1Item, p2Item]
          : [p2Item, p1Item];
        const items: StepLike[] = [
          step.if(x.or(y).and(cancelled)).dependsOn(m)(b),
          step.if(x.or(y)).dependsOn(m)(pCov),
          ...pair,
          step.if(y.and(cancelled)).dependsOn(m)(p3),
          step.if(x.or(y).and(cancelled))(e),
        ];

        for (const list of [items, [...items].reverse()]) {
          // `pCov`'s `x || y` carries implicit `success()` and does not subsume
          // `p1`'s `x && failure()` + `x && !failure()` (`always() && x`), so
          // both `p1` and `p2` are valid explicit covers of `x && cancelled()`
          const out = stepsYaml(list);
          assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
          const qeOwner = qeOnExplicit ? `${prefix}_P2` : `${prefix}_P1`;
          assertEquals(
            out.indexOf(`- name: ${prefix}_D\n`) <
                out.indexOf(`- name: ${prefix}_E\n`) &&
              out.indexOf(`- name: ${prefix}_E\n`) <
                out.indexOf(`- name: ${prefix}_Q\n`) &&
              out.indexOf(`- name: ${prefix}_Q\n`) <
                out.indexOf(`- name: ${qeOwner}\n`) &&
              out.indexOf(`- name: ${qeOwner}\n`) <
                out.indexOf(`- name: ${prefix}_B\n`) &&
              out.indexOf(`- name: ${prefix}_C\n`) <
                out.indexOf(`- name: ${prefix}_M\n`) &&
              out.indexOf(`- name: ${prefix}_M\n`) <
                out.indexOf(`- name: ${prefix}_B\n`),
            true,
          );
        }
      }
    }
  }

  // 2. `RawCondition("matrix.x == '1'")` vs `ComparisonCondition(expr("matrix.x").equals("1"))`
  //    paired with `RawCondition("matrix.x != '1'")`: grouping must preserve leaf
  //    condition class so `RawCondition` does not shadow `ComparisonCondition`
  for (const order of ["raw_first", "cmp_first"] as const) {
    const prefix = `cg_raw_vs_cmp_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const q = step({ id: `${prefix}_q`, name: `${prefix}_Q`, run: "q" });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["p1"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["p2"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["p3"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: p1.outputs.p1.equals("1")
        .and(p2.outputs.p2.equals("1"))
        .and(p3.outputs.p3.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const m = step.dependsOn(step.if(y)(c))(
      step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" }),
    );
    const qe = step.if(z)(q.dependsOn(e));
    const p1Item = step.if(y).dependsOn(step.if("matrix.x == '1'")(m))(p1);
    const p2Item = step.if(y).dependsOn(step.if(x)(m), qe)(p2);
    const pair: StepLike[] = order === "raw_first"
      ? [p1Item, p2Item]
      : [p2Item, p1Item];
    const items: StepLike[] = [
      step.if(y).dependsOn(m)(b),
      ...pair,
      step.if(y).dependsOn(step.if("matrix.x != '1'")(m))(p3),
      step.if(y)(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_Q\n`) &&
          out.indexOf(`- name: ${prefix}_Q\n`) <
            out.indexOf(`- name: ${prefix}_P2\n`) &&
          out.indexOf(`- name: ${prefix}_P2\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  // 3. `x && (b || a)` vs `x && (a || b)` paired with `x && !(a || b)`:
  //    grouping must preserve operand order so syntactic complement matching
  //    against `!(a || b)` does not depend on contributor order
  for (const order of ["swapped_first", "matching_first"] as const) {
    const prefix = `cg_or_order_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const q = step({ id: `${prefix}_q`, name: `${prefix}_Q`, run: "q" });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["p1"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["p2"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["p3"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: p1.outputs.p1.equals("1")
        .and(p2.outputs.p2.equals("1"))
        .and(p3.outputs.p3.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const m = step.dependsOn(step.if(x)(c))(
      step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" }),
    );
    const qe = step.if(z)(q.dependsOn(e));
    const p1Item = step.if(x.and(bVar.or(a))).dependsOn(m)(p1);
    const p2Item = step.if(x.and(a.or(bVar))).dependsOn(m, qe)(p2);
    const pair: StepLike[] = order === "swapped_first"
      ? [p1Item, p2Item]
      : [p2Item, p1Item];
    const items: StepLike[] = [
      step.if(x).dependsOn(m)(b),
      ...pair,
      step.if(x.and(a.or(bVar).not())).dependsOn(m)(p3),
      step.if(x)(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_Q\n`) &&
          out.indexOf(`- name: ${prefix}_Q\n`) <
            out.indexOf(`- name: ${prefix}_P2\n`) &&
          out.indexOf(`- name: ${prefix}_P2\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }
});

Deno.test("dependsOn edges preserve status-check guards alongside unguarded edges", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const w = expr("matrix.w").equals("1");
  const p = expr("matrix.p").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. same-root `recordDepEdge` / `recordDepEdgeEntry`: unguarded `c` combined
  //    with `step.if(failure)(c)` in either order must preserve `failure()`
  for (const order of ["unguarded_first", "status_first"] as const) {
    const prefix = `de_same_root_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: aStep.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const aDeps: StepLike[] = order === "unguarded_first"
      ? [c, step.if(failure)(c)]
      : [step.if(failure)(c), c];
    const items: StepLike[] = [
      step.if(x.and(failure)).dependsOn(c)(b),
      step.if(x).dependsOn(...aDeps)(aStep),
      step.if(y).dependsOn(e)(aStep),
      step.if(x.or(x.and(failure)))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_A\n`) &&
          out.indexOf(`- name: ${prefix}_A\n`) <
            out.indexOf(`- name: ${prefix}_B\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  // 2. multi-root `filterDepEdges`: one root records unguarded `aStep -> c` and
  //    another root records `aStep -> step.if(failure)(c)`
  for (const order of ["unguarded_first", "status_first"] as const) {
    const prefix = `de_multi_root_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const r1 = step({
      id: `${prefix}_r1`,
      name: `${prefix}_R1`,
      run: "r1",
      outputs: ["r1"],
    });
    const r2 = step({
      id: `${prefix}_r2`,
      name: `${prefix}_R2`,
      run: "r2",
      outputs: ["r2"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: aStep.outputs.a.equals("1")
        .and(r1.outputs.r1.equals("1"))
        .and(r2.outputs.r2.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const r1Item = step.if(x).dependsOn(aStep.dependsOn(c))(r1);
    const r2Item = step.if(x).dependsOn(
      aStep.dependsOn(step.if(failure)(c)),
      step.if(y)(e),
    )(r2);
    const pair: StepLike[] = order === "unguarded_first"
      ? [r1Item, r2Item]
      : [r2Item, r1Item];
    const items: StepLike[] = [
      step.if(x.and(failure)).dependsOn(c)(b),
      ...pair,
      step.if(x.or(x.and(failure)))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_R2\n`) &&
          out.indexOf(`- name: ${prefix}_R2\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  // 3. Phase-2 `addSimEdge`: a StepRef.dependencies edge activated in Phase 2
  //    adds `step.if(failure)(c)` onto an existing unguarded `aStep -> c` edge
  //    (and vice versa)
  for (const order of ["unguarded_phase1", "status_phase1"] as const) {
    const prefix = `de_phase2_sim_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const m = step({
      id: `${prefix}_m`,
      name: `${prefix}_M`,
      run: "m",
      outputs: ["m"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: aStep.outputs.a.equals("1").and(m.outputs.m.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const aCondRef = order === "unguarded_phase1"
      ? aStep.dependsOn(step.if(failure)(c))
      : aStep.dependsOn(c);
    const kStep = step({
      id: `${prefix}_k`,
      name: `${prefix}_K`,
      if: aCondRef.outputs.a.equals("1"),
      run: "k",
    });
    const p1Dep: StepLike = order === "unguarded_phase1"
      ? c
      : step.if(failure)(c);
    const items: StepLike[] = [
      step.if(x.and(failure)).dependsOn(c)(b),
      step.if(x).dependsOn(p1Dep)(aStep),
      step.if(x).dependsOn(kStep)(m),
      step.if(y).dependsOn(e)(aStep),
      step.if(x.or(x.and(failure)))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_A\n`) &&
          out.indexOf(`- name: ${prefix}_A\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  // 4. unconditional owner preservation:
  //    (a) unconditional dependsOn combines with sibling failure() as
  //        `success() || failure()` (while a direct unconditional leaf blocks
  //        dependsOn failure() propagation)
  //    (b) unconditional owner with `config.if = x` still forwards both `x` and
  //        `x && failure()` down `dependsOn(c, step.if(failure)(c))`
  for (const order of ["unguarded_first", "status_first"] as const) {
    const c1 = step({
      id: `de_uncond_plain_c_${order}`,
      name: "C_PLAIN",
      run: "c",
    });
    const o1 = step({
      id: `de_uncond_plain_o_${order}`,
      name: "O_PLAIN",
      run: "o",
    });
    const deps1: StepLike[] = order === "unguarded_first"
      ? [c1, step.if(failure)(c1)]
      : [step.if(failure)(c1), c1];
    const outPlain = stepsYaml([
      o1.dependsOn(...deps1),
      step.if(z.and(failure))(c1),
    ]);
    assertEquals(
      outPlain.includes(
        `id: de_uncond_plain_c_${order}\n        if: ${
          order === "unguarded_first"
            ? "success() || failure()"
            : "failure() || success()"
        }\n        run: c`,
      ),
      true,
    );
    const outLeaf = stepsYaml([
      o1.dependsOn(...deps1),
      c1,
    ]);
    assertEquals(
      outLeaf.includes(`id: de_uncond_plain_c_${order}\n        run: c`),
      true,
    );

    const prefix = `de_uncond_cfg_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      if: x,
      run: "a",
      outputs: ["a"],
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: aStep.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const aDeps: StepLike[] = order === "unguarded_first"
      ? [c, step.if(failure)(c)]
      : [step.if(failure)(c), c];
    const items: StepLike[] = [
      step.if(x.and(failure)).dependsOn(c)(b),
      aStep.dependsOn(...aDeps, step.if(y)(e)),
      step.if(x.or(x.and(failure)))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_A\n`) &&
          out.indexOf(`- name: ${prefix}_A\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  // 5. `drainReady` Phase-2 widening with non-status upstream `y` across
  //    `[null, failure()]` (both without and with `unguardedLiveSrcSet`, when
  //    `aStep.config.if` directly references `c.outputs.c`)
  for (const withLiveSrc of [false, true]) {
    for (const order of ["unguarded_first", "status_first"] as const) {
      const prefix = `de_drain_${withLiveSrc ? "live" : "plain"}_${order}`;
      const c = step({
        id: `${prefix}_c`,
        name: `${prefix}_C`,
        run: "c",
        outputs: ["c"],
      });
      const aStep = step({
        id: `${prefix}_a`,
        name: `${prefix}_A`,
        if: withLiveSrc ? c.outputs.c.equals("1") : undefined,
        run: "a",
        outputs: ["a"],
      });
      const u = step({
        id: `${prefix}_u`,
        name: `${prefix}_U`,
        if: aStep.outputs.a.equals("1"),
        run: "u",
      });
      const aDeps: StepLike[] = order === "unguarded_first"
        ? [c, step.if(failure)(c)]
        : [step.if(failure)(c), c];
      const items: StepLike[] = [
        step.if(x).dependsOn(...aDeps)(aStep),
        step.if(y)(u),
      ];
      for (const list of [items, [...items].reverse()]) {
        const out = stepsYaml(list);
        assertStringIncludes(out, "(matrix.y == '1' && failure())");
        assertEquals(
          out.indexOf(`- name: ${prefix}_C\n`) <
              out.indexOf(`- name: ${prefix}_A\n`) &&
            out.indexOf(`- name: ${prefix}_A\n`) <
              out.indexOf(`- name: ${prefix}_U\n`),
          true,
        );
      }
    }
  }

  // 6. `forwardProp.applyWithConds`: non-status upstream widening `z` on
  //    `aOut` (processed before downstream SCC `{b, aIn, c}`) forwards both `z`
  //    and `z && failure()` across `re.conds = [null, failure()]` into
  //    `c.directContexts` so `testBoundaryGroup` resolves acyclically
  for (const order of ["unguarded_first", "status_first"] as const) {
    const prefix = `de_fprop_${order}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
    });
    const aIn = step({
      id: `${prefix}_ain`,
      name: `${prefix}_AIN`,
      run: "ain",
      outputs: ["a"],
    });
    const aOut = step({
      id: `${prefix}_aout`,
      name: `${prefix}_AOUT`,
      run: "aout",
      outputs: ["a"],
    });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      if: aOut.outputs.a.equals("1"),
      run: "u",
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: aIn.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const aDeps: StepLike[] = order === "unguarded_first"
      ? [c, step.if(failure)(c)]
      : [step.if(failure)(c), c];
    const items: StepLike[] = [
      step.if(z)(u),
      step.if(x).dependsOn(...aDeps)(aOut),
      step.if(z.and(failure)).dependsOn(c)(b),
      step.if(w).dependsOn(c)(aIn),
      step.if(y).dependsOn(e)(aIn),
      step.if(x.or(x.and(failure)).or(z).or(z.and(failure)).or(w))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_AIN\n`) &&
          out.indexOf(`- name: ${prefix}_AIN\n`) <
            out.indexOf(`- name: ${prefix}_B\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_AOUT\n`) &&
          out.indexOf(`- name: ${prefix}_AOUT\n`) <
            out.indexOf(`- name: ${prefix}_U\n`),
        true,
      );
    }
  }

  // 7. `canReachInSim.addExtraDep` gated only on `startFired`:
  //    (a) `simConds = null` + `failure && sSq.q`
  //    (b) `simConds = [null, cancelled]` + `failure && sSq.q` (both orders)
  //    (c) `simConds = [failure]` + unguarded `null` (with acyclic control)
  for (const mode of ["null", "unguarded_first", "status_first"] as const) {
    const prefix = `de_addextra_${mode}`;
    const sSa = step({
      id: `${prefix}_sa`,
      name: `${prefix}_SA`,
      run: "a",
      outputs: ["a"],
    });
    const sSb = step({
      id: `${prefix}_sb`,
      name: `${prefix}_SB`,
      run: "b",
      outputs: ["b"],
    });
    const sSd = step({
      id: `${prefix}_sd`,
      name: `${prefix}_SD`,
      run: "sd",
      outputs: ["d"],
    });
    const sSq = step({
      id: `${prefix}_sq`,
      name: `${prefix}_SQ`,
      run: "sq",
      outputs: ["q"],
    });
    const sD = step({ id: `${prefix}_d`, name: `${prefix}_D`, run: "d" });
    const sM = step({
      id: `${prefix}_m`,
      name: `${prefix}_M`,
      run: "m",
      outputs: ["m"],
    });
    const sR = step({
      id: `${prefix}_r`,
      name: `${prefix}_R`,
      if: y.and(sM.outputs.m.equals("1")),
      run: "r",
      outputs: ["r"],
    });
    const sRefM = step.dependsOn(
      step.if(failure.and(sSq.outputs.q.equals("1")))(sD),
    )(sM);
    const sRefSb = step.dependsOn(step.if(x)(sRefM), step.if(w)(sD))(sSb);
    const mDeps: StepLike[] = mode === "null"
      ? [sD]
      : mode === "unguarded_first"
      ? [sD, step.if(cancelled)(sD)]
      : [step.if(cancelled)(sD), sD];
    const items: StepLike[] = [
      step.if(sRefSb.outputs.b.equals("1"))(sSa),
      step.if(sSa.outputs.a.equals("1"))(sSq),
      step.if(sR.outputs.r.equals("1"))(sSd),
      step.if(z).dependsOn(...mDeps)(sM),
      step.if(x)(sD),
      step.if(x.and(failure))(sD),
      step.if(w.and(failure))(sD),
      step.if(x.and(failure).and(sSd.outputs.d.equals("1")))(sD),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
  for (const withRef of [true, false]) {
    const prefix = `de_addextra_rev_${withRef}`;
    const sSa = step({
      id: `${prefix}_sa`,
      name: `${prefix}_SA`,
      run: "a",
      outputs: ["a"],
    });
    const sSb = step({
      id: `${prefix}_sb`,
      name: `${prefix}_SB`,
      run: "b",
      outputs: ["b"],
    });
    const sSd = step({
      id: `${prefix}_sd`,
      name: `${prefix}_SD`,
      run: "sd",
      outputs: ["d"],
    });
    const sSq = step({
      id: `${prefix}_sq`,
      name: `${prefix}_SQ`,
      run: "sq",
      outputs: ["q"],
    });
    const sD = step({ id: `${prefix}_d`, name: `${prefix}_D`, run: "d" });
    const sD2 = step({ id: `${prefix}_d2`, name: `${prefix}_D2`, run: "d2" });
    const sM = step({
      id: `${prefix}_m`,
      name: `${prefix}_M`,
      run: "m",
      outputs: ["m"],
    });
    const sR = step({
      id: `${prefix}_r`,
      name: `${prefix}_R`,
      if: y.and(sM.outputs.m.equals("1")),
      run: "r",
      outputs: ["r"],
    });
    const sRefM = withRef ? step.dependsOn(sD2)(sM) : sM;
    const sRefSb = step.dependsOn(step.if(x)(sRefM), step.if(w)(sD))(sSb);
    const items: StepLike[] = [
      step.if(sRefSb.outputs.b.equals("1"))(sSa),
      step.if(sSa.outputs.a.equals("1"))(sSq),
      step.if(sR.outputs.r.equals("1"))(sSd),
      step.if(z).dependsOn(sD, step.if(failure)(sD2))(sM),
      step.if(x)(sD),
      step.if(w.and(failure))(sD),
      step.if(x.and(failure).and(sSd.outputs.d.equals("1")))(sD),
      step.if(x)(sD2),
      step.if(z)(sD2),
      step.if(y.and(failure))(sD2),
      step.if(p)(sD2),
      step.if(p.and(failure).and(sSq.outputs.q.equals("1")))(sD2),
    ];
    // separate non-status `p` does not borrow `failure()` from `y && failure()`,
    // so `p && failure() && sSq.q` stays live on `sD2` and both variants throw
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 8. non-status wrapper-only-source edges survive alongside unguarded `null`
  //    during Phase-2 widening in either order
  for (const order of ["unguarded_first", "wrapper_first"] as const) {
    const prefix = `de_wrap_${order}`;
    const extra = step({
      id: `${prefix}_ex`,
      name: `${prefix}_EX`,
      run: "ex",
      outputs: ["ok"],
    });
    const wrapped = y.or(z)[internal.withSources](new Set([extra]));
    const c = step({ id: `${prefix}_c`, name: `${prefix}_C`, run: "c" });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      if: aStep.outputs.a.equals("1"),
      run: "u",
    });
    const aDeps: StepLike[] = order === "unguarded_first"
      ? [c, step.if(wrapped)(c)]
      : [step.if(wrapped)(c), c];
    const items: StepLike[] = [
      step.if(x).dependsOn(...aDeps)(aStep),
      step.if(w)(u),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertStringIncludes(
        out,
        "(matrix.w == '1' && (matrix.y == '1' || matrix.z == '1'))",
      );
      assertEquals(
        out.indexOf(`- name: ${prefix}_EX\n`) <
            out.indexOf(`- name: ${prefix}_C\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_A\n`) &&
          out.indexOf(`- name: ${prefix}_A\n`) <
            out.indexOf(`- name: ${prefix}_U\n`),
        true,
      );
    }
  }
});

Deno.test("mergeDepEdgeConds merges duplicate-expression sources regardless of unguarded edge order", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const q = expr("matrix.q").equals("1");
  const w = expr("matrix.w").equals("1");
  const z = expr("matrix.z").equals("1");
  const r = expr("matrix.r").equals("1");
  const failure = conditions.status.failure();

  const perms3: [number, number, number][] = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];

  // 1. multi-root `recordDepEdge` + `drainReady` Phase-2 widening: all 6 orders
  //    of [wrapped, typedTwin, unguarded] preserve `sRef` (`DEP_S`) and `EX`
  for (let pi = 0; pi < perms3.length; pi++) {
    const prefix = `mdec_multi_${pi}`;
    const extra = step({
      id: `${prefix}_ex`,
      name: `${prefix}_EX`,
      run: "ex",
      outputs: ["ok"],
    });
    const depOfS = step({
      id: `${prefix}_dep_s`,
      name: `${prefix}_DEP_S`,
      run: "dep_s",
    });
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      run: "s",
      outputs: ["v"],
    });
    const sRef = step.if(r).dependsOn(depOfS)(s);
    const untypedS = expr(`steps.${prefix}_s.outputs.v`).equals("1");
    const rawWrapped = new ExpressionValue(
      `steps.${prefix}_s.outputs.v == '1' || matrix.z == '1'`,
      extra,
    );
    const typedTwin = sRef.outputs.v.equals("1").or(z);
    const c = step({ id: `${prefix}_c`, name: `${prefix}_C`, run: "c" });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      if: aStep.outputs.a.equals("1"),
      run: "u",
    });
    const trio: StepLike[] = [
      step.if(x).dependsOn(step.if(untypedS.or(z)).if(rawWrapped)(c))(aStep),
      step.if(q).dependsOn(step.if(typedTwin)(c))(aStep),
      step.if(y).dependsOn(c)(aStep),
    ];
    const [i0, i1, i2] = perms3[pi];
    const out = stepsYaml([
      trio[i0],
      trio[i1],
      trio[i2],
      step.if(q)(c),
      step.if(w)(u),
    ]);
    assertStringIncludes(out, `- name: ${prefix}_DEP_S\n`);
    assertStringIncludes(out, `- name: ${prefix}_EX\n`);
    assertEquals(
      out.indexOf(`- name: ${prefix}_DEP_S\n`) <
          out.indexOf(`- name: ${prefix}_S\n`) &&
        out.indexOf(`- name: ${prefix}_S\n`) <
          out.indexOf(`- name: ${prefix}_C\n`) &&
        out.indexOf(`- name: ${prefix}_C\n`) <
          out.indexOf(`- name: ${prefix}_A\n`),
      true,
    );
  }

  // 2. same-root under `step.if(z)` (so `z && typedTwin` absorbs `sRef` during
  //    flattening, leaving zero `sRef` in Phase-1 `c.contexts`): all 6 orders
  //    of [wrapped, typedTwin, unguarded] still preserve `sRef` (`DEP_S`) when
  //    widened in Phase 2
  for (let pi = 0; pi < perms3.length; pi++) {
    const prefix = `mdec_same_${pi}`;
    const extra = step({
      id: `${prefix}_ex`,
      name: `${prefix}_EX`,
      run: "ex",
      outputs: ["ok"],
    });
    const depOfS = step({
      id: `${prefix}_dep_s`,
      name: `${prefix}_DEP_S`,
      run: "dep_s",
    });
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      run: "s",
      outputs: ["v"],
    });
    const sRef = step.if(r).dependsOn(depOfS)(s);
    const untypedS = expr(`steps.${prefix}_s.outputs.v`).equals("1");
    const rawWrapped = new ExpressionValue(
      `steps.${prefix}_s.outputs.v == '1' || matrix.z == '1'`,
      extra,
    );
    const typedTwin = sRef.outputs.v.equals("1").or(z);
    const c = step({ id: `${prefix}_c`, name: `${prefix}_C`, run: "c" });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      if: aStep.outputs.a.equals("1"),
      run: "u",
    });
    const depTrio: StepLike[] = [
      step.if(untypedS.or(z)).if(rawWrapped)(c),
      step.if(typedTwin)(c),
      c,
    ];
    const [i0, i1, i2] = perms3[pi];
    const out = stepsYaml([
      step.if(z).dependsOn(depTrio[i0], depTrio[i1], depTrio[i2])(aStep),
      step.if(w)(u),
    ]);
    assertStringIncludes(out, `- name: ${prefix}_DEP_S\n`);
    assertStringIncludes(out, `- name: ${prefix}_EX\n`);
    assertEquals(
      out.indexOf(`- name: ${prefix}_DEP_S\n`) <
          out.indexOf(`- name: ${prefix}_S\n`) &&
        out.indexOf(`- name: ${prefix}_S\n`) <
          out.indexOf(`- name: ${prefix}_C\n`),
      true,
    );
  }

  // 3. two individually non-surviving twins (`RawCondition` + `LogicalCondition`)
  //    whose merge attaches wrapper-only sources promote out of `shadowed` into
  //    `live` in all 6 orders with an unguarded edge
  for (let pi = 0; pi < perms3.length; pi++) {
    const prefix = `mdec_promote_${pi}`;
    const extra = step({
      id: `${prefix}_ex`,
      name: `${prefix}_EX`,
      run: "ex",
      outputs: ["ok"],
    });
    const depOfS = step({
      id: `${prefix}_dep_s`,
      name: `${prefix}_DEP_S`,
      run: "dep_s",
    });
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      run: "s",
      outputs: ["v"],
    });
    const sRef = step.if(r).dependsOn(depOfS)(s);
    const rawWrapped = new ExpressionValue(
      `steps.${prefix}_s.outputs.v == '1' || matrix.z == '1'`,
      extra,
    );
    const typedTwin = sRef.outputs.v.equals("1").or(z);
    const c = step({ id: `${prefix}_c`, name: `${prefix}_C`, run: "c" });
    const aStep = step({
      id: `${prefix}_a`,
      name: `${prefix}_A`,
      run: "a",
      outputs: ["a"],
    });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      if: aStep.outputs.a.equals("1"),
      run: "u",
    });
    const trio: StepLike[] = [
      step.if(x).dependsOn(step.if(rawWrapped)(c))(aStep),
      step.if(q).dependsOn(step.if(typedTwin)(c))(aStep),
      step.if(y).dependsOn(c)(aStep),
    ];
    const [i0, i1, i2] = perms3[pi];
    const out = stepsYaml([
      trio[i0],
      trio[i1],
      trio[i2],
      step.if(x)(c),
      step.if(q)(c),
      step.if(w)(u),
    ]);
    assertStringIncludes(out, `- name: ${prefix}_DEP_S\n`);
    assertStringIncludes(out, `- name: ${prefix}_EX\n`);
    assertEquals(
      out.indexOf(`- name: ${prefix}_DEP_S\n`) <
          out.indexOf(`- name: ${prefix}_S\n`) &&
        out.indexOf(`- name: ${prefix}_S\n`) <
          out.indexOf(`- name: ${prefix}_C\n`),
      true,
    );
  }

  // 4. `canReachInSim.addExtraDep` & `incomingEdgeSources`: merging a shadowed
  //    `typedTwin` (carrying `sSq`) with a `wrapped` twin across an unguarded
  //    `sM -> sD` edge detects the cycle in both `[sD, p1Twin]` and `[p1Twin, sD]`
  //    orders, including when flattening under `step.if(r)` absorbs `sSq` so it
  //    exists only in `depEdgeConditions.shadowed`
  for (const phase1Kind of ["wrapped", "typed_shadowed"] as const) {
    for (const depOrder of ["null_first", "twin_first"] as const) {
      for (const absorbPhase1 of [false, true]) {
        const prefix = `mdec_extra_${phase1Kind}_${depOrder}_${
          absorbPhase1 ? "abs" : "plain"
        }`;
        const extra = step({
          id: `${prefix}_ex`,
          name: `${prefix}_EX`,
          run: "ex",
          outputs: ["ok"],
        });
        const sSa = step({
          id: `${prefix}_sa`,
          name: `${prefix}_SA`,
          run: "a",
          outputs: ["a"],
        });
        const sSb = step({
          id: `${prefix}_sb`,
          name: `${prefix}_SB`,
          run: "b",
          outputs: ["b"],
        });
        const sSd = step({
          id: `${prefix}_sd`,
          name: `${prefix}_SD`,
          run: "sd",
          outputs: ["d"],
        });
        const sSq = step({
          id: `${prefix}_sq`,
          name: `${prefix}_SQ`,
          run: "sq",
          outputs: ["q"],
        });
        const sD = step({ id: `${prefix}_d`, name: `${prefix}_D`, run: "d" });
        const sM = step({
          id: `${prefix}_m`,
          name: `${prefix}_M`,
          run: "m",
          outputs: ["m"],
        });
        const sR = step({
          id: `${prefix}_r`,
          name: `${prefix}_R`,
          if: y.and(sM.outputs.m.equals("1")),
          run: "r",
          outputs: ["r"],
        });
        const untypedQ = expr(`steps.${prefix}_sq.outputs.q`).equals("1");
        const rawWrapped = new ExpressionValue(
          `steps.${prefix}_sq.outputs.q == '1' || matrix.r == '1'`,
          extra,
        );
        const wrappedRef = step.if(untypedQ.or(r)).if(rawWrapped)(sD);
        const typedRef = step.if(sSq.outputs.q.equals("1").or(r))(sD);
        const p1Twin = phase1Kind === "wrapped" ? wrappedRef : typedRef;
        const p2Twin = phase1Kind === "wrapped" ? typedRef : wrappedRef;
        const mDeps: StepLike[] = depOrder === "null_first"
          ? [sD, p1Twin]
          : [p1Twin, sD];
        const mGuard = absorbPhase1 ? r : z;
        const sRefM = step.dependsOn(p2Twin)(sM);
        const sRefSb = step.dependsOn(step.if(x)(sRefM), step.if(w)(sD))(sSb);
        const items: StepLike[] = [
          step.if(sRefSb.outputs.b.equals("1"))(sSa),
          step.if(sSa.outputs.a.equals("1"))(sSq),
          step.if(sR.outputs.r.equals("1"))(sSd),
          step.if(mGuard).dependsOn(...mDeps)(sM),
          step.if(x)(sD),
          step.if(mGuard)(sD),
          step.if(w.and(failure))(sD),
          step.if(x.and(failure).and(sSd.outputs.d.equals("1")))(sD),
        ];
        for (const list of [items, [...items].reverse()]) {
          assertThrows(
            () => stepsYaml(list),
            Error,
            "Cycle detected in step ordering",
          );
        }
      }
    }
  }

  // 5. cross-root `shadowed` pairing in `drainReady` `propagatedDirect`
  //    forwarding: `r1` (`live: [wrapped]`) and `r2` (`live: null, shadowed:
  //    { typedTwin }` carrying `e`) pair when `aOut` drains before downstream
  //    SCC `{d, b, aIn, c, e}`, delivering `w && merged` into `c.directContexts`
  //    so `directSeed` widens `e -> d` and resolves acyclically
  const k = expr("matrix.k").equals("1");
  for (const order of ["r1_first", "r2_first"] as const) {
    const prefix = `mdec_xroot_${order}`;
    const extra = step({
      id: `${prefix}_ex`,
      name: `${prefix}_EX`,
      run: "ex",
      outputs: ["ok"],
    });
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e = step({
      id: `${prefix}_e`,
      name: `${prefix}_E`,
      if: d.outputs.d.equals("1"),
      run: "e",
      outputs: ["v"],
    });
    const aIn = step({
      id: `${prefix}_ain`,
      name: `${prefix}_AIN`,
      run: "ain",
      outputs: ["a"],
    });
    const aOut = step({
      id: `${prefix}_aout`,
      name: `${prefix}_AOUT`,
      run: "aout",
      outputs: ["a"],
    });
    const r1 = step({ id: `${prefix}_r1`, name: `${prefix}_R1`, run: "r1" });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const u = step({
      id: `${prefix}_u`,
      name: `${prefix}_U`,
      if: aOut.outputs.a.equals("1"),
      run: "u",
    });
    const b = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: aIn.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: step.if(b.outputs.b.equals("1"))(d).outputs.d.equals("1"),
      run: "c",
    });
    const untypedE = expr(`steps.${prefix}_e.outputs.v`).equals("1");
    const rawWrapped = new ExpressionValue(
      `steps.${prefix}_e.outputs.v == '1' || matrix.z == '1'`,
      extra,
    );
    const wrappedRef = step.if(untypedE.or(z)).if(rawWrapped)(c);
    const typedRef = step.if(e.outputs.v.equals("1").or(z))(c);
    const r1Item = step.if(x).dependsOn(aOut.dependsOn(wrappedRef))(r1);
    const r2Item = step.if(z).dependsOn(aOut.dependsOn(c, typedRef))(r2);
    const pair: StepLike[] = order === "r1_first"
      ? [r1Item, r2Item]
      : [r2Item, r1Item];
    const items: StepLike[] = [
      step.if(w)(u),
      ...pair,
      step.if(w).dependsOn(c)(b),
      step.if(k).dependsOn(c)(aIn),
      step.if(y).dependsOn(e)(aIn),
      step.if(x.or(z).or(k))(e),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_E\n`) &&
          out.indexOf(`- name: ${prefix}_E\n`) <
            out.indexOf(`- name: ${prefix}_C\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }
});

Deno.test("restrictNeedToForwarded resolves depth-3+ split-status diamonds and paired mixed-status slices without bare always()", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const cVar = expr("matrix.c").equals("1");
  const fVar = expr("matrix.f").equals("1");
  const gVar = expr("matrix.g").equals("1");
  const k = expr("matrix.k").equals("1");
  const p = expr("matrix.p").equals("1");
  const w = expr("matrix.w").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();
  let big: Condition = expr("matrix.a0").equals("1").or(
    expr("matrix.b0").equals("1"),
  );
  for (let i = 1; i < 6; i++) {
    big = big.and(
      expr(`matrix.a${i}`).equals("1").or(expr(`matrix.b${i}`).equals("1")),
    );
  }

  // 1. depth-3 acyclic split-status diamond (`resolveByStatusBranch`)
  {
    const prefix = "rnf_fb_d3_ok";
    const abc = a.and(b).and(cVar);
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const gpRef = gp.dependsOn(
      m.dependsOn(
        step.if(a.not().and(cancelled))(s),
        step.if(a.and(b.not()).and(cancelled))(s),
        step.if(a.and(b).and(cVar.not()).and(cancelled))(s),
      ),
      step.if(abc.and(cancelled))(m.dependsOn(step.if(abc)(s))),
      step.if(k.and(cancelled))(e1),
      step.if(y)(e2),
    );
    const items: StepLike[] = [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(cancelled))(e2),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_S\n`) &&
          out.indexOf(`- name: ${prefix}_S\n`) <
            out.indexOf(`- name: ${prefix}_M\n`) &&
          out.indexOf(`- name: ${prefix}_M\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  }

  // 2. depth-5 acyclic split-status diamonds (both flat `m.predProps` and
  //    factored `m.predProps` sharing `x` with an unrelated root carrying
  //    subsumed `failure()`): `resolveByStatusBranch` partitions `nb` around
  //    `abcfg && cancelled()` in linear size and ignores the unrelated branch
  for (const factored of [false, true]) {
    const prefix = factored ? "rnf_fb_d5_fac_ok" : "rnf_fb_d5_ok";
    const abcfg = a.and(b).and(cVar).and(fVar).and(gVar);
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: dRef.outputs.d.equals("1"),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const other = step({ id: `${prefix}_o`, name: `${prefix}_O`, run: "o" });
    const gpRef = gp.dependsOn(
      m.dependsOn(
        step.if(a.not().and(cancelled))(s),
        step.if(a.and(b.not()).and(cancelled))(s),
        step.if(a.and(b).and(cVar.not()).and(cancelled))(s),
        step.if(a.and(b).and(cVar).and(fVar.not()).and(cancelled))(s),
        step.if(a.and(b).and(cVar).and(fVar).and(gVar.not()).and(cancelled))(s),
      ),
      step.if(abcfg.and(cancelled))(m.dependsOn(step.if(abcfg)(s))),
      step.if(k.and(cancelled))(e1),
      step.if(y)(e2),
    );
    const gpGuard = factored ? x.and(p) : x;
    const otherGuard = factored ? x.and(w) : w;
    const items: StepLike[] = [
      step.if(gpGuard)(gpRef),
      step.if(otherGuard).dependsOn(m, step.if(failure)(m))(other),
      step.if(gpGuard.and(k.not()).and(cancelled))(e2),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_S\n`) &&
          out.indexOf(`- name: ${prefix}_S\n`) <
            out.indexOf(`- name: ${prefix}_M\n`) &&
          out.indexOf(`- name: ${prefix}_M\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  }

  // 3. depth-1 mixed-status acyclic diamonds with an irrelevant subsumed
  //    status branch on `m`: `n.config.if` with `s.config.if`, `n.config.if`
  //    with `n -> step.if(failure)(s)`, and a single mixed `m -> n` edge
  for (
    const variant of [
      "s_cfg_failure",
      "n_edge_failure",
      "m_edge_mixed",
    ] as const
  ) {
    const prefix = `rnf_fb_mixcfg_${variant}`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const mixedCond = a.and(failure).or(a.not());
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      ...(variant === "m_edge_mixed" ? {} : { if: mixedCond }),
      run: "n",
    });
    const s = step({
      id: `${prefix}_s`,
      name: `${prefix}_S`,
      if: variant === "n_edge_failure"
        ? dRef.outputs.d.equals("1")
        : failure.and(dRef.outputs.d.equals("1")),
      run: "s",
    });
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const nRef = variant === "n_edge_failure"
      ? n.dependsOn(step.if(failure)(s))
      : n.dependsOn(s);
    const mDep = variant === "m_edge_mixed"
      ? m.dependsOn(step.if(mixedCond)(nRef))
      : m.dependsOn(nRef);
    const gpRef = gp.dependsOn(
      step.if(p)(m),
      step.if(p.and(cancelled))(m),
      mDep,
      step.if(k.and(failure))(e1),
      step.if(y)(e2),
    );
    const items: StepLike[] = [
      step.if(x)(gpRef),
      step.if(x.and(k.not()).and(failure))(e2),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`- name: ${prefix}_B\n`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_S\n`) &&
          out.indexOf(`- name: ${prefix}_S\n`) <
            out.indexOf(`- name: ${prefix}_N\n`) &&
          out.indexOf(`- name: ${prefix}_N\n`) <
            out.indexOf(`- name: ${prefix}_M\n`) &&
          out.indexOf(`- name: ${prefix}_M\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`),
        true,
      );
    }
  }

  // 4. depth-3 and depth-5 cyclic mixed-`curCfg` probes (including collapsed
  //    `m.predProps = [x || (x && abcfg && cancelled())]`) preserve `p1`'s
  //    status requirement so cycle-member spoiler `gp` cannot enter `stopNodes`
  for (const depth of [3, 5] as const) {
    const prefix = `rnf_fb_d${depth}_cyc`;
    const prod = depth === 3
      ? a.and(b).and(cVar)
      : a.and(b).and(cVar).and(fVar).and(gVar);
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const wStep = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const negDisjuncts = depth === 3
      ? [
        a.not(),
        a.and(b.not()),
        a.and(b).and(cVar.not()),
      ]
      : [
        a.not(),
        a.and(b.not()),
        a.and(b).and(cVar.not()),
        a.and(b).and(cVar).and(fVar.not()),
        a.and(b).and(cVar).and(fVar).and(gVar.not()),
      ];
    let nCfg: Condition = prod;
    for (const nd of negDisjuncts) nCfg = nCfg.or(nd.and(cancelled));
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: nCfg,
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    let p2Guard = negDisjuncts[0];
    for (let i = 1; i < negDisjuncts.length; i++) {
      p2Guard = p2Guard.or(negDisjuncts[i]);
    }
    const items: StepLike[] = depth === 3
      ? [
        step.dependsOn(step.if(x.and(prod))(m), step.if(y)(e1))(gp),
        step.if(x.and(cancelled))(e1),
        step.if(x.and(cancelled)).dependsOn(c)(wStep),
        step.if(x.and(prod).and(cancelled)).dependsOn(m.dependsOn(nRef))(p1),
        step.if(x.and(p2Guard)).dependsOn(
          m.dependsOn(
            ...negDisjuncts.map((nd) => step.if(nd.and(cancelled))(nRef)),
          ),
        )(p2),
      ]
      : [
        step.dependsOn(
          step.if(x.and(prod))(m),
          step.if(x.and(k).and(cancelled))(e1),
          step.if(y)(e2),
        )(gp),
        step.if(x.and(k.not()).and(cancelled))(e2),
        step.if(x.and(cancelled)).dependsOn(c)(wStep),
        step.if(x.and(prod).and(cancelled)).dependsOn(m.dependsOn(nRef))(p1),
        step.if(x.and(p2Guard)).dependsOn(
          m.dependsOn(
            ...negDisjuncts.map((nd) => step.if(nd.and(cancelled))(nRef)),
          ),
        )(p2),
      ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. cyclic soundness probes for paired-postNonStatus guarding and linear
  //    branch splitting: depth-4 over-cap split edges, unrelated-literal budget
  //    pressure, wrapper-only status source, non-over-cap sibling edges, and
  //    `rnf_cap_pre_synth_cyc` with an unrelated unsubsumed `curCfg` branch
  {
    // 5a. depth-4 over-cap split edges (`acfg` non-status vs `b && cancelled()`)
    const prefix = "rnf_fb_cap_d4_cyc";
    const acfg = a.and(cVar).and(fVar).and(gVar);
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(
      x.and(big).and(acfg.or(b)).and(bStep.outputs.b.equals("1")),
    )(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(
      step.if(x.and(big).and(cancelled).and(acfg.or(b)))(c),
    );
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big).and(acfg))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(cancelled).and(acfg.or(b)))(e1),
      step.if(x.and(big).and(acfg).and(cancelled)).dependsOn(
        m.dependsOn(step.if(acfg)(nRef)),
      )(p1),
      step.if(x.and(big).and(b)).dependsOn(
        m.dependsOn(step.if(b.and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  {
    // 5b. depth-2 mixed-`curCfg` cyclic probe with 8 unrelated literals on `m`
    const prefix = "rnf_fb_budget_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const other = step({ id: `${prefix}_o`, name: `${prefix}_O`, run: "o" });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const wStep = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.and(b)
        .or(a.not().and(cancelled))
        .or(a.and(b.not()).and(cancelled)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    let noise: Condition = w;
    for (let i = 0; i < 8; i++) {
      noise = noise.and(expr(`matrix.u${i}`).equals("1"));
    }
    const items: StepLike[] = [
      step.if(w).dependsOn(m, step.if(noise.and(failure))(m))(other),
      step.dependsOn(step.if(x.and(a).and(b))(m), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(cancelled)).dependsOn(c)(wStep),
      step.if(x.and(a).and(b).and(cancelled)).dependsOn(m.dependsOn(nRef))(p1),
      step.if(x.and(a.not().or(b.not()))).dependsOn(
        m.dependsOn(
          step.if(a.not().and(cancelled))(nRef),
          step.if(a.and(b.not()).and(cancelled))(nRef),
        ),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  {
    // 5c. depth-1 wrapper-only source on `p1`'s `a && cancelled()`
    const prefix = "rnf_fb_wrap_cyc";
    const aux = step({
      id: `${prefix}_aux`,
      name: `${prefix}_AUX`,
      run: "aux",
      outputs: ["v"],
    });
    const innerAC = a.and(cancelled);
    const rawNegAC = new ExpressionValue(innerAC.toExpression(), aux).not();
    const wrappedAC = innerAC.not().and(rawNegAC).not();
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const wStep = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.or(a.not().and(cancelled)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x)(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(cancelled)).dependsOn(c)(wStep),
      step.if(x.and(wrappedAC)).dependsOn(m.dependsOn(nRef))(p1),
      step.if(x.and(a.not())).dependsOn(
        m.dependsOn(step.if(a.not().and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  {
    // 5d. non-over-cap multi-branch sibling edges (`a` vs `b && cancelled()`)
    const prefix = "rnf_fb_multi_edge_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(x.and(a.or(b)).and(bStep.outputs.b.equals("1")))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x.and(cancelled).and(a.or(b)))(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(cancelled).and(a.or(b)))(e1),
      step.if(x.and(a).and(k).and(cancelled)).dependsOn(
        m.dependsOn(step.if(a)(nRef)),
      )(p1),
      step.if(x.and(b)).dependsOn(
        m.dependsOn(step.if(b.and(cancelled))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  {
    // 5e. `rnf_cap_pre_synth_cyc` with an unrelated unsubsumed `z && cancelled()`
    //     branch on `n.config.if`
    const prefix = "rnf_fb_presynth_unsub_cyc";
    const buildJob = job(`${prefix}_build`, {
      runsOn: "ubuntu-latest",
      steps: [
        step({
          id: "out",
          run: "echo ok=1 >> $GITHUB_OUTPUT",
          outputs: ["ok"],
        }),
      ],
      outputs: { ok: expr("steps.out.outputs.ok") },
    });
    const inner = k.and(failure).or(k.and(cancelled));
    const rawNeg = new ExpressionValue(inner.toExpression(), buildJob).not();
    const wrapperJobOr = inner.not().and(rawNeg).not();
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const wStep = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: k.or(z.and(cancelled)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(big).and(k))(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(k))(n),
      step.if(x.and(big).and(wrapperJobOr))(e1),
      step.if(x.and(big).and(wrapperJobOr)).dependsOn(c)(wStep),
      step.if(x.and(big).and(cancelled)).dependsOn(
        m.dependsOn(step.if(failure)(nRef), step.if(failure.not())(nRef)),
      )(p1),
      step.if(x.and(big).and(failure)).dependsOn(nRef)(p2),
    ];
    // `gp -> m -> {failure(), !failure()} -> n -> c` directly covers both
    // `failure()` and `cancelled()` (`!failure()` implies `cancelled()`), so
    // `gp` reaches `e1` and absorbs `b` on `d`
    for (const list of [items, [...items].reverse()]) {
      const out = workflow({
        name: "test",
        on: {},
        jobs: [
          buildJob,
          { id: "j", runsOn: "ubuntu-latest", steps: list },
        ],
      }).toYamlString();
      assertEquals(out.includes(`- name: ${prefix}_D\n`), true);
      assertEquals(out.includes(`- name: ${prefix}_C\n`), true);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_C\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }

  {
    // 5f. depth-1 over-cap wrapped status disjunction `(a && cancelled()) ||
    //     (!a && failure())` under `curCfg = a || (!a && failure())`
    const prefix = "rnf_fb_wrapor_cfg_cyc";
    const buildJob = job(`${prefix}_build`, {
      runsOn: "ubuntu-latest",
      steps: [
        step({
          id: "out",
          run: "echo ok=1 >> $GITHUB_OUTPUT",
          outputs: ["ok"],
        }),
      ],
      outputs: { ok: expr("steps.out.outputs.ok") },
    });
    const inner = a.and(cancelled).or(a.not().and(failure));
    const rawNeg = new ExpressionValue(inner.toExpression(), buildJob).not();
    const wrappedOr = inner.not().and(rawNeg).not();
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const wStep = step({
      id: `${prefix}_w`,
      name: `${prefix}_W`,
      if: bStep.outputs.b.equals("1"),
      run: "w",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.or(a.not().and(failure)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(big))(c));
    const m = step({ id: `${prefix}_m`, name: `${prefix}_M`, run: "m" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(big).and(a))(m), step.if(y)(e1))(gp),
      step.if(x.and(big).and(wrappedOr))(e1),
      step.if(x.and(big).and(wrappedOr)).dependsOn(c)(wStep),
      step.if(x.and(big).and(a).and(cancelled)).dependsOn(m.dependsOn(nRef))(
        p1,
      ),
      step.if(x.and(big).and(a.not())).dependsOn(
        m.dependsOn(step.if(a.not().and(failure))(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () =>
          workflow({
            name: "test",
            on: {},
            jobs: [
              buildJob,
              { id: "j", runsOn: "ubuntu-latest", steps: list },
            ],
          }).toYamlString(),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }
});

Deno.test("causalStopNodes prefers direct-status branch covers over partially overlapping status-borrowing covers", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const p = expr("matrix.p").equals("1");
  const q = expr("matrix.q").equals("1");
  const k = expr("matrix.k").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. partial-overlap cyclic probes: non-status spoiler `gp` (`x && a` or
  //    `x && a && b`) partially overlaps `p1`'s `x && z && b && cancelled()`
  //    on `x && a && z && b` without covering or being covered by `x && z && b`.
  //    Covers preserving `p1`'s direct-status slice (`{p1, p2}`) strictly
  //    dominate `{gp}` / `{gp, p2}`, including when `p1` is subsumed on `m1`
  //    (`with_p4`) or an unrelated subsumed `q && cancelled()` is present
  for (
    const variant of [
      "orig",
      "shared_p2",
      "with_p4",
      "with_irrel",
    ] as const
  ) {
    const prefix = `cc_partial_ov_${variant}_cyc`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const p4 = step({
      id: `${prefix}_p4`,
      name: `${prefix}_P4`,
      run: "p4",
      outputs: ["o"],
    });
    const hasP4 = variant === "with_p4" || variant === "with_irrel";
    const bIf = gp.outputs.gp.equals("1")
      .and(p1.outputs.o.equals("1"))
      .and(p2.outputs.o.equals("1"))
      .and(p3.outputs.o.equals("1"));
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: hasP4 ? bIf.and(p4.outputs.o.equals("1")) : bIf,
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const gpM1Cond = variant === "shared_p2" ? x.and(a).and(b) : x.and(a);
    const items: StepLike[] = [
      step.dependsOn(step.if(gpM1Cond)(m1), step.if(y)(e1))(gp),
      step.if(x.and(z).and(b))(n),
      step.if(x.and(cancelled))(e1),
      step.if(gpM1Cond)(e2),
      step.if(x.and(z).and(b))(e2),
      step.if(x.and(z).and(b.not()))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z).and(b).and(cancelled)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z).and(b.not())).dependsOn(m1.dependsOn(nRef))(p2),
      step.if(x.and(z.not().or(a.not()))).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p3),
      ...(variant === "with_p4"
        ? [
          step.if(x.and(z).and(b).and(a.not())).dependsOn(m1.dependsOn(nRef))(
            p4,
          ),
        ]
        : []),
      ...(variant === "with_irrel"
        ? [
          step.if(x.and(q))(e2),
          step.if(x.and(q))(n),
          step.dependsOn(step.if(x.and(q).and(cancelled))(m1))(p4),
        ]
        : []),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. non-regression probe: an irrelevant status-bearing spoiler `gp`
  //    (`x && p && cancelled()`, live on `m1` but subsumed on `n`) that cannot
  //    replace `p1` (`x && z`) must not bloat `{p1}` into `{p1, gp}`
  {
    const prefix = "cc_partial_ov_irrel_live_pred_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(p).and(cancelled))(m1), step.if(y)(e1))(gp),
      step.if(x.and(p))(n),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(p))(e2),
      step.if(x.and(z))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. complementary-status partial-overlap cyclic probe: `gp` sends subsumed
  //    `x && a && failure()` and `x && z && !failure()` to `m1` (so
  //    `itemDirect.postNonStatus` is empty), while `{p1, p2}` supplies `p1`'s
  //    direct-status slice `x && z && b && cancelled()` and dominates `{gp}`
  {
    const prefix = "cc_partial_ov_comp_status_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(x.and(a).and(failure))(m1),
        step.if(x.and(z).and(failure.not()))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(z).and(b))(n),
      step.if(x.and(a).and(z.not()))(n),
      step.if(x.and(cancelled))(e1),
      step.if(x.and(a))(e2),
      step.if(x.and(z).and(b))(e2),
      step.if(x.and(z).and(b.not()))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
      step.if(x.and(z).and(b).and(cancelled)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z).and(b.not())).dependsOn(m1.dependsOn(nRef))(p2),
      step.if(x.and(z.not().or(a.not()))).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
      )(p3),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. acyclic partial-overlap control: `bStep` delivers `x && cancelled()`
  //    into `c`, `other` supplies competing non-status `x && a` on `m1` (plus
  //    `e4`), `r2` owns `m2` (plus `e3`), and `gp` supplies `{z && b &&
  //    cancelled(), z && !b}` on `m1` (plus `k && cancelled()` and `z && !b`
  //    on `e1`). Pareto-dominance on `m1` drops `{other}` and keeps `{gp}` so
  //    `gp -> e1` absorbs `bStep -> d` and orders `D < C < GP < B`
  {
    const prefix = "cc_partial_ov_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const e4 = step({
      id: `${prefix}_e4`,
      name: `${prefix}_E4`,
      if: d.outputs.d.equals("1"),
      run: "e4",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const other = step({
      id: `${prefix}_o`,
      name: `${prefix}_O`,
      run: "o",
      outputs: ["o"],
    });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1").and(other.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({ id: `${prefix}_n`, name: `${prefix}_N`, run: "n" });
    const nRef = n.dependsOn(step.if(x)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const gpRef = gp.dependsOn(
      step.if(z.and(b).and(cancelled))(m1.dependsOn(nRef)),
      step.if(z.and(b.not()).and(cancelled))(m1.dependsOn(nRef)),
      step.if(k.and(cancelled))(e1),
      step.if(z.and(b.not()))(e1),
      step.if(y)(e2),
    );
    const items: StepLike[] = [
      step.if(x)(gpRef),
      step.if(x.and(a)).dependsOn(m1, e4)(other),
      step.if(x.and(z.not().or(a.not()))).dependsOn(
        m2.dependsOn(step.if(cancelled)(nRef)),
        step.if(cancelled)(e3),
      )(r2),
      step.if(x.and(z).and(b))(n),
      step.if(x.and(z).and(b))(e2),
      step.if(x.and(k.not()).and(cancelled))(e2),
      step.if(x.and(cancelled)).dependsOn(c)(bStep),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_C\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`) &&
          out.indexOf(`- name: ${prefix}_GP\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }
});

Deno.test("propsCoversWithDirectStatus allows paired mixed-status postNonStatus on pure non-status subsets without borrowing status", () => {
  setup();
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const a = expr("matrix.a").equals("1");
  const k = expr("matrix.k").equals("1");
  const q = expr("matrix.q").equals("1");
  const r = expr("matrix.r").equals("1");
  const sVar = expr("matrix.s").equals("1");
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. pure non-status subset `[x && z]` under mixed `curCfg = !a || (a &&
  //    failure())` or single mixed `m1 -> n` edge supplies its own paired
  //    non-status + unsubsumed direct status, dropping unrelated status spoiler
  //    `gp` (`q && cancelled()` or `q && failure()`)
  for (
    const variant of [
      "cfg_cancelled_spoiler",
      "edge_cancelled_spoiler",
      "cfg_failure_spoiler",
    ] as const
  ) {
    const prefix = `cc_direct_post_${variant}_cyc`;
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const mixed = a.not().or(a.and(failure));
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      ...(variant === "edge_cancelled_spoiler" ? {} : { if: mixed }),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(failure))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const gpM1 = variant === "cfg_failure_spoiler"
      ? q.and(failure)
      : q.and(cancelled);
    const m1Dep = variant === "edge_cancelled_spoiler"
      ? m1.dependsOn(step.if(mixed)(nRef))
      : m1.dependsOn(nRef);
    const items: StepLike[] = [
      step.dependsOn(step.if(gpM1)(m1), step.if(y)(e1))(gp),
      step.if(x.and(failure))(e1),
      step.if(x.and(failure)).dependsOn(c)(bStep),
      step.if(x.and(z)).dependsOn(m1Dep)(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(failure)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 2. soundness probes: when `item`'s status branch (`p1`) supplies `failure()`
  //    on `pairedPostNonStatus` (`x && z && !a`, either in full under
  //    `requireDirectStatus = true` or on a subsumed `k` slice inside `pns`),
  //    `predStatusCoversPairedPost` blocks pure `[x && z]` so non-status
  //    spoiler `gp` cannot displace `p1`
  for (const partialK of [false, true]) {
    const prefix = partialK
      ? "cc_direct_post_guard_sub_cyc"
      : "cc_direct_post_guard_full_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.not().or(a.and(failure)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(failure))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = partialK
      ? [
        step.dependsOn(
          step.if(x.and(z).and(a.not()).and(k))(m1),
          step.if(y)(e1),
        )(gp),
        step.if(x.and(failure))(e1),
        step.if(x.and(failure)).dependsOn(c)(bStep),
        step.if(x.and(z).and(a.not()).and(k).and(failure)).dependsOn(
          m1.dependsOn(nRef),
        )(p1),
        step.if(x.and(z).and(a.or(k.not()))).dependsOn(m1.dependsOn(nRef))(p3),
        step.if(x.and(z.not())).dependsOn(
          m2.dependsOn(step.if(failure)(nRef)),
        )(p2),
      ]
      : [
        step.dependsOn(step.if(x.and(z).and(a.not()))(m1), step.if(y)(e1))(gp),
        step.if(x.and(failure))(e1),
        step.if(x.and(failure)).dependsOn(c)(bStep),
        step.if(x.and(z).and(a.not()).and(failure)).dependsOn(
          m1.dependsOn(nRef),
        )(p1),
        step.if(x.and(z).and(a)).dependsOn(m1.dependsOn(nRef))(p3),
        step.if(x.and(z.not())).dependsOn(
          m2.dependsOn(step.if(failure)(nRef)),
        )(p2),
      ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 3. competing partial-overlap direct-status covers under
  //    `requireDirectStatus = true` (both live `p1` and subsumed-on-`n` `p1`
  //    with non-status `m2`): Pareto dominance drops spoiler cover `[x && k,
  //    x && a]` in favor of `[x && a, x && z && !a && failure()]`
  for (const subsumedOnN of [false, true]) {
    const prefix = subsumedOnN
      ? "cc_direct_post_pareto_subsumed_cyc"
      : "cc_direct_post_pareto_live_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const p3 = step({
      id: `${prefix}_p3`,
      name: `${prefix}_P3`,
      run: "p3",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1"))
        .and(p3.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.not().or(a.and(failure)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(failure))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(step.if(x.and(k))(m1), step.if(y)(e1))(gp),
      step.if(x.and(failure))(e1),
      step.if(x.and(failure)).dependsOn(c)(bStep),
      step.if(x.and(z).and(a.not()).and(failure)).dependsOn(
        m1.dependsOn(nRef),
      )(p1),
      step.if(x.and(a)).dependsOn(m1.dependsOn(nRef))(p3),
      subsumedOnN
        ? step.dependsOn(
          step.if(q.and(failure))(m2.dependsOn(nRef)),
          step.if(x.and(k.not().or(z.not())).and(a.not()))(m2.dependsOn(nRef)),
        )(p2)
        : step.if(q.or(x.and(k.not().or(z.not())).and(a.not()))).dependsOn(
          m2.dependsOn(step.if(failure)(nRef)),
        )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 4. per-element `safePairedPost` and post-`curCfg` `[pns]` isolation:
  //    unrelated sibling non-status branches `q && !a` or `q` in `p1` (for a
  //    non-status disjunct of `curNeed`) must not let spoiler `gp` (`q &&
  //    failure()`) contaminate `pns = x && z && !a`
  for (const wideQ of [false, true]) {
    const prefix = wideQ
      ? "cc_direct_post_sibling_wide_q_cyc"
      : "cc_direct_post_sibling_q_nota_cyc";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.not().or(a.and(failure)),
      run: "n",
    });
    const needCond = x.and(failure).or(q.and(a.not()));
    const nRef = n.dependsOn(step.if(needCond)(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const p1Cond = wideQ ? x.and(z).or(q) : x.and(z).or(q.and(a.not()));
    const items: StepLike[] = [
      step.dependsOn(step.if(q.and(failure))(m1), step.if(y)(e1))(gp),
      step.if(needCond)(e1),
      step.if(needCond).dependsOn(c)(bStep),
      step.if(p1Cond).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(failure)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 5. wrapped mixed-status unrelated spoiler `q && (r || (s && cancelled()))`
  //    (with a job-level wrapper-only source preserved through propagation and
  //    `q && cancelled()` triggering `requireDirectStatus = true`) outside
  //    `pns = x && z && !a` must not block `[x && z]`
  {
    const prefix = "cc_direct_post_wrap_mixed_spoiler_cyc";
    const auxJob = job(`${prefix}_aux`, {
      runsOn: "ubuntu-latest",
      outputs: { v: expr("'1'") },
      steps: [step({ run: "aux" })],
    });
    const inner = r.or(sVar.and(cancelled));
    const rawNeg = new ExpressionValue(inner.toExpression(), auxJob).not();
    const wrappedMixed = q.and(inner.not().and(rawNeg).not());
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const p1 = step({
      id: `${prefix}_p1`,
      name: `${prefix}_P1`,
      run: "p1",
      outputs: ["o"],
    });
    const p2 = step({
      id: `${prefix}_p2`,
      name: `${prefix}_P2`,
      run: "p2",
      outputs: ["o"],
    });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1")
        .and(p1.outputs.o.equals("1"))
        .and(p2.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.not().or(a.and(failure)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(failure))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const items: StepLike[] = [
      step.dependsOn(
        step.if(wrappedMixed)(m1),
        step.if(q.and(cancelled))(m1),
        step.if(y)(e1),
      )(gp),
      step.if(x.and(failure))(e1),
      step.if(x.and(failure)).dependsOn(c)(bStep),
      step.if(x.and(z)).dependsOn(m1.dependsOn(nRef))(p1),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(failure)(nRef)),
      )(p2),
    ];
    for (const list of [items, [...items].reverse()]) {
      assertThrows(
        () =>
          workflow({
            name: "test",
            on: {},
            jobs: [
              auxJob,
              { id: "j", runsOn: "ubuntu-latest", steps: list },
            ],
          }).toYamlString(),
        Error,
        "Cycle detected in step ordering",
      );
    }
  }

  // 6. acyclic control: `gp` supplies pure non-status `x && z` under mixed
  //    `curCfg = !a || (a && failure())` alongside `other` (`q && cancelled()`)
  //    on `m1`; `[x && z]` drops `other`, keeps `gp` in `stopNodes`, and lets
  //    `gp -> e1` absorb `bStep -> d`
  {
    const prefix = "cc_direct_post_ok";
    const d = step({
      id: `${prefix}_d`,
      name: `${prefix}_D`,
      run: "d",
      outputs: ["d"],
    });
    const e1 = step({
      id: `${prefix}_e1`,
      name: `${prefix}_E1`,
      if: d.outputs.d.equals("1"),
      run: "e1",
    });
    const e2 = step({
      id: `${prefix}_e2`,
      name: `${prefix}_E2`,
      if: d.outputs.d.equals("1"),
      run: "e2",
    });
    const e3 = step({
      id: `${prefix}_e3`,
      name: `${prefix}_E3`,
      if: d.outputs.d.equals("1"),
      run: "e3",
    });
    const gp = step({
      id: `${prefix}_gp`,
      name: `${prefix}_GP`,
      run: "gp",
      outputs: ["gp"],
    });
    const other = step({
      id: `${prefix}_o`,
      name: `${prefix}_O`,
      run: "o",
      outputs: ["o"],
    });
    const r2 = step({ id: `${prefix}_r2`, name: `${prefix}_R2`, run: "r2" });
    const bStep = step({
      id: `${prefix}_b`,
      name: `${prefix}_B`,
      if: gp.outputs.gp.equals("1").and(other.outputs.o.equals("1")),
      run: "b",
      outputs: ["b"],
    });
    const dRef = step.if(bStep.outputs.b.equals("1"))(d);
    const c = step({
      id: `${prefix}_c`,
      name: `${prefix}_C`,
      if: dRef.outputs.d.equals("1"),
      run: "c",
    });
    const n = step({
      id: `${prefix}_n`,
      name: `${prefix}_N`,
      if: a.not().or(a.and(failure)),
      run: "n",
    });
    const nRef = n.dependsOn(step.if(x.and(failure))(c));
    const m1 = step({ id: `${prefix}_m1`, name: `${prefix}_M1`, run: "m1" });
    const m2 = step({ id: `${prefix}_m2`, name: `${prefix}_M2`, run: "m2" });
    const gpRef = gp.dependsOn(
      step.if(z)(m1.dependsOn(nRef)),
      step.if(k.and(failure))(e1),
      step.if(y)(e2),
    );
    const items: StepLike[] = [
      step.if(x)(gpRef),
      step.if(q.and(cancelled)).dependsOn(m1)(other),
      step.if(x.and(z.not())).dependsOn(
        m2.dependsOn(step.if(failure)(nRef)),
        step.if(failure)(e3),
      )(r2),
      step.if(x.and(k.not()).and(failure))(e2),
      step.if(x.and(failure)).dependsOn(c)(bStep),
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes(`steps.${prefix}_b.outputs.b`), false);
      assertEquals(
        out.indexOf(`- name: ${prefix}_D\n`) <
            out.indexOf(`- name: ${prefix}_C\n`) &&
          out.indexOf(`- name: ${prefix}_C\n`) <
            out.indexOf(`- name: ${prefix}_GP\n`) &&
          out.indexOf(`- name: ${prefix}_GP\n`) <
            out.indexOf(`- name: ${prefix}_B\n`),
        true,
      );
    }
  }
});

Deno.test("separate step encounters materialize implicit success() alongside status checks and preserve status lattice", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const c = expr("matrix.c").equals("1");
  const always = conditions.status.always();
  const success = conditions.status.success();
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. isTrue() + (b && always()) stays `success() || (b && always())`
  {
    const dep = step({ name: "Dep", run: "dep" });
    const out = stepsYaml([
      step.dependsOn(dep)({ name: "A", run: "a" }),
      step.dependsOn(dep).if(b.and(always))({ name: "B", run: "b" }),
    ]);
    assertStringIncludes(
      out,
      "- name: Dep\n        if: success() || (matrix.b == '1' && always())\n        run: dep",
    );
  }

  // 2. a + (a && b && always()) factors to `a && (success() || (b && always()))`
  {
    const s = step({ name: "S", run: "s" });
    const out = stepsYaml([
      step.if(a)(s),
      step.if(a.and(b).and(always))(s),
    ]);
    assertStringIncludes(
      out,
      "- name: S\n        if: matrix.a == '1' && (success() || (matrix.b == '1' && always()))\n        run: s",
    );
  }

  // 3. a + (a && failure()) -> `a && (success() || failure())`
  {
    const s = step({ name: "S", run: "s" });
    const out = stepsYaml([
      step.if(a)(s),
      step.if(a.and(failure))(s),
    ]);
    assertStringIncludes(
      out,
      "- name: S\n        if: matrix.a == '1' && (success() || failure())\n        run: s",
    );
  }

  // 4. a + (b && failure()) -> `(success() && a) || (b && failure())`
  {
    const s = step({ name: "S", run: "s" });
    const out = stepsYaml([
      step.if(a)(s),
      step.if(b.and(failure))(s),
    ]);
    assertStringIncludes(
      out,
      "- name: S\n        if: (success() && matrix.a == '1') || (matrix.b == '1' && failure())\n        run: s",
    );
  }

  // 5. a + !a + failure() -> `success() || failure()` (never widens to always())
  {
    const s = step({ name: "S", run: "s" });
    const out = stepsYaml([
      step.if(a)(s),
      step.if(a.not())(s),
      step.if(failure)(s),
    ]);
    assertStringIncludes(
      out,
      "- name: S\n        if: success() || failure()\n        run: s",
    );
  }

  // 6. 3-bit status lattice subsumption: `always() && a` dominates `a`,
  //    `!cancelled() && a` dominates `success() && a`
  {
    const s1 = step({ name: "S1", run: "s1" });
    const out1 = stepsYaml([
      step.if(a)(s1),
      step.if(always.and(a))(s1),
    ]);
    assertStringIncludes(
      out1,
      "- name: S1\n        if: always() && matrix.a == '1'\n        run: s1",
    );

    const s2 = step({ name: "S2", run: "s2" });
    const out2 = stepsYaml([
      step.if(a.and(success))(s2),
      step.if(a.and(cancelled.not()))(s2),
    ]);
    assertStringIncludes(
      out2,
      "- name: S2\n        if: matrix.a == '1' && !cancelled()\n        run: s2",
    );
  }

  // 7. step with status check in config.if does not inject contradictory success()
  {
    const onFail = step({ name: "OnFail", if: failure, run: "fail" });
    const out = stepsYaml([
      step.if(a)(onFail),
      step.if(b.and(always))(onFail),
    ]);
    assertEquals(out.includes("success()"), false);
    assertStringIncludes(
      out,
      "- name: OnFail\n        if: (matrix.a == '1' || (matrix.b == '1' && always())) && failure()\n        run: fail",
    );
  }

  // 8. single user-written mixed-status expression is preserved verbatim
  {
    const s = step({ name: "S", run: "s" });
    const out = stepsYaml([step.if(a.or(b.and(failure)))(s)]);
    assertEquals(out.includes("success()"), false);
    assertStringIncludes(
      out,
      "- name: S\n        if: matrix.a == '1' || (matrix.b == '1' && failure())\n        run: s",
    );
  }

  // 9. status-bearing dependsOn edgeCond combines with non-status caller without
  //    injecting contradictory success()
  {
    const dep = step({ name: "Dep", run: "dep" });
    const out = stepsYaml([
      step.if(a).dependsOn(step.if(failure)(dep))({ name: "Main", run: "m" }),
    ]);
    assertStringIncludes(
      out,
      "- name: Dep\n        if: matrix.a == '1' && failure()\n        run: dep",
    );
  }

  // 10. nested-OR pruning simplifies `A || (B && (A || C))` -> `A || (B && C)`
  //     (including `success() || (b && (success() || (c && always())))`) without
  //     dropping the only status check or wrapper-only sources
  {
    const dep = step({ name: "Dep", run: "dep" });
    const group = step.dependsOn(dep)(
      { name: "Build", run: "build" },
      step.if(c.and(always))({ name: "StartupOrder", run: "startup" }),
    );
    const out = stepsYaml([
      step.if(a)(
        step.dependsOn(dep)({ name: "Check", run: "check" }),
        step.if(b)(group),
      ),
    ]);
    assertStringIncludes(
      out,
      "- name: Dep\n        if: matrix.a == '1' && (success() || (matrix.b == '1' && matrix.c == '1' && always()))\n        run: dep",
    );

    // does not drop the only status check inside a nested OR
    const sKeep = step({ name: "SKeep", run: "s" });
    const keepOut = stepsYaml([
      step.if(a.or(b.and(a.and(failure).or(c))))(sKeep),
      step.if(a.or(b.and(a.and(failure).or(c))))(sKeep),
    ]);
    assertStringIncludes(keepOut, "failure()");

    // preserves wrapper-only job source on a nested OR disjunct
    const js = step({
      id: "no_js",
      run: "echo ok=1 >> $GITHUB_OUTPUT",
      outputs: ["ok"],
    });
    const jSrc = job("no_j_src", {
      runsOn: "ubuntu-latest",
      steps: [js],
      outputs: { ok: js.outputs.ok },
    });
    const wrappedSuccess = success.not().and(
      new ExpressionValue(success.toExpression(), jSrc).not(),
    ).not();
    const sWrap = step({ name: "SWrap", run: "s" });
    const wrapOut = workflow({
      name: "test",
      on: {},
      jobs: [
        jSrc,
        job("j", {
          runsOn: "ubuntu-latest",
          steps: [
            step.if(success)(sWrap),
            step.if(b.and(wrappedSuccess.or(c.and(always))))(sWrap),
          ],
        }),
      ],
    }).toYamlString();
    assertStringIncludes(wrapOut, "needs:\n      - no_j_src");
  }

  // 11. 3-bit status lattice OR-cover absorbs `((success() && a) || (b && failure())) && cyc.v`
  {
    const s = step({ id: "lat_s", name: "LatS", run: "s", outputs: ["s"] });
    const cyc = step({
      id: "lat_cyc",
      name: "LatCyc",
      if: s.outputs.s.equals("1"),
      run: "cyc",
      outputs: ["v"],
    });
    const out = stepsYaml([
      step.if(always.and(a))(s),
      step.if(b.and(failure))(s),
      step.if(
        success.and(a).or(b.and(failure)).and(cyc.outputs.v.equals("1")),
      )(s),
    ]);
    assertEquals(out.includes("- name: LatCyc\n"), false);
    assertEquals(out.includes("steps.lat_cyc.outputs.v"), false);
  }
});

Deno.test("unconditional leaves vs unconditional dependsOn encounters unify isTrue() with unguarded steps", () => {
  setup();
  const a = expr("matrix.a").equals("1");
  const b = expr("matrix.b").equals("1");
  const always = conditions.status.always();
  const failure = conditions.status.failure();
  const cancelled = conditions.status.cancelled();

  // 1. direct unconditional leaf (unguarded or isTrue()) blocks dependsOn and
  //    condition-source status propagation in both declaration orders
  for (
    const makeLeaf of [
      (s: Step<string>): StepLike => s,
      (s: Step<string>): StepLike => step.if(conditions.isTrue())(s),
    ]
  ) {
    const dep = step({ id: "h2_dep", name: "Dep", run: "dep", outputs: ["v"] });
    const depCaller = step.dependsOn(dep).if(b.and(always))({
      name: "Caller",
      run: "call",
    });
    const condCaller = step.if(failure)({
      name: "CondCaller",
      if: dep.outputs.v.equals("1"),
      run: "cond",
    });
    for (
      const list of [
        [makeLeaf(dep), depCaller, condCaller],
        [depCaller, condCaller, makeLeaf(dep)],
      ]
    ) {
      const out = stepsYaml(list);
      assertStringIncludes(
        out,
        "- name: Dep\n        id: h2_dep\n        run: dep",
      );
    }
  }

  // 2. direct unconditional leaf (unguarded or isTrue()) paired with a direct
  //    status-check leaf preserves the direct status check as `success() || failure()`
  //    while still blocking dependsOn status propagation
  for (
    const makeLeaf of [
      (s: Step<string>): StepLike => s,
      (s: Step<string>): StepLike => step.if(conditions.isTrue())(s),
    ]
  ) {
    const shared = step({ name: "Shared", run: "shared" });
    const depCaller = step.dependsOn(shared).if(b.and(always))({
      name: "DepCaller",
      run: "dep",
    });
    const outFwd = stepsYaml([
      makeLeaf(shared),
      step.if(failure)(shared),
      depCaller,
    ]);
    assertStringIncludes(
      outFwd,
      "- name: Shared\n        if: success() || failure()\n        run: shared",
    );
    const outRev = stepsYaml([
      step.if(failure)(shared),
      makeLeaf(shared),
      depCaller,
    ]);
    assertStringIncludes(
      outRev,
      "- name: Shared\n        if: success() || failure()\n        run: shared",
    );
  }

  // 3. unconditional dependsOn encounters (unguarded or isTrue(), grouped or
  //    separate) preserve sibling status checks via `success() || ...` and omit
  //    `if:` when no sibling carries a status check
  for (
    const buildItems of [
      (dep: Step<string>) => [
        step.dependsOn(dep)(
          { name: "Build", run: "build" },
          step.if(b.and(always))({ name: "Post", run: "post" }),
        ),
      ],
      (dep: Step<string>) => [
        step.if(conditions.isTrue()).dependsOn(dep)(
          { name: "Build", run: "build" },
          step.if(b.and(always))({ name: "Post", run: "post" }),
        ),
      ],
      (dep: Step<string>) => [
        step.dependsOn(dep)({ name: "Build", run: "build" }),
        step.dependsOn(dep).if(b.and(always))({ name: "Post", run: "post" }),
      ],
      (dep: Step<string>) => [
        step.dependsOn(dep).if(b.and(always))({ name: "Post", run: "post" }),
        step.if(conditions.isTrue()).dependsOn(dep)({
          name: "Build",
          run: "build",
        }),
      ],
    ]
  ) {
    const dep = step({ name: "Dep", run: "dep" });
    const out = stepsYaml(buildItems(dep));
    assertEquals(
      out.includes(
        "- name: Dep\n        if: success() || (matrix.b == '1' && always())\n        run: dep",
      ) ||
        out.includes(
          "- name: Dep\n        if: (matrix.b == '1' && always()) || success()\n        run: dep",
        ),
      true,
    );
  }

  // non-status unconditional dependsOn omits `if:` on dep
  {
    const dep = step({ name: "Dep", run: "dep" });
    const out = stepsYaml([
      step.if(conditions.isTrue()).dependsOn(dep)({ name: "A", run: "a" }),
      step.if(b).dependsOn(dep)({ name: "B", run: "b" }),
    ]);
    assertStringIncludes(out, "- name: Dep\n        run: dep");
  }

  // 4. direct unconditional leaf paired with a direct status-check leaf blocks
  //    dependsOn status-bearing step sources (no false cycle) while keeping
  //    genuine direct status-leaf cycles detected
  {
    const s = step({ id: "ul_s", name: "UL_S", run: "s", outputs: ["s"] });
    const depB = step({
      id: "ul_b",
      name: "UL_B",
      if: s.outputs.s.equals("1"),
      run: "b",
      outputs: ["v"],
    });
    const caller = step({ name: "UL_A", run: "a" });
    const items: StepLike[] = [
      s,
      step.if(cancelled)(s),
      step.dependsOn(step.if(failure.and(depB.outputs.v.equals("1")))(s))(
        caller,
      ),
      depB,
    ];
    for (const list of [items, [...items].reverse()]) {
      const out = stepsYaml(list);
      assertEquals(out.includes("steps.ul_b.outputs.v"), false);
      assertStringIncludes(
        out,
        "- name: UL_S\n        id: ul_s\n        if: success() || cancelled()\n        run: s",
      );
      assertEquals(
        out.indexOf("- name: UL_S\n") < out.indexOf("- name: UL_B\n"),
        true,
      );
    }

    // genuine cycle when the status-bearing step source is itself a direct leaf
    // in either declaration order (including under multiple composite roots)
    const s2 = step({ id: "ul2_s", name: "UL2_S", run: "s", outputs: ["s"] });
    const depB2 = step({
      id: "ul2_b",
      name: "UL2_B",
      if: s2.outputs.s.equals("1"),
      run: "b",
      outputs: ["v"],
    });
    const directCycleItems: StepLike[] = [
      s2,
      step.if(failure.and(depB2.outputs.v.equals("1")))(s2),
      depB2,
    ];
    for (const list of [directCycleItems, [...directCycleItems].reverse()]) {
      assertThrows(
        () => stepsYaml(list),
        Error,
        "Cycle detected in step ordering",
      );
    }

    // multiple unconditional composite roots retain `fromLeaf` across rebuilds
    const s3 = step({ id: "ul3_s", name: "UL3_S", run: "s", outputs: ["s"] });
    const depB3 = step({
      id: "ul3_b",
      name: "UL3_B",
      if: s3.outputs.s.equals("1"),
      run: "b",
      outputs: ["v"],
    });
    const g1 = step(s3, { name: "UL3_G1", run: "g1" });
    const g2 = step(s3, { name: "UL3_G2", run: "g2" });
    const c3 = step({ name: "UL3_C", run: "c" });
    const multiRootOut = stepsYaml([
      g1,
      g2,
      step.if(cancelled)(s3),
      step.dependsOn(step.if(failure.and(depB3.outputs.v.equals("1")))(s3))(c3),
      depB3,
    ]);
    assertEquals(multiRootOut.includes("steps.ul3_b.outputs.v"), false);
    assertStringIncludes(
      multiRootOut,
      "- name: UL3_S\n        id: ul3_s\n        if: success() || cancelled()\n        run: s",
    );
  }

  // 5. absorption donor merging checks status-mask subsumption before copying
  //    StepRef sources onto surviving status branches
  {
    const extra = step({ name: "Extra", run: "extra" });
    const s = step({ id: "ms_s", name: "MS_S", run: "s", outputs: ["v"] });
    const sRef = s.dependsOn(extra);
    const target = step({ name: "MS_Target", run: "t" });
    const x = expr("matrix.x").equals("1");
    const out = stepsYaml([
      step.if(failure.and(s.outputs.v.equals("1")))(target),
      step.if(x)(target),
      step.if(x.and(sRef.outputs.v.equals("1")))(target),
    ]);
    assertEquals(out.includes("- name: Extra\n"), false);
  }

  // 6. simplifyContextAndConfigIf preserves &&-level wrapper-only job sources
  //    even when ctx orders the same terms differently
  {
    const jSrc = job("j_wrap_cfg_src", {
      runsOn: "ubuntu-latest",
      steps: [step({ id: "o", run: "echo 1", outputs: ["o"] })],
      outputs: { o: expr("steps.o.outputs.o") },
    });
    const y = expr("matrix.y").equals("1");
    const x = expr("matrix.x").equals("1");
    const wrapped = a.and(y).not().and(
      new ExpressionValue(a.and(y).toExpression(), jSrc).not(),
    ).not();
    const s = step({
      name: "WrapCfgS",
      if: wrapped.or(b.and(failure)),
      run: "s",
    });
    const out = workflow({
      name: "test",
      on: {},
      jobs: [
        jSrc,
        {
          id: "j",
          runsOn: "ubuntu-latest",
          steps: [
            step.if(y.and(a))(s),
            step.if(y.and(a).and(x).and(always))(s),
          ],
        },
      ],
    }).toYamlString();
    assertStringIncludes(out, "needs:\n      - j_wrap_cfg_src\n");
  }

  // 7. coversCondition requires STATUS_ALL (not STATUS_SUCCESS) for a bare
  //    non-status disjunct inside a mixed-status need, and Phase-2 forwarding
  //    does not synthesize phantom always() from mixed tautology + failure()
  {
    const c = step({ id: "ms_c", name: "MS_C", run: "c", outputs: ["c"] });
    const d = step({ id: "ms_d", name: "MS_D", run: "d", outputs: ["d"] });
    const mixedNeed = a.or(b.and(failure));
    const dRef = step.if(c.outputs.c.equals("1"))(d);
    const consumer = step({
      id: "ms_cons",
      name: "MS_Cons",
      if: dRef.outputs.d.equals("1"),
      run: "cons",
    });
    const holder = step({
      id: "ms_hold",
      name: "MS_Hold",
      if: d.outputs.d.equals("1"),
      run: "hold",
    });
    // separate `a` and `b && failure()` encounters evaluate as
    // `(success() && a) || (b && failure())`, which does not cover `mixedNeed`
    // on `failure() && a && !b` or `cancelled() && a`
    assertThrows(
      () =>
        stepsYaml([
          step.if(a)(holder),
          step.if(b.and(failure))(holder),
          step.if(mixedNeed).dependsOn(consumer)(c),
        ]),
      Error,
      "Cycle detected in step ordering",
    );
    // explicit `always() && a` + `b && failure()` covers `mixedNeed` cleanly
    const coveredOut = stepsYaml([
      step.if(a.and(always))(holder),
      step.if(b.and(failure))(holder),
      step.if(mixedNeed).dependsOn(consumer)(c),
    ]);
    assertEquals(coveredOut.includes("steps.ms_c.outputs.c"), false);
    assertEquals(
      coveredOut.indexOf("- name: MS_D\n") <
          coveredOut.indexOf("- name: MS_Cons\n") &&
        coveredOut.indexOf("- name: MS_Cons\n") <
          coveredOut.indexOf("- name: MS_C\n"),
      true,
    );

    // Phase-2 forwarded `[a, !a, b && failure()]` stays `success() || (b && failure())`
    // rather than collapsing to `always()` and falsely absorbing `cancelled() && cyc.v`
    const pA = step({ id: "pf_a", name: "PF_A", run: "a", outputs: ["a"] });
    const pB = step({
      id: "pf_b",
      name: "PF_B",
      if: pA.outputs.a.equals("1"),
      run: "b",
      outputs: ["b"],
    });
    const pMid = step({ id: "pf_mid", name: "PF_Mid", run: "m" });
    assertThrows(
      () =>
        stepsYaml([
          step.if(a).dependsOn(pA)(pMid),
          step.if(a.not()).dependsOn(pA)(pMid),
          step.if(b.and(failure)).dependsOn(pA)(pMid),
          step.if(cancelled.and(pB.outputs.b.equals("1")))(pA),
          pB,
        ]),
      Error,
      "Cycle detected in step ordering",
    );
  }
});
