// Reads a file as it is on origin's default branch (#142, ADR 0016), the version a person merged.
// The refs it starts from are read-only to agents (ADR 0014), but git's object store can't be: agents
// commit. git doesn't check on every read that an object matches its id, so this does, from the
// commit the ref names down to the file. Throws when it can't tell; never falls back to the working copy.
// Keep identical copies in core-safety, data-guard and orchestrator (a test checks this). Node built-ins only.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/** Same refs, in the same order, as DEFAULT_REFS in the data guard. */
export const TRUSTED_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"];

function git(root: string, args: string[]): Buffer {
  // GIT_* variables could point git at another repo or object store.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return execFileSync("git", ["--no-replace-objects", "-C", root, ...args], {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...env, GIT_NO_REPLACE_OBJECTS: "1" },
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** Checked objects. An id names one content for good, so a hook that asks often (a folder walk) can reuse them. */
const checked = new Map<string, Buffer>();

function readObject(root: string, type: "commit" | "tree" | "blob", id: string): Buffer {
  const known = checked.get(`${type} ${id}`);
  if (known) return known;
  let body: Buffer;
  try {
    body = git(root, ["cat-file", type, id]);
  } catch {
    throw new Error(`git could not read ${type} ${id} from origin's default branch`);
  }
  const actual = createHash(id.length === 64 ? "sha256" : "sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");
  if (actual !== id) throw new Error(`${type} ${id} on origin's default branch does not match its id`);
  checked.set(`${type} ${id}`, body);
  return body;
}

function treeEntry(tree: Buffer, name: string, idBytes: number): { mode: string; id: string } | undefined {
  for (let at = 0; at < tree.length; ) {
    const space = tree.indexOf(0x20, at);
    const nul = tree.indexOf(0, space);
    const end = nul + 1 + idBytes;
    if (space < 0 || nul < 0 || end > tree.length) throw new Error("a folder on origin's default branch can't be read");
    if (tree.toString("utf8", space + 1, nul) === name) {
      return { mode: tree.toString("latin1", at, space), id: tree.toString("hex", nul + 1, end) };
    }
    at = end;
  }
  return undefined;
}

/** The text of `path` at `ref`, or undefined if that commit has no such file. Throws if the ref is unset or anything doesn't match its id. */
export function readAtRef(root: string, ref: string, path: string): string | undefined {
  const commit = resolveRef(root, ref);
  if (!commit) throw new Error(`${ref} is not in this clone`);
  return readAtCommit(root, commit, path);
}

/** The file's text on origin's default branch, or undefined if that branch has no such file. */
export function readTrusted(root: string, path: string): string | undefined {
  for (const ref of TRUSTED_REFS) {
    const commit = resolveRef(root, ref);
    if (commit) return readAtCommit(root, commit, path);
  }
  throw new Error(`origin's default branch is not in this clone, so ${path} can't be read from it; a person needs to run git fetch origin`);
}

function resolveRef(root: string, ref: string): string | undefined {
  try {
    const id = git(root, ["rev-parse", "--verify", "--quiet", ref]).toString("utf8").trim();
    return /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function readAtCommit(root: string, commit: string, path: string): string | undefined {
  let id = /^tree ([0-9a-f]+)\n/.exec(readObject(root, "commit", commit).toString("utf8"))?.[1];
  if (!id) throw new Error(`commit ${commit} can't be read`);
  const parts = path.split("/");
  for (const [i, name] of parts.entries()) {
    const entry = treeEntry(readObject(root, "tree", id), name, id.length / 2);
    if (!entry) return undefined;
    const last = i === parts.length - 1;
    if (last ? !entry.mode.startsWith("100") : entry.mode !== "40000") {
      throw new Error(`${path} is not an ordinary file in commit ${commit}`);
    }
    id = entry.id;
  }
  return readObject(root, "blob", id).toString("utf8");
}
