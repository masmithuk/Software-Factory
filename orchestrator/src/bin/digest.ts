// Weekly digest (#17, design §10.7):
//   npm run digest -w orchestrator -- [--week 2026-W50] [--stdout] [repoRoot]
// Reads .factory/state, the usage log (usage-log.ts), knowledge/ stores and .factory/provenance
// under repoRoot and writes reports/weekly-YYYY-WW.md (or prints it with --stdout).
// Default week: the last full ISO week. Exit 0: written. Exit 2: bad usage or error.
// Reports only; changes no work-item state.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { buildDigest, digestPath, isoWeekOf, loadDigestSources, parseWeek, renderDigest, repoDigestPaths } from "../digest.js";

const HELP = "usage: digest [--week YYYY-Www] [--stdout] [repoRoot]";

function fail(message: string): never {
  process.stderr.write(`${message}\n${HELP}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
let weekText: string | undefined;
let toStdout = false;
let repoRoot: string | undefined;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--week") weekText = args[++i] ?? fail("--week needs a value");
  else if (a === "--stdout") toStdout = true;
  else if (a?.startsWith("--")) fail(`unknown option: ${a}`);
  else if (repoRoot === undefined) repoRoot = a;
  else fail(`unexpected argument: ${a}`);
}

const week = weekText !== undefined
  ? parseWeek(weekText) ?? fail(`bad week: ${weekText}`)
  : isoWeekOf(new Date(Date.now() - 7 * 86_400_000));

try {
  const root = resolve(repoRoot ?? process.cwd());
  const config = await loadConfig(root);
  const text = renderDigest(buildDigest(await loadDigestSources(repoDigestPaths(root)), week, config));
  if (toStdout) process.stdout.write(text);
  else {
    const file = join(root, digestPath(week));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    process.stdout.write(`${JSON.stringify({ written: digestPath(week) })}\n`);
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
}
