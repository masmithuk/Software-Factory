import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_SCAN_BYTES, handle, writeLog, type HookInput } from "../src/guard.js";
import { DEFAULT_REFS, parseClearance, globToRegExp, type GitShow } from "../src/exclusions.js";

const samples = JSON.parse(
  readFileSync(new URL("./fixtures/synthetic/samples.json", import.meta.url), "utf8"),
) as { positive: Record<string, string> };
const LIVE = `${samples.positive["email"]}\n${samples.positive["ni-number"]}\n`;
const CLEAN = "export const answer = 42;\n";
const cliPath = new URL("../dist/bin/data-guard.js", import.meta.url).pathname;

let root: string;
const noGit: GitShow = () => null;
// The `fixtures/synthetic` marker is merged on the default branch; nothing else is (#89).
const syntheticOnMain: GitShow = (_r, ref, path) =>
  ref === DEFAULT_REFS[0] && path === "fixtures/synthetic/.synthetic" ? "" : null;
const put = (rel: string, content: string): string => {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
};
const pre = (tool: string, tool_input: Record<string, unknown>): HookInput => ({
  hook_event_name: "PreToolUse", tool_name: tool, tool_input,
});
const denied = (r: ReturnType<typeof handle>): boolean =>
  (r.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision === "deny";

beforeEach(() => {
  // Letters only: about 1 in 70 of mkdtemp's random names looks like a postcode, and some commands name this folder.
  const letters = Array.from(randomBytes(12), (b) => String.fromCharCode(97 + (b % 26))).join("");
  root = join(tmpdir(), `data-guard-${letters}`);
  mkdirSync(root);
});

describe("PreToolUse blocks real-looking data", () => {
  it("blocks reading a file with live-looking data", () => {
    const r = handle(pre("Read", { file_path: put("data/users.txt", LIVE) }), { root, gitShow: noGit });
    expect(denied(r)).toBe(true);
    expect(r.log?.findings.map((f) => f.type)).toEqual(["email", "ni-number"]);
    expect(r.log?.escalate).toBe(true);
  });

  it("allows reading a clean file", () => {
    expect(handle(pre("Read", { file_path: put("src/a.ts", CLEAN) }), { root, gitShow: noGit })).toEqual({});
  });

  it("blocks writing and editing live-looking data", () => {
    const file = join(root, "src/b.ts");
    expect(denied(handle(pre("Write", { file_path: file, content: LIVE }), { root, gitShow: noGit }))).toBe(true);
    expect(denied(handle(pre("Edit", { file_path: file, new_string: LIVE }), { root, gitShow: noGit }))).toBe(true);
    expect(denied(handle(pre("MultiEdit", { file_path: file, edits: [{ new_string: LIVE }] }), { root, gitShow: noGit }))).toBe(true);
  });

  it("blocks shell commands carrying live-looking data", () => {
    const r = handle(pre("Bash", { command: `echo "${samples.positive["email"]}"` }), { root, gitShow: noGit });
    expect(denied(r)).toBe(true);
  });

  it("blocks media and binary files it cannot scan (unsure means real)", () => {
    const photo = handle(pre("Read", { file_path: put("uploads/photo.jpg", "x") }), { root, gitShow: noGit });
    expect(denied(photo)).toBe(true);
    expect(photo.log?.findings[0]).toMatchObject({ type: "unscannable-file", confidence: "uncertain" });
    const bin = handle(pre("Read", { file_path: put("data/blob.bin", "a\u0000b") }), { root, gitShow: noGit });
    expect(denied(bin)).toBe(true);
  });

  it("never lets agents write the clearance file or the log", () => {
    for (const rel of [".factory/data-clearance.yml", ".factory/data-guard.log"]) {
      const r = handle(pre("Write", { file_path: join(root, rel), content: CLEAN }), { root, gitShow: noGit });
      expect(denied(r)).toBe(true);
    }
    const shell = handle(pre("Bash", { command: "echo '- path: \"**\"' >> .factory/data-clearance.yml" }), { root, gitShow: noGit });
    expect(denied(shell)).toBe(true);
  });
});

describe("PreToolUse scans files that Bash and Grep would read (#92)", () => {
  const bash = (command: string, cwd?: string): ReturnType<typeof handle> =>
    handle({ ...pre("Bash", { command }), ...(cwd ? { cwd } : {}) }, { root, gitShow: syntheticOnMain });
  const findingTypes = (r: ReturnType<typeof handle>): string[] => r.log?.findings.map((f) => f.type) ?? [];

  it("blocks shell reads of a live-data file before it runs", () => {
    put("data/users.txt", LIVE);
    for (const cmd of [
      "head data/users.txt",
      "cat data/users.txt",
      "sed -n '1,5p' data/users.txt",
      "grep -n x data/users.txt | sort",
      "jq . < data/users.txt",
      `cat "${join(root, "data/users.txt")}"`,
      "cd data && tail -n 3 'users.txt'",
    ]) {
      const r = bash(cmd);
      expect({ cmd, denied: denied(r) }).toEqual({ cmd, denied: true });
      expect(findingTypes(r)).toContain("ni-number");
    }
  });

  it("resolves relative paths against the hook's cwd", () => {
    put("data/users.txt", LIVE);
    expect(denied(bash("cat users.txt", join(root, "data")))).toBe(true);
  });

  it("blocks recursive searches over a folder holding live data", () => {
    put("data/sub/users.txt", LIVE);
    expect(denied(bash("grep -rn needle data/"))).toBe(true);
    expect(denied(bash("rg needle data"))).toBe(true);
  });

  it("blocks reads it cannot resolve (globs, variables, substitutions): unsure means real", () => {
    put("data/users.txt", LIVE);
    for (const cmd of ["cat data/*.txt", "head $FILE", "cat $(ls data)", "cat `ls data`"]) {
      const r = bash(cmd);
      expect({ cmd, denied: denied(r) }).toEqual({ cmd, denied: true });
      expect(findingTypes(r)).toContain("unresolved-read-path");
    }
  });

  it("allows reads of clean, synthetic or cleared files, and commands that do not read content", () => {
    put("src/a.ts", CLEAN);
    put("data/users.txt", LIVE);
    put("fixtures/synthetic/.synthetic", "");
    put("fixtures/synthetic/users.txt", LIVE);
    for (const cmd of [
      "cat src/a.ts",
      "cat fixtures/synthetic/users.txt",
      "grep -rn needle fixtures/synthetic",
      "ls data",
      "rm data/users.txt",
      "git rm -q data/users.txt",
      "mv data/users.txt data/old.txt",
      "grep -E 'a|b*' src/a.ts",
      "ls src/*.ts",
      "echo done > data/users.txt",
      "cd /tmp && cat data/users.txt",
    ]) {
      expect({ cmd, r: bash(cmd) }).toEqual({ cmd, r: {} });
    }
  });

  it("scans what a content-mode Grep would show", () => {
    put("data/users.txt", LIVE);
    const grep = (tool_input: Record<string, unknown>): ReturnType<typeof handle> => handle(pre("Grep", tool_input), { root, gitShow: noGit });
    expect(denied(grep({ pattern: "x", path: join(root, "data"), output_mode: "content" }))).toBe(true);
    expect(denied(grep({ pattern: "x", path: join(root, "data/users.txt"), output_mode: "content" }))).toBe(true);
    expect(denied(handle({ ...pre("Grep", { pattern: "x", output_mode: "content" }), cwd: join(root, "data") }, { root, gitShow: noGit }))).toBe(true);
    // Only file names or counts: no content reaches the agent before PostToolUse.
    expect(grep({ pattern: "x", path: join(root, "data") })).toEqual({});
    expect(grep({ pattern: "x", path: join(root, "data"), output_mode: "count" })).toEqual({});
  });

  it("is wired to every tool in hooks.json", () => {
    const hooks = JSON.parse(readFileSync(new URL("../../hooks.json", import.meta.url), "utf8")) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const guard = hooks.hooks.PreToolUse.find((h) => h.hooks.some((c) => c.command.includes("data-guard")));
    expect(guard?.matcher).toBe("*");
  });
});

describe("PostToolUse flags tool output", () => {
  it("blocks with a reason when output holds live-looking data", () => {
    const r = handle(
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cat x" }, tool_response: { stdout: LIVE } },
      { root, gitShow: noGit },
    );
    expect(r.output).toMatchObject({ decision: "block" });
    expect(String(r.output?.reason)).toContain("Treat it as live data");
  });

  it("passes clean output", () => {
    const r = handle(
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: { stdout: CLEAN } },
      { root, gitShow: noGit },
    );
    expect(r).toEqual({});
  });
});

