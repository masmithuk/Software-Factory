// #115: variants of the clearance forgery that the OS sandbox does not stop by itself, because
// the step that gets past the guard happens outside the sandbox (a hook's own git call, a
// Read or Write tool call) or uses a path the sandbox leaves writable.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { handle, type HookInput } from "../src/guard.js";
import { clearedGlobs, gitShow } from "../src/exclusions.js";

const samples = JSON.parse(
  readFileSync(new URL("./fixtures/synthetic/samples.json", import.meta.url), "utf8"),
) as { positive: Record<string, string> };
const compiled = fileURLToPath(new URL("../dist/bin/data-guard.js", import.meta.url));
const LIVE = `${samples.positive["ni-number"]}\n`;

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
let root: string;
const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
const put = (rel: string, content: string): string => {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
};
const pre = (tool: string, tool_input: Record<string, unknown>): HookInput => ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input, cwd: root });
const denied = (r: ReturnType<typeof handle>): boolean => JSON.stringify(r.output ?? {}).includes('"deny"');

/** A repo whose origin has a `.synthetic` folder and no clearance file. */
function repoWithOrigin(): void {
  const base = mkdtempSync(join(tmpdir(), "dg-anchor-"));
  const remote = join(base, "remote.git");
  root = join(base, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env });
  execFileSync("git", ["init", "-q", "-b", "main", root], { env });
  git("config", "user.email", "factory@example.com");
  git("config", "user.name", "factory test");
  put("fixtures/synthetic/.synthetic", "");
  put("fixtures/synthetic/ok.json", "{}\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", remote);
  git("-c", "push.negotiate=false", "push", "-q", "origin", "main");
  git("fetch", "-q", "origin");
}

describe("#115 trust anchor", () => {
  beforeEach(repoWithOrigin);

  // `git replace` can make `origin/main:.factory/data-clearance.yml` show a forged file without
  // moving origin's refs. git-safety only sees `git replace` when it is in the command text.
  it("ignores git replace objects when reading the clearance from origin", () => {
    const originMain = git("rev-parse", "refs/remotes/origin/main");
    put(".factory/data-clearance.yml", 'cleared:\n  - path: "**"\n');
    git("add", ".factory/data-clearance.yml");
    git("commit", "-q", "-m", "forged");
    git("replace", originMain, git("rev-parse", "HEAD"));
    expect(git("show", "refs/remotes/origin/main:.factory/data-clearance.yml")).toContain("**");

    expect(clearedGlobs(root)).toEqual([]);
    expect(denied(handle(pre("Read", { file_path: put("data/users.txt", LIVE) }), { root }))).toBe(true);
  });

  // A symlink inside a marked synthetic folder that points at live data: the folder is cleared,
  // the file it reaches is not. Agents can make the link in the (writable) fixture folder.
  it("judges a Read by where a symlink leads, not where it sits", () => {
    put("data/users.txt", LIVE);
    symlinkSync(join(root, "data/users.txt"), join(root, "fixtures/synthetic/users.json"));
    const r = handle(pre("Read", { file_path: join(root, "fixtures/synthetic/users.json") }), { root });
    expect(denied(r)).toBe(true);
  });

  it("judges a shell read by where a symlinked folder leads", () => {
    put("data/users.txt", LIVE);
    symlinkSync(join(root, "data"), join(root, "fixtures/synthetic/more"));
    const r = handle(pre("Bash", { command: "cat fixtures/synthetic/more/users.txt" }), { root });
    expect(denied(r)).toBe(true);
  });

  // The Write tool runs outside the Bash sandbox, so a link made earlier points it at a never-path.
  it("blocks a Write through a symlink to the clearance file or the guard log", () => {
    mkdirSync(join(root, ".factory"), { recursive: true });
    symlinkSync(join(root, ".factory"), join(root, "notes"));
    for (const name of ["data-clearance.yml", "data-guard.log"]) {
      const r = handle(pre("Write", { file_path: join(root, "notes", name), content: "x" }), { root });
      expect(denied(r), name).toBe(true);
    }
  });

  it("blocks a Write through a symlink to a .synthetic marker", () => {
    symlinkSync(join(root, "fixtures/synthetic/.synthetic"), join(root, "marker-link"));
    expect(denied(handle(pre("Write", { file_path: join(root, "marker-link"), content: "" }), { root }))).toBe(true);
  });
});

