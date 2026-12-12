// Explain helper (#17, design §10.5):
//   npm run explain -w orchestrator -- "why do humans merge?" --repo owner/name \
//     [--github issues.json ...] [--limit 5] [repoRoot]
// Ranks ADRs and design sections under repoRoot, plus any GitHub issues/PRs saved with
// `gh api 'repos/{o}/{r}/issues?state=all&per_page=100' --paginate --slurp > issues.json`,
// and prints JSON: { question, sources: [{ kind, ref, title, url, score, snippet, ... }] }.
// The explain skill reads only the top sources and answers with links.
// Exit 0: printed. Exit 2: bad usage or error. Changes no work-item state.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { explainContext, githubSources, loadRepoSources, type ExplainSource } from "../explain.js";

const HELP = 'usage: explain "<question>" --repo owner/name [--github file.json ...] [--limit N] [repoRoot]';

function fail(message: string): never {
  process.stderr.write(`${message}\n${HELP}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
let question: string | undefined;
let repo: string | undefined;
let limit = 5;
let repoRoot: string | undefined;
const githubFiles: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i] ?? "";
  if (a === "--repo") repo = args[++i] ?? fail("--repo needs a value");
  else if (a === "--github") githubFiles.push(args[++i] ?? fail("--github needs a file"));
  else if (a === "--limit") {
    limit = Number(args[++i]);
    if (!Number.isInteger(limit) || limit < 1) fail("--limit must be a positive whole number");
  } else if (a.startsWith("--")) fail(`unknown option: ${a}`);
  else if (question === undefined) question = a;
  else if (repoRoot === undefined) repoRoot = a;
  else fail(`unexpected argument: ${a}`);
}
if (!question?.trim()) fail("missing question");
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) fail("--repo owner/name is required (used to build links)");

try {
  const sources: ExplainSource[] = await loadRepoSources(resolve(repoRoot ?? process.cwd()), repo);
  for (const f of githubFiles) sources.push(...githubSources(JSON.parse(await readFile(f, "utf8"))));
  process.stdout.write(`${JSON.stringify(explainContext(question, sources, limit), null, 2)}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
}
