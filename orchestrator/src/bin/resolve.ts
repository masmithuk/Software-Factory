// Resume or abandon a blocked work item from a `factory:blocked` issue event (#58).
//   resolve --event <event.json> [--state-dir <dir>] [--repo <owner/name>] [--factory-logins a,b] [--dry-run]
//           [--permission <level>] [repoRoot]
// Reads a GitHub `issues` event payload (e.g. $GITHUB_EVENT_PATH), checks the actor is a person with
// write access (GITHUB_TOKEN + --repo, via the REST API), applies resume/abandon to the stored work item
// and prints an ApplyResult JSON: { outcome: "applied" | "rejected" | "ignored", comment?, remove_labels?, close? }.
// The workflow posts `comment` and edits the issue; this program never calls GitHub except to read a permission.
// --permission skips the API lookup and is only accepted with --dry-run (local harness).
// Exit 0: applied or ignored. Exit 1: rejected. Exit 2: bad usage or an internal error.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { applyIssueEvent, githubPermissionLookup, type IssuesEvent, type PermissionLookup } from "../issue-resolution.js";
import { STATE_DIR } from "../store.js";

const HELP =
  "usage: resolve --event <event.json> [--state-dir <dir>] [--repo <owner/name>] [--factory-logins a,b] " +
  "[--dry-run [--permission <level>]] [repoRoot]";

class UsageError extends Error {}

function lookupFor(values: Record<string, string | boolean | undefined>): PermissionLookup {
  if (typeof values.permission === "string") {
    if (values["dry-run"] !== true) throw new UsageError("--permission is only allowed with --dry-run");
    const level = values.permission;
    return () => Promise.resolve(level);
  }
  const repo = typeof values.repo === "string" ? values.repo : "";
  const [owner, name, extra] = repo.split("/");
  if (!owner || !name || extra !== undefined) throw new UsageError("--repo must look like owner/name");
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!token) throw new UsageError("GITHUB_TOKEN is needed to check the actor's permission");
  return githubPermissionLookup({ owner, repo: name, token, ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}) });
}

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      event: { type: "string" },
      "state-dir": { type: "string" },
      repo: { type: "string" },
      "factory-logins": { type: "string" },
      permission: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if (!values.event) throw new UsageError("missing --event");
  const root = resolve(positionals[0] ?? process.cwd());
  const event = JSON.parse(readFileSync(resolve(values.event), "utf8")) as IssuesEvent;
  const result = await applyIssueEvent(event, {
    lookup: lookupFor(values),
    stateDir: resolve(root, values["state-dir"] ?? STATE_DIR),
    config: await loadConfig(root),
    factoryLogins: (values["factory-logins"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    dryRun: values["dry-run"] === true,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.outcome === "rejected" ? 1 : 0;
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${err instanceof UsageError ? `${HELP}\n` : ""}`);
  process.exitCode = 2;
}
