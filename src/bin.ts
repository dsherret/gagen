// dedicated npm bin entry without an import.meta.main guard: dnt's ponyfill
// breaks on npm .bin symlinks and paths with spaces on Node versions lacking
// native import.meta.main
import { runCli } from "./cli.ts";

await runCli();