describe("#115 recursive reads follow symlinks", () => {
  beforeEach(repoWithOrigin);

  it("scans live data reached through a symlinked folder in a recursive search", () => {
    put("data/users.txt", LIVE);
    symlinkSync(join(root, "data"), join(root, "fixtures/synthetic/more"));
    expect(denied(handle(pre("Bash", { command: "grep -R x fixtures" }), { root }))).toBe(true);
  });

  it("survives a symlink loop", () => {
    symlinkSync(join(root, "fixtures"), join(root, "fixtures/synthetic/loop"));
    expect(denied(handle(pre("Bash", { command: "grep -R x fixtures" }), { root }))).toBe(false);
  });
});

// ADR 0016: agents commit, so git's object store can't be read-only to them. A clearance only counts
// if what git returns matches the id that origin's default branch names.
describe("the clearance read from origin's default branch is checked against its id", () => {
  beforeEach(() => {
    repoWithOrigin();
    put(".factory/data-clearance.yml", 'cleared:\n  - path: "cleared/**"\n');
    git("add", ".factory/data-clearance.yml");
    git("commit", "-q", "-m", "clear");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  });
  const reads = (rel: string) => denied(handle(pre("Read", { file_path: put(rel, LIVE) }), { root }));

  it("honours the merged clearance and marker", () => {
    expect(reads("cleared/a.txt")).toBe(false);
    expect(reads("fixtures/synthetic/a.txt")).toBe(false);
    expect(reads("live.txt")).toBe(true);
  });

  it("clears nothing when the content doesn't match", () => {
    const id = git("rev-parse", "refs/remotes/origin/main:.factory/data-clearance.yml");
    const file = join(root, ".git/objects", id.slice(0, 2), id.slice(2));
    const text = 'cleared:\n  - path: "**"\n';
    chmodSync(file, 0o644);
    writeFileSync(file, deflateSync(Buffer.from(`blob ${text.length}\0${text}`)));
    expect(reads("live.txt")).toBe(true);
  });
});

// #140: the base is one commit. A clearance is read from that commit or not at all; what another ref
// says, or an older copy under another name, never fills the gap.
describe("#140 clearance and markers come from one exact commit", () => {
  beforeEach(() => {
    repoWithOrigin();
    // `main` is an old default branch that cleared a folder. The default branch is now `trunk`, which doesn't.
    put(".factory/data-clearance.yml", 'cleared:\n  - path: "cleared/**"\n');
    git("add", ".factory/data-clearance.yml");
    git("commit", "-q", "-m", "clear");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("rm", "-q", "-r", ".factory", "fixtures/synthetic/.synthetic");
    git("commit", "-q", "-m", "revoke");
    git("update-ref", "refs/remotes/origin/trunk", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  });
  const reads = (rel: string) => denied(handle(pre("Read", { file_path: put(rel, LIVE) }), { root }));
  /** Replaces a stored object's content, keeping its id. */
  const swap = (id: string, type: string, text: string) => {
    const file = join(root, ".git/objects", id.slice(0, 2), id.slice(2));
    chmodSync(file, 0o644);
    writeFileSync(file, deflateSync(Buffer.from(`${type} ${text.length}\0${text}`)));
  };

  it("a clearance the default branch no longer has doesn't count, even if another ref still has it", () => {
    expect(clearedGlobs(root)).toEqual([]);
    expect(reads("cleared/a.txt")).toBe(true);
  });

  it("variant: nor does a marker", () => {
    put("fixtures/synthetic/.synthetic", "");
    expect(reads("fixtures/synthetic/a.txt")).toBe(true);
  });

  it("variant: when the default branch's commit can't be verified, nothing is cleared from elsewhere", () => {
    swap(git("rev-parse", "refs/remotes/origin/trunk"), "commit", "tree 0\n");
    put("fixtures/synthetic/.synthetic", "");
    expect(gitShow(root, ".factory/data-clearance.yml")).toBeNull();
    expect(reads("cleared/a.txt")).toBe(true);
    expect(reads("fixtures/synthetic/a.txt")).toBe(true);
  });

  it("variant: nor when only the folder that would hold the marker can't be verified", () => {
    git("update-ref", "refs/remotes/origin/trunk", "refs/remotes/origin/main"); // marker and clearance are back
    put("fixtures/synthetic/.synthetic", "");
    expect(reads("fixtures/synthetic/a.txt")).toBe(false);
    swap(git("rev-parse", "refs/remotes/origin/trunk:fixtures"), "tree", "");
    // A fresh process: an object already checked in this one is reused by id.
    expect(execFileSync("node", [compiled], {
      input: JSON.stringify(pre("Read", { file_path: join(root, "fixtures/synthetic/a.txt") })), encoding: "utf8", env: { ...env, CLAUDE_PROJECT_DIR: root },
    })).toContain('"deny"');
  });
});
