// Never-paths check (#115, ADR 0014): never-paths --files <pulls-files.json>
// Prints { ok, clearance, violations } as JSON. Exit 0: ok. Exit 1: a violation, or the file list
// can't be trusted. Exit 2: bad usage. Reports only; changes no work-item state.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkNeverPaths, parsePullFiles } from "../never-paths.js";

let files: string | undefined;
try {
  files = parseArgs({ options: { files: { type: "string" } } }).values.files;
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
}
if (!files) {
  process.stderr.write("usage: never-paths --files <pulls-files.json>\n");
  process.exit(2);
}
try {
  const result = checkNeverPaths(parsePullFiles(readFileSync(files, "utf8")));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
} catch (err) {
  process.stdout.write(`${JSON.stringify({ ok: false, clearance: [], violations: [`could not check: ${(err as Error).message}`] }, null, 2)}\n`);
  process.exitCode = 1;
}