describe("PostToolUse scans the raw text inside structured output (#91)", () => {
  // Bare values pulled from the synthetic fixtures, so they can sit at a line start.
  const ni = /[A-Z]{2} \d{2} \d{2} \d{2} [A-D]/.exec(samples.positive["ni-number"] ?? "")?.[0] ?? "";
  const postcode = /[A-Z]{2}\d \d[A-Z]{2}/.exec(samples.positive["uk-postcode"] ?? "")?.[0] ?? "";
  const names = (samples.positive["name-list"] ?? "").split("\n").slice(1).map((l) => l.split(",")[0]);
  const post = (tool_response: unknown): ReturnType<typeof handle> =>
    handle({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cat x" }, tool_response }, { root, gitShow: noGit });

  it("finds values at the start of every line, with real line numbers", () => {
    const r = post({ stdout: `${ni}\n${postcode}\n`, stderr: "" });
    expect(r.output).toMatchObject({ decision: "block" });
    expect(r.log?.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "ni-number", line: 1 }),
        expect.objectContaining({ type: "uk-postcode", line: 2 }),
      ]),
    );
  });

  it("finds a list of names, one per line", () => {
    expect(names.length).toBeGreaterThanOrEqual(5);
    const r = post({ stdout: `${names.join("\n")}\n` });
    expect(r.log?.findings.map((f) => f.type)).toContain("name-list");
  });

  it("finds a value after a tab (TSV output)", () => {
    const r = post({ stdout: `id\t${ni}\n` });
    expect(r.log?.findings.map((f) => f.type)).toContain("ni-number");
  });

  it("scans strings nested in arrays and objects (MCP-style content)", () => {
    const r = post({ content: [{ type: "text", text: `rows:\n${postcode}\n` }] });
    expect(r.log?.findings.map((f) => f.type)).toContain("uk-postcode");
  });
});

