import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";
import { collectActionVersions, pullVersionsInSource } from "./pin.ts";
import { assertKnownFlags } from "./write.ts";

const SCRIPT_EXTENSIONS = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"];
const YAML_EXTENSIONS = [".yml", ".yaml"];

/**
 * Runs a command, either capturing its stdout or letting it write to the
 * terminal, and gets undefined when the command is not installed.
 */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { cwd: string; captureOutput: boolean },
) => { status: number; stdout: string } | undefined;

export async function runCli(runCommand: CommandRunner = runCommandSync) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(helpText());
    return;
  }
  assertKnownFlags(args);

  const { workflowsDir, actionsDir } = findGithubDirs();

  if (!workflowsDir && !actionsDir) {
    console.error("No .github/workflows or .github/actions directory found.");
    process.exit(1);
  }

  if (args.includes("--pull-versions")) {
    pullVersions([workflowsDir, actionsDir].filter((dir) => dir !== undefined));
    return;
  }

  const workflows = workflowsDir ? findScriptFiles(workflowsDir) : [];
  const actions = actionsDir ? findScriptFiles(actionsDir) : [];

  if (!workflows.length && !actions.length) {
    console.error(
      "No script files found in .github/workflows or .github/actions",
    );
    process.exit(1);
  }

  if (!await writeOrLint([...workflows, ...actions], args)) {
    console.error(
      "No script files in .github/workflows and .github/actions use writeOrLint — nothing to do.",
    );
    process.exit(1);
  }

  if (workflowsDir) {
    runActionsLock(workflowsDir, args.includes("--lint"), runCommand);
  }
}

/**
 * Updates the workflow lockfile (`.github/workflows/actions.lock`), when
 * there is one, with `gh actions-lock`, or verifies it with
 * `gh actions-lock --verify` when linting. This is skipped with a warning
 * when the gh cli or its actions-lock extension isn't installed.
 */
function runActionsLock(
  workflowsDir: string,
  isLinting: boolean,
  runCommand: CommandRunner,
) {
  if (!fs.existsSync(join(workflowsDir, "actions.lock"))) return;
  const repoRoot = dirname(dirname(workflowsDir));
  const lockfileName = ".github/workflows/actions.lock";
  const ghArgs = isLinting ? ["actions-lock", "--verify"] : ["actions-lock"];
  const ghCommand = `gh ${ghArgs.join(" ")}`;
  const action = isLinting ? "verifying" : "updating";

  const extensions = runCommand("gh", ["extension", "list"], {
    cwd: repoRoot,
    captureOutput: true,
  });
  if (extensions == null) {
    warn(
      `not ${action} ${lockfileName} because the gh cli is not installed. Install it from https://cli.github.com, then run \`gh extension install github/gh-actions-lock\`.`,
    );
    return;
  }
  if (!hasActionsLockExtension(extensions.stdout)) {
    warn(
      `not ${action} ${lockfileName} because the gh actions-lock extension is not installed. Install it with \`gh extension install github/gh-actions-lock\`.`,
    );
    return;
  }

  const label = isLinting ? "Verifying" : "Updating";
  const color = isLinting ? "\x1b[36m" : "\x1b[32m";
  console.error(
    `${color}${label}\x1b[0m ${lockfileName} by running \`${ghCommand}\``,
  );
  const result = runCommand("gh", ghArgs, {
    cwd: repoRoot,
    captureOutput: false,
  });
  if (result == null || result.status !== 0) {
    console.error(
      isLinting
        ? `Error: \`${ghCommand}\` failed for ${lockfileName}. Run without --lint to update it.`
        : `Error: \`${ghCommand}\` failed to update ${lockfileName}.`,
    );
    process.exit(1);
  }
}

function pullVersions(dirs: string[]) {
  const yamlContents = findGeneratedYamlFiles(dirs).map((f) =>
    fs.readFileSync(f, "utf8")
  );
  const { versions, conflicts } = collectActionVersions(yamlContents);

  for (const [action, refs] of conflicts) {
    console.error(
      `\x1b[33mwarning\x1b[0m ${action}: conflicting versions stored in YAML files ${
        refs.join(", ")
      } — skipping`,
    );
  }

  if (versions.size === 0) {
    if (conflicts.size === 0) {
      console.error("No action versions found in generated YAML files.");
    }
    return;
  }

  const repoRoot = repoRootOf(dirs);
  const scriptFiles = dirs.flatMap((dir) => findScriptFiles(dir)).sort();

  let anyChanges = false;
  for (const fullPath of scriptFiles) {
    const content = fs.readFileSync(fullPath, "utf8");
    const { content: updated, changes } = pullVersionsInSource(
      content,
      versions,
    );
    if (changes.length === 0) continue;
    anyChanges = true;
    fs.writeFileSync(fullPath, updated);
    for (const change of changes) {
      console.error(
        `\x1b[32mupdated\x1b[0m ${
          relative(repoRoot, fullPath)
        }: ${change.action}@${change.from} → ${change.to}`,
      );
    }
  }

  if (!anyChanges) {
    console.error("All script files are already up to date.");
  }
}

