// Which work item a session belongs to, resolved exactly as the usage recorder does (#52), so the
// cost-cap hook counts the same rows the recorder writes (#116). A test guards against drift.
// 1. `id` in .factory/state/work-item.json, written only by the orchestrator (ADR 0011);
// 2. otherwise the number in the branch name, e.g. feat/52-record-usage (CLAUDE.md branch rule).
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const WORK_ITEM_FILE = ".factory/state/work-item.json";

const WORK_ITEM_ID = /^#[0-9]+$/;
const BRANCH_WITH_NUMBER = /^[A-Za-z]+\/([0-9]+)(?:[-_/]|$)/;

export type WorkItemId = `#${number}`;

export interface WorkItemFs {
  readFile: (path: string) => string | undefined;
  /** True if the path is a directory (a worktree's `.git` is a file instead). */
  isDir: (path: string) => boolean;
}

export const realFs: WorkItemFs = {
  readFile: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  },
  isDir: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
};

function fromFile(root: string, fs: WorkItemFs): WorkItemId | undefined {
  const raw = fs.readFile(join(root, WORK_ITEM_FILE));
  if (raw === undefined) return undefined;
  try {
    const id = (JSON.parse(raw) as { id?: unknown }).id;
    return typeof id === "string" && WORK_ITEM_ID.test(id) ? (id as WorkItemId) : undefined;
  } catch {
    return undefined;
  }
}

function branch(root: string, fs: WorkItemFs): string | undefined {
  const dotGit = join(root, ".git");
  let gitDir = dotGit;
  if (!fs.isDir(dotGit)) {
    const pointer = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFile(dotGit) ?? "")?.[1];
    if (!pointer) return undefined;
    gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer);
  }
  return /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(fs.readFile(join(gitDir, "HEAD")) ?? "")?.[1];
}

export function activeWorkItem(root: string, fs: WorkItemFs = realFs): WorkItemId | undefined {
  const fromBranch = () => {
    const n = BRANCH_WITH_NUMBER.exec(branch(root, fs) ?? "")?.[1];
    return n ? (`#${n}` as WorkItemId) : undefined;
  };
  return fromFile(root, fs) ?? fromBranch();
}