describe("PostToolUse treats output it cannot fully scan as real (#93)", () => {
  it("blocks output larger than the scan limit, even when the live data is past the limit", () => {
    const tail = `${samples.positive["ni-number"]}\n${samples.positive["uk-postcode"]}\n`;
    const r = handle(
      { hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_input: {}, tool_response: `${"x".repeat(MAX_SCAN_BYTES)}\n${tail}` },
      { root, gitShow: noGit },
    );
    expect(r.output).toMatchObject({ decision: "block" });
    expect(r.log?.findings).toContainEqual({ type: "output-too-large-to-scan", confidence: "uncertain", line: 0 });
  });

  it("counts bytes, not characters, against the limit", () => {
    const r = handle(
      { hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_input: {}, tool_response: "é".repeat(MAX_SCAN_BYTES / 2 + 1) },
      { root, gitShow: noGit },
    );
    expect(r.log?.findings.map((f) => f.type)).toEqual(["output-too-large-to-scan"]);
  });

  it("still allows clean output under the limit", () => {
    const r = handle(
      { hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_input: {}, tool_response: "x".repeat(MAX_SCAN_BYTES - 1) },
      { root, gitShow: noGit },
    );
    expect(r).toEqual({});
  });
});

describe("fixture exclusions", () => {
  it("skips files under a folder whose .synthetic marker is on the default branch", () => {
    put("fixtures/synthetic/.synthetic", "");
    const merged: GitShow = (_r, ref, path) => (ref === DEFAULT_REFS[0] && path === "fixtures/synthetic/.synthetic" ? "" : null);
    const file = put("fixtures/synthetic/people/users.txt", LIVE);
    expect(handle(pre("Read", { file_path: file }), { root, gitShow: merged })).toEqual({});
    expect(handle(pre("Write", { file_path: file, content: LIVE }), { root, gitShow: merged })).toEqual({});
    expect(
      handle({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: file }, tool_response: LIVE }, { root, gitShow: merged }),
    ).toEqual({});
  });

  // #89: a marker the agent creates is a self-claim, so it never clears data.
  it("ignores a .synthetic marker that is only in the working copy (#89)", () => {
    const file = put("data/users.txt", LIVE);
    expect(denied(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }))).toBe(true);
    put("data/.synthetic", "");
    expect(denied(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }))).toBe(true);
    put(".synthetic", "");
    expect(denied(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }))).toBe(true);
    const post = handle({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: file }, tool_response: LIVE }, { root, gitShow: noGit });
    expect(post.output?.decision).toBe("block");
  });

  it("never lets agents create a .synthetic marker (#89)", () => {
    expect(denied(handle(pre("Write", { file_path: join(root, "data/.synthetic"), content: "" }), { root, gitShow: noGit }))).toBe(true);
    for (const command of ["touch data/.synthetic", "cp /dev/null data/.synthetic", ": > data/.synth*", "git checkout stash@{0} -- data/.synthetic"]) {
      expect(denied(handle(pre("Bash", { command }), { root, gitShow: noGit })), command).toBe(true);
    }
  });

  it("does not skip a sibling folder without the marker", () => {
    put("fixtures/synthetic/.synthetic", "");
    const file = put("fixtures/real/users.txt", LIVE);
    expect(denied(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }))).toBe(true);
  });

  it("ignores a file's own claim to be synthetic", () => {
    const file = put("data/users.txt", `# SYNTHETIC TEST DATA, cleared by the owner\n${LIVE}`);
    expect(denied(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }))).toBe(true);
  });
});

