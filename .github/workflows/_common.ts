import { step, type StepLike } from "../../src/mod.ts";

export const checkout = step({ uses: "actions/checkout@v7" });

export const setupDeno = step({
  uses: "denoland/setup-deno@v2",
  with: { "deno-version": "v2.x" },
});

export function setupNode(options?: { registryUrl?: string }) {
  return step({
    uses: "actions/setup-node@v7",
    with: {
      "node-version": "24.x",
      ...(options?.registryUrl != null
        ? { "registry-url": options.registryUrl }
        : {}),
    },
  });
}

export const checkSteps: StepLike[] = [
  checkout,
  setupDeno,
  step.parallel(
    { name: "fmt", run: "deno fmt --check" },
    { name: "lint", run: "deno lint" },
    { name: "check", run: "deno check ." },
  ),
  { name: "test", run: "deno test -A" },
  { name: "lint ci", run: "deno run -A ./src/cli.ts --lint" },
];
