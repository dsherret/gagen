import { assertEquals, assertThrows } from "@std/assert";
import {
  action,
  type ExtractMatrixKeys,
  job,
  type MatrixWithExprs,
  step,
  type WithInputExprs,
  workflow,
  type WorkflowCallInputs,
} from "./mod.ts";
import { resetStepCounter } from "./step.ts";

Deno.test("workflow.defineDispatchInputs serializes the inputs and exposes their expressions", () => {
  resetStepCounter();
  const inputs = workflow.defineDispatchInputs({
    countries: {
      description: "Pipe-separated country codes",
      required: false,
      default: "UK|TR|IT",
      type: "string",
    },
    level: {
      type: "choice",
      options: ["info", "debug"],
      default: "info",
    },
    target: { type: "environment" },
  });
  const wf = workflow({
    name: "ci",
    on: { workflow_dispatch: { inputs } },
    jobs: [{
      id: "a",
      runsOn: "ubuntu-latest",
      env: { COUNTRIES: inputs.countries },
      steps: [step({
        if: inputs.level.equals("debug"),
        run: `deploy ${inputs.target}`,
      })],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: ci
on:
  workflow_dispatch:
    inputs:
      countries:
        description: Pipe-separated country codes
        required: false
        default: UK|TR|IT
        type: string
      level:
        type: choice
        options:
          - info
          - debug
        default: info
      target:
        type: environment
jobs:
  a:
    runs-on: ubuntu-latest
    env:
      COUNTRIES: '\${{ inputs.countries }}'
    steps:
      - if: inputs.level == 'debug'
        run: 'deploy \${{ inputs.target }}'
`,
  );
});

Deno.test("workflow.defineCallInputs serializes the inputs and exposes their expressions", () => {
  resetStepCounter();
  const inputs = workflow.defineCallInputs({
    version: { type: "string", required: true },
    dry: { type: "boolean", default: false },
  });
  const wf = workflow({
    name: "release",
    on: { workflow_call: { inputs } },
    jobs: [{
      id: "a",
      runsOn: "ubuntu-latest",
      steps: [step({ if: inputs.dry.not(), run: `release ${inputs.version}` })],
    }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: release
on:
  workflow_call:
    inputs:
      version:
        type: string
        required: true
      dry:
        type: boolean
        default: false
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - if: '!(inputs.dry)'
        run: 'release \${{ inputs.version }}'
`,
  );
});

Deno.test("workflow triggers reject inputs defined for something else", () => {
  const actionInputs = action.defineInputs({ name: { description: "Name" } });
  const dispatchInputs = workflow.defineDispatchInputs({
    name: { type: "string" },
  });
  const callInputs = workflow.defineCallInputs({ name: { type: "string" } });
  const toYaml = (on: Parameters<typeof workflow>[0]["on"]) =>
    workflow({ name: "ci", on, jobs: [] }).toYamlString();

  assertThrows(
    // @ts-expect-error composite action inputs are not workflow inputs
    () => toYaml({ workflow_dispatch: { inputs: actionInputs } }),
    Error,
    "on.workflow_dispatch.inputs received composite action inputs. Use workflow.defineDispatchInputs() or pass a plain input definition object.",
  );
  assertThrows(
    // @ts-expect-error composite action inputs are not workflow inputs
    () => toYaml({ workflow_call: { inputs: actionInputs } }),
    Error,
    "on.workflow_call.inputs received composite action inputs. Use workflow.defineCallInputs() or pass a plain input definition object.",
  );
  assertThrows(
    // @ts-expect-error workflow_dispatch inputs are not workflow_call inputs
    () => toYaml({ workflow_call: { inputs: dispatchInputs } }),
    Error,
    "on.workflow_call.inputs received workflow_dispatch inputs.",
  );
  assertThrows(
    // @ts-expect-error workflow_call inputs are not workflow_dispatch inputs
    () => toYaml({ workflow_dispatch: { inputs: callInputs } }),
    Error,
    "on.workflow_dispatch.inputs received workflow_call inputs.",
  );
  assertThrows(
    () => toYaml({ toString: { inputs: actionInputs } }),
    Error,
    "on.toString.inputs received composite action inputs. Pass a plain input definition object.",
  );
});

Deno.test("action rejects the inputs of a workflow trigger", () => {
  const inputs = workflow.defineDispatchInputs({ name: { type: "string" } });
  assertThrows(
    () =>
      action({
        name: "a",
        description: "d",
        // @ts-expect-error workflow inputs are not composite action inputs
        inputs,
        steps: [step({ run: "x" })],
      }).toYamlString(),
    Error,
    "The inputs of a composite action received workflow_dispatch inputs. Use action.defineInputs().",
  );
});

Deno.test("workflow input helpers reject an input that shadows a member", () => {
  assertThrows(
    () => workflow.defineDispatchInputs({ constructor: { type: "string" } }),
    Error,
    'Input "constructor" conflicts with a member of WorkflowDispatchInputs',
  );
  assertThrows(
    () => workflow.defineCallInputs({ constructor: { type: "string" } }),
    Error,
    'Input "constructor" conflicts with a member of WorkflowCallInputs',
  );
});

Deno.test("inputs with non-identifier names use bracket index notation", () => {
  const inputs = action.defineInputs({
    "my input": { description: "contains space" },
    "node.version": { description: "contains dot" },
    "it's": { description: "contains quote" },
    "dprint-version": { description: "valid hyphenated identifier" },
  });
  assertEquals(inputs["my input"].expression, "inputs['my input']");
  assertEquals(inputs["node.version"].expression, "inputs['node.version']");
  assertEquals(inputs["it's"].expression, "inputs['it''s']");
  assertEquals(inputs["dprint-version"].expression, "inputs.dprint-version");
});

Deno.test("workflow_dispatch and workflow_call omit explicitly undefined optional fields", () => {
  resetStepCounter();
  const dispatchInputs = workflow.defineDispatchInputs({
    env: {
      type: "string",
      description: undefined,
      required: undefined,
      default: undefined,
    },
  });
  const callInputs = workflow.defineCallInputs({
    version: {
      type: "string",
      description: undefined,
      required: true,
      default: undefined,
    },
  });

  const wf = workflow({
    name: "reusable",
    on: {
      workflow_dispatch: { inputs: dispatchInputs },
      workflow_call: {
        inputs: callInputs,
        outputs: {
          out: { description: undefined, value: "${{ jobs.a.outputs.x }}" },
        },
        secrets: {
          token: { description: undefined, required: true },
        },
      },
    },
    jobs: [{ id: "a", runsOn: "ubuntu-latest", steps: [step({ run: "hi" })] }],
  });

  assertEquals(
    wf.toYamlString(),
    `name: reusable
on:
  workflow_dispatch:
    inputs:
      env:
        type: string
  workflow_call:
    inputs:
      version:
        type: string
        required: true
    outputs:
      out:
        value: '\${{ jobs.a.outputs.x }}'
    secrets:
      token:
        required: true
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: hi
`,
  );

  // plain object inputs also omit undefined fields
  const plainWf = workflow({
    name: "plain",
    on: {
      workflow_dispatch: {
        inputs: {
          flag: { type: "boolean", description: undefined, default: true },
        },
      },
    },
    jobs: [{ id: "a", runsOn: "ubuntu-latest", steps: [step({ run: "hi" })] }],
  });
  assertEquals(
    plainWf.toYamlString(),
    `name: plain
on:
  workflow_dispatch:
    inputs:
      flag:
        type: boolean
        default: true
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: hi
`,
  );
});

Deno.test("public helper types are re-exported from mod.ts", () => {
  const inputs: WithInputExprs<WorkflowCallInputs<"version">, "version"> =
    workflow.defineCallInputs({ version: { type: "string" } });
  const matrixDef = {
    os: ["ubuntu-latest"],
    include: [{ os: "ubuntu-latest", arch: "x64" }],
  } as const;
  const matrix: MatrixWithExprs<ExtractMatrixKeys<typeof matrixDef>> = job
    .defineMatrix(matrixDef);

  assertEquals(inputs.version.expression, "inputs.version");
  assertEquals(matrix.os.expression, "matrix.os");
  assertEquals(matrix.arch.expression, "matrix.arch");
});

Deno.test("input serializers preserve __proto__ properties without prototype mutation", () => {
  const dispatchDefs: Record<string, { type: "string"; [k: string]: unknown }> =
    {
      env: { type: "string", ["__proto__"]: "extra" },
    };
  const dispatchInputs = workflow.defineDispatchInputs(dispatchDefs);
  Object.defineProperty(dispatchDefs, "__proto__", {
    value: { type: "string" },
    enumerable: true,
  });
  const wfYaml = workflow({
    name: "ci",
    on: { workflow_dispatch: { inputs: dispatchInputs } },
    jobs: [],
  }).toYamlString();
  assertEquals(
    wfYaml,
    `name: ci
on:
  workflow_dispatch:
    inputs:
      env:
        type: string
        __proto__: extra
      __proto__:
        type: string
jobs: {}
`,
  );

  const actionDefs: Record<string, { description: string }> = {
    ver: { description: "Version" },
  };
  const actionInputs = action.defineInputs(actionDefs);
  Object.defineProperty(actionDefs, "__proto__", {
    value: { description: "Proto" },
    enumerable: true,
  });
  const actionYaml = action({
    name: "a",
    description: "d",
    inputs: actionInputs,
    steps: [step({ shell: "bash", run: "echo ok" })],
  }).toYamlString();
  assertEquals(
    actionYaml.includes("  __proto__:\n    description: Proto\n"),
    true,
  );
});