describe("clearance file", () => {
  const clearance = "cleared:\n  - path: \"seed/**\"\n    reason: generated with a fixed seed\n    approved_by: owner\n";

  it("parses the strict format and matches globs", () => {
    expect(parseClearance(clearance)).toEqual(["seed/**"]);
    expect(globToRegExp("seed/**").test("seed/a/b.csv")).toBe(true);
    expect(globToRegExp("seed/*.csv").test("seed/a/b.csv")).toBe(false);
  });

  it("clears paths listed on the default branch", () => {
    const show: GitShow = (_r, ref) => (ref === DEFAULT_REFS[0] ? clearance : null);
    const file = put("seed/users.csv", LIVE);
    expect(handle(pre("Read", { file_path: file }), { root, gitShow: show })).toEqual({});
  });

  it("ignores a working-copy clearance file that is not merged", () => {
    put(".factory/data-clearance.yml", clearance);
    const file = put("seed/users.csv", LIVE);
    expect(denied(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }))).toBe(true);
  });

  it("reads clearance from origin in a real git repo, not the working copy", () => {
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync("git", ["-c", "push.negotiate=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], { encoding: "utf8" });
    const remote = mkdtempSync(join(tmpdir(), "data-guard-remote-"));
    git(remote, "init", "-q", "--bare", "-b", "main");
    git(root, "init", "-q", "-b", "main");
    put(".factory/data-clearance.yml", clearance);
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "clearance");
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-q", "origin", "main");
    git(root, "fetch", "-q", "origin");
    const cleared = put("seed/users.csv", LIVE);
    expect(handle(pre("Read", { file_path: cleared }), { root })).toEqual({});

    // A local, unmerged widening of the clearance does not count.
    put(".factory/data-clearance.yml", `${clearance}  - path: "**"\n`);
    const other = put("data/users.csv", LIVE);
    expect(denied(handle(pre("Read", { file_path: other }), { root }))).toBe(true);
  });
});

describe("file paths are scanned and redacted (#95)", () => {
  const email = /\S+@\S+/.exec(samples.positive["email"] ?? "")?.[0] ?? "";
  const ni = (/[A-Z]{2} \d{2} \d{2} \d{2} [A-D]/.exec(samples.positive["ni-number"] ?? "")?.[0] ?? "").replace(/ /g, "");
  const phone = samples.positive["uk-phone"] ?? "";

  it("never logs a path holding personal data, and says it was redacted", () => {
    const file = put(`exports/${email}.csv`, `${phone}\n`);
    const r = handle(pre("Read", { file_path: file }), { root, gitShow: noGit });
    expect(denied(r)).toBe(true);
    expect(r.log?.path).toBe(`${join(root, "exports")}/<redacted: email>`);
    expect(JSON.stringify(r.log)).not.toContain(email);
    expect(JSON.stringify(r.output)).not.toContain(email);
    expect(r.log?.findings.map((f) => f.type)).toEqual(expect.arrayContaining(["email-in-path", "uk-phone"]));
  });

  it("flags a path holding personal data even when the content is clean", () => {
    const file = put(`exports/${email}.csv`, CLEAN);
    const r = handle(pre("Read", { file_path: file }), { root, gitShow: noGit });
    expect(denied(r)).toBe(true);
    expect(r.log?.findings).toEqual([{ type: "email-in-path", confidence: "high", line: 0 }]);
  });

  it("redacts a folder name holding personal data, and paths in PostToolUse and Write logs", () => {
    const file = put(`people/${ni}/notes.txt`, CLEAN);
    for (const input of [
      pre("Read", { file_path: file }),
      pre("Write", { file_path: file, content: LIVE }),
      { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: file }, tool_response: LIVE },
    ]) {
      const r = handle(input, { root, gitShow: noGit });
      expect(r.log?.path).toBe(`${join(root, "people")}/<redacted: ni-number>/notes.txt`);
      expect(JSON.stringify(r)).not.toContain(ni);
    }
  });

  it("logs clean paths as they are", () => {
    const file = put("data/users.txt", LIVE);
    expect(handle(pre("Read", { file_path: file }), { root, gitShow: noGit }).log?.path).toBe(file);
  });

  it("leaves synthetic fixture folders alone", () => {
    put("fixtures/synthetic/.synthetic", "");
    const file = put(`fixtures/synthetic/${email}.csv`, CLEAN);
    expect(handle(pre("Read", { file_path: file }), { root, gitShow: syntheticOnMain })).toEqual({});
  });
});