async function writeOrLint(
  files: string[],
  args: string[],
): Promise<boolean> {
  const isLinting = args.includes("--lint");
  let ranAny: boolean = false;
  for (const file of files.sort()) {
    const content = fs.readFileSync(file, "utf8");
    if (!content.includes("writeOrLint")) {
      continue;
    }
    const label = isLinting ? "Linting" : "Generating";
    const color = isLinting ? "\x1b[36m" : "\x1b[32m";
    console.error(`${color}${label}\x1b[0m ${file}`);
    ranAny = true;
    await import(pathToFileURL(file).href);
  }
  return ranAny;
}

/**
 * Gets if the output of `gh extension list` has the actions-lock extension,
 * which is listed with a tab separated name like `gh actions-lock` first.
 */
function hasActionsLockExtension(extensionList: string): boolean {
  return extensionList.split("\n").some((line) =>
    line.split("\t")[0].trim() === "gh actions-lock"
  );
}

function warn(message: string) {
  console.error(`\x1b[33mwarning\x1b[0m ${message}`);
}

function runCommandSync(
  command: string,
  args: readonly string[],
  options: { cwd: string; captureOutput: boolean },
): { status: number; stdout: string } | undefined {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: options.captureOutput ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error != null) {
    if ((result.error as { code?: unknown }).code === "ENOENT") {
      return undefined;
    }
    throw result.error;
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

function findGeneratedYamlFiles(dirs: string[]): string[] {
  const files = dirs.flatMap((dir) => findFiles(dir, YAML_EXTENSIONS));
  const repoRoot = repoRootOf(dirs);
  for (const name of ["action.yml", "action.yaml"]) {
    const candidate = join(repoRoot, name);
    if (fs.existsSync(candidate)) files.push(candidate);
  }
  return files;
}

function repoRootOf(dirs: string[]): string {
  return dirname(dirname(dirs[0]));
}

const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;

function findScriptFiles(dir: string): string[] {
  return findFiles(dir, SCRIPT_EXTENSIONS).filter(
    (file) => !DECLARATION_FILE_RE.test(file),
  );
}

function findFiles(dir: string, extensions: readonly string[]): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      results.push(...findFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

function findGithubDirs(): {
  workflowsDir: string | undefined;
  actionsDir: string | undefined;
} {
  let dir = resolve(".");
  while (true) {
    const workflowsCandidate = join(dir, ".github", "workflows");
    const actionsCandidate = join(dir, ".github", "actions");
    const workflowsDir = fs.existsSync(workflowsCandidate)
      ? workflowsCandidate
      : undefined;
    const actionsDir = fs.existsSync(actionsCandidate)
      ? actionsCandidate
      : undefined;
    if (workflowsDir || actionsDir) {
      return { workflowsDir, actionsDir };
    }
    const parent = dirname(dir);
    if (parent === dir || fs.existsSync(join(dir, ".git"))) {
      return { workflowsDir: undefined, actionsDir: undefined };
    }
    dir = parent;
  }
}

function helpText(): string {
  return `gagen — generate GitHub Actions workflows and composite actions from TypeScript

Usage:
  gagen [options]

Runs every script in the closest .github/workflows directory that uses
\`writeOrLint\`.

Options:
  --lint           verify the generated files are up to date instead of
                   writing them, exiting non-zero when they are not. When
                   there is a .github/workflows/actions.lock lockfile, this
                   also runs \`gh actions-lock --verify\` (and without
                   --lint, \`gh actions-lock\` to update it)
  --update-pins    re-resolve every pinned action instead of reusing the
                   hashes (or version tags in lockfile mode) stored in the
                   generated files
  --pull-versions  update the action versions in the scripts to match the
                   versions in the generated yaml files (the workflows, the
                   composite actions under .github/actions and a root
                   action.yml)
  -h, --help       show this help text`;
}

// npm invokes src/bin.ts directly; short-circuit before import.meta.main so
// dnt's Node ponyfill is not called when process.argv[1] is undefined
if ("Deno" in globalThis && import.meta.main) {
  await runCli();
}
