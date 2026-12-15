// Which work item a session belongs to, resolved exactly as the usage recorder does (#52), so the
// cost-cap hook counts the same rows the recorder writes (#116). A test guards against drift. Where the
// recorder would fall back (it fails open), this throws, so the hook blocks (#143).
// 1. `id` in .factory/state/work-item.json, written only by the orchestrator (ADR 0011);
// 2. otherwise the number in the branch name, e.g. feat/52-record-usage (CLAUDE.md branch rule).
import { isAbsolute, join, resolve } from "node:path";
import { isDirectory, readIfExists } from "./read-file.js";

export const WORK_ITEM_FILE = ".factory/state/work-item.json";

const WORK_ITEM_ID = /^#[0-9]+$/;
const BRANCH_WITH_NUMBER = /^[A-Za-z]+\/([0-9]+)(?:[-_/]|$)/;

export type WorkItemId = `#${number}`;

export interface WorkItemFs {
  readFile: (path: string) => string | undefined;
  /** True if the path is a directory (a worktree's `.git` is a file instead). */
  isDir: (path: string) => boolean;
}

export const realFs: WorkItemFs = { readFile: readIfExists, isDir: isDirectory };

/** Undefined when the file is absent or has no `id`. Throws when it is there but can't be understood (#143). */
function fromFile(root: string, fs: WorkItemFs): WorkItemId | undefined {
  const raw = fs.readFile(join(root, WORK_ITEM_FILE));
  if (raw === undefined) return undefined;
  let item: unknown;
  try {
    item = JSON.parse(raw);
  } catch {
    throw new Error(`${WORK_ITEM_FILE} is not JSON`);
  }
  if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`${WORK_ITEM_FILE} is not a work item`);
  const { id } = item as { id?: unknown };
  if (id === undefined) return undefined; // the tier alone is valid (ADR 0011)
  if (typeof id !== "string" || !WORK_ITEM_ID.test(id)) throw new Error(`${WORK_ITEM_FILE} has an id that is not "#<number>"`);
  return id as WorkItemId;
}

function branch(root: string, fs: WorkItemFs): string | undefined {
  const dotGit = join(root, ".git");
  let gitDir = dotGit;
  if (!fs.isDir(dotGit)) {
    const file = fs.readFile(dotGit);
    if (file === undefined) return undefined; // not a git repo
    const pointer = /^gitdir:\s*(.+)\s*$/m.exec(file)?.[1];
    if (!pointer) throw new Error(".git can't be read, so the branch is unknown");
    gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer);
  }
  const head = fs.readFile(join(gitDir, "HEAD"));
  if (head === undefined) throw new Error("git's HEAD is missing, so the branch is unknown");
  return /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(head)?.[1];
}

/** Throws when a source exists but can't be read: which item's cap applies is then unknown. */
export function activeWorkItem(root: string, fs: WorkItemFs = realFs): WorkItemId | undefined {
  const fromBranch = () => {
    const n = BRANCH_WITH_NUMBER.exec(branch(root, fs) ?? "")?.[1];
    return n ? (`#${n}` as WorkItemId) : undefined;
  };
  return fromFile(root, fs) ?? fromBranch();
}
