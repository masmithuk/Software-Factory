// Which work item a run belongs to (#52): `id` in .factory/state/work-item.json, which agents can't write
// (ADR 0011, 0014). Never the branch name: agents choose it (#160, ADR 0018). Anything else counts as
// NO_TICKET, so a run is always recorded. The cost-cap hook reads the item the same way; a test checks.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Mirrors WORK_ITEM_FILE in orchestrator/src/risk.ts and core-safety's protected-paths.ts. */
export const WORK_ITEM_FILE = ".factory/state/work-item.json";

const WORK_ITEM_ID = /^#[1-9][0-9]*$/;

export type WorkItemId = `#${number}`;

/** Work with no ticket. Mirrors NO_TICKET in core-safety's work-item.ts. */
export const NO_TICKET: WorkItemId = "#0";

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

export function activeWorkItem(root: string): WorkItemId {
  try {
    const id = (JSON.parse(readFileSync(join(root, WORK_ITEM_FILE), "utf8")) as { id?: unknown }).id;
    return typeof id === "string" && WORK_ITEM_ID.test(id) ? (id as WorkItemId) : NO_TICKET;
  } catch {
    return NO_TICKET;
  }
}
