// CI-side enforcement of the never-paths (#115, ADR 0014, design §8).
// Local hooks and the OS sandbox protect a session on a machine the factory doesn't control.
// What reaches the default branch is decided here, from the PR's changed-file list, by the gate
// checked out from the base branch (#72), where no agent process can reach it.
//
// - The clearance file and `.synthetic` markers clear data (layer 2). A change to them must be
//   its own PR, so it can't ride along unnoticed in an agent's change, and it is tiered high
//   (owner review, design §6) by `computeRisk()`.
// - The guard log, usage log and work-item state are runtime files. Committing them is always wrong.
// Paths match at any depth, so an app in a subfolder (APP_DIR) is covered too.
import { matchesStrictRule } from "./rule-match.js";

/** Clear data; human-only, in a PR of their own. */
export const CLEARANCE_GLOBS = ["**/.factory/data-clearance.yml", "**/.synthetic"];
/** Written at run time by hooks and the orchestrator; never committed. */
export const RUNTIME_ONLY_GLOBS = ["**/.factory/data-guard.log", "**/.factory/state/**", "**/.factory/usage.jsonl"];

/** GitHub's `pulls/{n}/files` entry, as much of it as this check reads. */
export interface PullFile {
  filename: string;
  status: string;
  previous_filename?: string;
}

export interface NeverPathsResult {
  ok: boolean;
  /** Clearance paths this PR changes (both sides of a rename). */
  clearance: string[];
  violations: string[];
}

/** GitHub lists at most this many files for a PR. A list that long may be cut short. */
export const MAX_PULL_FILES = 3000;

const matchesAny = (path: string, globs: string[]): boolean => globs.some((g) => matchesStrictRule(path, g));

export function checkNeverPaths(files: PullFile[]): NeverPathsResult {
  const touched = files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]);
  const unique = [...new Set(touched)];
  const clearance = unique.filter((p) => matchesAny(p, CLEARANCE_GLOBS));
  const runtime = unique.filter((p) => matchesAny(p, RUNTIME_ONLY_GLOBS));
  const others = unique.filter((p) => !matchesAny(p, CLEARANCE_GLOBS) && !matchesAny(p, RUNTIME_ONLY_GLOBS));
  const violations: string[] = [];
  for (const p of runtime) violations.push(`${p}: runtime file, written by the hooks or the orchestrator; never commit it.`);
  if (clearance.length > 0 && others.length > 0) {
    violations.push(
      `${clearance.join(", ")}: data clearance must be changed in its own PR, with nothing else in it, ` +
        `so the owner reviews it on its own (design §8). This PR also changes ${others.length} other file(s).`,
    );
  }
  return { ok: violations.length === 0, clearance, violations };
}

/**
 * Reads `gh api --paginate --slurp repos/{o}/{r}/pulls/{n}/files` (an array of pages) or a single
 * page. Anything unexpected throws, so the check fails closed.
 */
export function parsePullFiles(json: string): PullFile[] {
  const data: unknown = JSON.parse(json);
  if (!Array.isArray(data)) throw new Error("expected a JSON array of PR files");
  const flat: unknown[] = data.every((page) => Array.isArray(page)) && data.length > 0 ? (data as unknown[][]).flat() : data;
  const files = flat.map((f, i): PullFile => {
    const o = f as Partial<PullFile> | null;
    if (!o || typeof o.filename !== "string" || typeof o.status !== "string") throw new Error(`PR file ${i} has no filename or status`);
    return { filename: o.filename, status: o.status, ...(typeof o.previous_filename === "string" ? { previous_filename: o.previous_filename } : {}) };
  });
  if (files.length >= MAX_PULL_FILES) {
    throw new Error(`PR lists ${files.length} files; GitHub stops at ${MAX_PULL_FILES}, so the list may be incomplete. Split the PR.`);
  }
  return files;
}