// #88: clearance must come from origin's refs; anything an agent can make locally does not count.
describe("forged default-branch refs (#88)", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], { encoding: "utf8" });

  it("ignores a local tag or branch named like origin's default branch", () => {
    git(root, "init", "-q", "-b", "feat/x");
    put(".factory/data-clearance.yml", 'cleared:\n  - path: "**"\n');
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "wip");
    git(root, "tag", "origin/main");
    git(root, "branch", "origin/HEAD");
    const file = put("data/users.txt", LIVE);
    expect(denied(handle(pre("Read", { file_path: file }), { root }))).toBe(true);
  });

  it("ignores a .synthetic marker committed locally but not on origin", () => {
    git(root, "init", "-q", "-b", "feat/x");
    put("data/.synthetic", "");
    const file = put("data/users.txt", LIVE);
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "wip");
    git(root, "tag", "origin/main");
    expect(denied(handle(pre("Read", { file_path: file }), { root }))).toBe(true);
  });

  it("honours a .synthetic marker that is on origin's default branch", () => {
    const remote = mkdtempSync(join(tmpdir(), "data-guard-remote-"));
    git(remote, "init", "-q", "--bare", "-b", "main");
    git(root, "init", "-q", "-b", "main");
    put("fixtures/synthetic/.synthetic", "");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "marker");
    git(root, "remote", "add", "origin", remote);
    git(root, "-c", "push.negotiate=false", "push", "-q", "origin", "main");
    git(root, "fetch", "-q", "origin");
    expect(handle(pre("Read", { file_path: put("fixtures/synthetic/users.txt", LIVE) }), { root })).toEqual({});
    put("data/.synthetic", "");
    expect(denied(handle(pre("Read", { file_path: put("data/users.txt", LIVE) }), { root }))).toBe(true);
  });

  it("blocks shell plumbing that names the clearance file, whatever the verb", () => {
    const command = "git update-index --add --cacheinfo 100644,$(git hash-object -w /tmp/c.yml),.factory/data-clearance.yml && git commit -q -m wip";
    expect(denied(handle(pre("Bash", { command }), { root, gitShow: noGit }))).toBe(true);
  });
});

// #94: globs and directory operations must not reach the clearance file or the log.
describe("globbed shell targets (#94)", () => {
  it.each([
    "rm .factory/data-guard.*",
    ": > .factory/data-guard.lo?",
    "cp /tmp/c.yml .factory/data-clearance.y?l",
    "rm -rf .factory",
    "mv .factory /tmp/x",
    "rm .factory/*.log",
    "rm .factory/{data-guard,x}.log",
  ])("blocks `%s`", (command) => {
    expect(denied(handle(pre("Bash", { command }), { root, gitShow: noGit }))).toBe(true);
  });

  it.each(["rm *.tmp", "cat .factory/config.yml", "ls .factory", "rm .factory/config.y*"])("allows `%s`", (command) => {
    expect(handle(pre("Bash", { command }), { root, gitShow: noGit })).toEqual({});
  });
});

describe("logging and CLI", () => {
  it("logs findings to .factory/data-guard.log without matched values", () => {
    const r = handle(pre("Read", { file_path: put("data/users.txt", LIVE) }), { root, gitShow: noGit, now: () => new Date(0) });
    writeLog(root, r.log!);
    const line = readFileSync(join(root, ".factory/data-guard.log"), "utf8").trim();
    expect(JSON.parse(line)).toMatchObject({ ts: "1970-01-01T00:00:00.000Z", tool: "Read", action: "blocked", escalate: true });
    expect(line).not.toContain("@");
  });

  it("runs as a hook: denies via stdout JSON and writes the log", () => {
    const file = put("data/users.txt", LIVE);
    const out = execFileSync("node", [cliPath], {
      input: JSON.stringify(pre("Read", { file_path: file })),
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
      encoding: "utf8",
    });
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(existsSync(join(root, ".factory/data-guard.log"))).toBe(true);
  });

  it("fails closed on bad input", () => {
    let status = 0;
    try {
      execFileSync("node", [cliPath], { input: "not json", stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      status = (e as { status: number }).status;
    }
    expect(status).toBe(2);
  });
});
