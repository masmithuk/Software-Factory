// The one place that asks git what a PR changes (#152, #153, ADR 0015). Every path, line count and line of content
// behind a risk tier or a review comes from here: git compares two commits, and no setting in the PR's tree
// (.gitattributes, .gitmodules) or on the machine (diff.*) changes what is listed or shown.
// Anything that can't be read throws, so the job fails rather than tiering the PR too low.
import { execFileSync } from "node:child_process";
import { parseDiff, strictUtf8 } from "./diff-parse.js";
import type { ChangedFile, HiddenContent } from "./risk.js";

export interface PrDiff {
  /** The commit the PR is compared with: where it left the base branch. */
  merge_base: string;
  head: string;
  /** Every changed path. A rename is its old path and its new one. */
  files: ChangedFile[];
  /** Changed files whose new content the diff can't show. */
  hidden: HiddenContent[];
  diff: string;
}

const MAX_OUTPUT = 64 * 1024 * 1024;
const GITLINK = "160000";
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function git(root: string, args: string[], input?: string): Buffer {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: root,
    maxBuffer: MAX_OUTPUT,
    stdio: ["pipe", "pipe", "pipe"],
    input: input ?? "",
  });
}

/**
 * The commit `base` names. A branch wins over a tag of the same name: git alone would pick the tag, and
 * a PR's author may be able to push one.
 */
function baseCommit(root: string, base: string): string {
  const names = OID.test(base) || base.startsWith("refs/") ? [base] : [`refs/remotes/${base}`, `refs/heads/${base}`, base];
  for (const name of names) {
    try {
      return git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).toString("utf8").trim();
    } catch {
      // try the next spelling
    }
  }
  throw new Error(`can't find the base commit ${JSON.stringify(base)}`);
}

/** NUL-separated fields of git's `-z` output. Paths in it are never quoted or shortened. */
export function nulFields(out: Buffer): string[] {
  const fields: string[] = [];
  let start = 0;
  for (let end = out.indexOf(0); end >= 0; end = out.indexOf(0, start)) {
    const bytes = out.subarray(start, end);
    fields.push(strictUtf8(bytes, `changed path ${JSON.stringify(bytes.toString("latin1"))}`));
    start = end + 1;
  }
  if (start !== out.length) throw new Error("git's file list is cut short");
  return fields;
}

export function readPrDiff(root: string, base: string): PrDiff {
  const head = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).toString("utf8").trim();
  const mergeBase = git(root, ["merge-base", baseCommit(root, base), head]).toString("utf8").trim();
  // Attributes are read from an empty tree, so no .gitattributes applies (needs git 2.41 or later; older git fails).
  const noAttributes = git(root, ["hash-object", "-t", "tree", "--stdin"]).toString("utf8").trim();
  const compare = (...format: string[]) =>
    git(root, [
      `--attr-source=${noAttributes}`, "-c", "core.quotePath=false",
      "diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
      "--ignore-submodules=none", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", ...format, mergeBase, head,
    ]);

  const changes = new Map<string, { mode: string; status: string }>();
  const raw = nulFields(compare("--raw", "-z"));
  for (let i = 0; i < raw.length; i += 2) {
    const m = /^:\d{6} (\d{6}) [0-9a-f]+ [0-9a-f]+ ([AMDT])$/.exec(raw[i]!);
    if (!m || !raw[i + 1]) throw new Error("git's file list can't be read");
    changes.set(raw[i + 1]!, { mode: m[1]!, status: m[2]! });
  }

  const files: ChangedFile[] = [];
  const hidden: HiddenContent[] = [];
  for (const entry of nulFields(compare("--numstat", "-z"))) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(entry);
    const change = m && changes.get(m[3]!);
    if (!m || !change) throw new Error("git's line counts don't match its file list");
    const binary = m[1] === "-";
    files.push({ path: m[3]!, changed_lines: binary ? 0 : Number(m[1]) + Number(m[2]) });
    if (change.mode === GITLINK) hidden.push({ path: m[3]!, why: "submodule" });
    else if (binary && change.status !== "D") hidden.push({ path: m[3]!, why: "binary" });
  }

  const diff = compare("--patch", "--unified=3").toString("utf8");
  const shown = new Set(parseDiff(diff).map((s) => s.path));
  if (files.length !== changes.size || shown.size !== changes.size || files.some((f) => !shown.has(f.path))) {
    throw new Error("git's diff doesn't cover the same files as its file list");
  }
  return { merge_base: mergeBase, head, files, hidden, diff };
}

/** A file's content at a commit, or undefined if it isn't there. Any other failure throws. */
export function fileAt(root: string, commit: string, path: string): string | undefined {
  const entry = git(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path]);
  const oid = /^\d{6} blob ([0-9a-f]+)\t/.exec(entry.toString("utf8"))?.[1];
  return oid === undefined ? undefined : git(root, ["cat-file", "blob", oid]).toString("utf8");
}
