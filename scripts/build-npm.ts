import { build, emptyDir } from "@deno/dnt";

const version = Deno.args[0] || "0.0.0";

await emptyDir("./npm");

await build({
  entryPoints: [
    "./src/mod.ts",
    { kind: "bin", name: "gagen", path: "./src/bin.ts" },
  ],
  outDir: "./npm",
  typeCheck: false,
  scriptModule: false,
  shims: {
    deno: "dev",
  },
  package: {
    name: "gagen",
    version,
    description:
      "Generate complex GitHub Actions YAML files using a declarative API.",
    license: "MIT",
    repository: {
      type: "git",
      url: "git+https://github.com/dsherret/gagen.git",
    },
    bugs: {
      url: "https://github.com/dsherret/gagen/issues",
    },
  },
  postBuild() {
    Deno.copyFileSync("LICENSE", "npm/LICENSE");
    Deno.writeTextFileSync(
      "npm/README.md",
      Deno.readTextFileSync("README.md").replaceAll(
        "jsr:@david/gagen@<version>",
        "gagen",
      ).replaceAll(
        "jsr:@david/gagen",
        "gagen",
      ),
    );
  },
});

// verify the emitted modules import cleanly when process.argv[1] is undefined
// (e.g. `node -e`, stdin, or REPL)
const check = new Deno.Command("node", {
  args: [
    "--input-type=module",
    "-e",
    "import './npm/esm/mod.js'; import './npm/esm/cli.js';",
  ],
  stdout: "inherit",
  stderr: "inherit",
}).outputSync();
if (!check.success) {
  throw new Error("Node eval smoke check failed for built npm package.");
}
