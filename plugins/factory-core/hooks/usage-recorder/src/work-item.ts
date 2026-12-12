// Which work item a run belongs to (#52):
// 1. `id` in .factory/state/work-item.json, written only by the orchestrator (ADR 0011);
// 2. otherwise the number in the branch name, e.g. feat/52-record-usage (CLAUDE.md branch rule).
// Reads files only (no git process), so it is fast and has no dependencies.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Mirrors WORK_ITEM_FILE in orchestrator/src/risk.ts and core-safety's protected-paths.ts. */
export const WORK_ITEM_FILE = ".factory/state/work-item.json";

const WORK_ITEM_ID = /^#[0-9]+$/;
/** `<kind>/<n>-…` or `<kind>/<n>`, e.g. feat/52-record-usage. `docs/<topic>` has no number. */
const BRANCH_WITH_NUMBER = /^[A-Za-z]+\/([0-9]+)(?:[-_/]|$)/;

export type WorkItemId = `#${number}`;

const tryRead = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** The nearest folder at or above `start` that holds `.git` (a folder, or a file in worktrees). */
export function findRepoRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export function workItemFromFile(root: string): WorkItemId | undefined {
  const raw = tryRead(join(root, WORK_ITEM_FILE));
  if (raw === undefined) return undefined;
  try {
    const id = (JSON.parse(raw) as { id?: unknown }).id;
    return typeof id === "string" && WORK_ITEM_ID.test(id) ? (id as WorkItemId) : undefined;
  } catch {
    return undefined;
  }
}

/** The checked-out branch, read from .git/HEAD (following a worktree's `gitdir:` file). */
export function currentBranch(root: string): string | undefined {
  const dotGit = join(root, ".git");
  let gitDir = dotGit;
  try {
    if (statSync(dotGit).isFile()) {
      const pointer = /^gitdir:\s*(.+)\s*$/m.exec(tryRead(dotGit) ?? "")?.[1];
      if (!pointer) return undefined;
      gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer);
    }
  } catch {
    return undefined;
  }
  return /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(tryRead(join(gitDir, "HEAD")) ?? "")?.[1];
}

export function workItemFromBranch(branch: string | undefined): WorkItemId | undefined {
  const n = branch ? BRANCH_WITH_NUMBER.exec(branch)?.[1] : undefined;
  return n ? (`#${n}` as WorkItemId) : undefined;
}

export function activeWorkItem(root: string): WorkItemId | undefined {
  return workItemFromFile(root) ?? workItemFromBranch(currentBranch(root));
}
