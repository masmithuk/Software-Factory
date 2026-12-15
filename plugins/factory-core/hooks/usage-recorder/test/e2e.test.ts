// Runs the committed dist/ hook as Claude Code would, and checks it fails OPEN:
// whatever goes wrong, it exits 0 (never blocks a Stop) and flags the problem.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { usageLogFile } from "../src/usage-log.js";

const pkg = join(import.meta.dirname, "..");
const pluginRoot = join(pkg, "../..");
const fixtures = join(import.meta.dirname, "fixtures");

// The log and the recorder's bookkeeping live in the home folder (#142).
const home = mkdtempSync(join(tmpdir(), "usage-e2e-home-"));
process.env.HOME = home;

function run(input: unknown, opts: { dist?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync("node", [join(opts.dist ?? join(pkg, "dist"), "bin/record-usage.js")], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", ...opts.env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "usage-e2e-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
  mkdirSync(join(root, ".factory/state"), { recursive: true });
  writeFileSync(join(root, ".factory/state/work-item.json"), '{"id":"#52"}');
  return root;
}

const log = (root: string) => readFileSync(usageLogFile(root), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("hooks.json", () => {
  const config = JSON.parse(readFileSync(join(pluginRoot, "hooks/hooks.json"), "utf8")) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  const commands = (event: string) => config.hooks[event]!.flatMap((g) => g.hooks.map((h) => h.command));

  it.each(["Stop", "SubagentStop"])("runs the recorder on %s and never lets it block", (event) => {
    const mine = commands(event).filter((c) => c.includes("usage-recorder/dist/bin/record-usage.js"));
    expect(mine).toEqual([`node "\${CLAUDE_PLUGIN_ROOT}/hooks/usage-recorder/dist/bin/record-usage.js" || exit 0`]);
  });
});

describe("compiled hook over stdin", () => {
  it("appends the right rows for a sample transcript and stays quiet", () => {
    const root = repo();
    const r = run({ session_id: "s1", cwd: root, hook_event_name: "Stop", transcript_path: join(fixtures, "session.jsonl") });
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(log(root).map((e) => [e.work_item, e.model, e.tokens, e.outcome])).toEqual([
      ["#52", "claude-sonnet-test", { input: 120, output: 50, cache_read: 2100, cache_write: 50 }, "ok"],
      ["#52", "claude-haiku-test", { input: 7, output: 3, cache_read: 0, cache_write: 0 }, "ok"],
    ]);
  });

  it("records usage_unknown for a transcript without usage, and flags it", () => {
    const root = repo();
    const r = run({ session_id: "s2", cwd: root, hook_event_name: "Stop", transcript_path: join(fixtures, "no-usage.jsonl") });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/^\[factory:usage\].*usage_unknown.*fails open/);
    expect(log(root).map((e) => e.outcome)).toEqual(["usage_unknown"]);
  });

  it.each([
    ["unparseable input", "{not json"],
    ["no repo", { cwd: mkdtempSync(join(tmpdir(), "usage-norepo-")), hook_event_name: "Stop" }],
  ])("exits 0 and flags on %s", (_, input) => {
    const r = run(input);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/\[factory:usage\].*Not blocking/);
  });

  it("exits 0 and flags when the log can't be written", () => {
    const root = repo();
    const HOME = mkdtempSync(join(tmpdir(), "usage-e2e-home-"));
    writeFileSync(join(HOME, ".software-factory"), "a file where the folder should be");
    const r = run({ session_id: "s3", cwd: root, hook_event_name: "Stop", transcript_path: join(fixtures, "session.jsonl") }, { env: { HOME } });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/\[factory:usage\] Hook failed to load or run/);
  });

  describe("with a broken dist/", () => {
    const broken = (mutate: (dist: string) => void) => {
      const dist = mkdtempSync(join(tmpdir(), "usage-dist-"));
      cpSync(join(pkg, "dist"), dist, { recursive: true });
      mutate(dist);
      return dist;
    };

    it.each([
      ["a module that won't load", (d: string) => writeFileSync(join(d, "record.js"), "this is not javascript(")],
      ["a module that throws", (d: string) => writeFileSync(join(d, "record.js"), "throw new Error('boom');")],
      ["a hook that exits 2", (d: string) => writeFileSync(join(d, "record.js"), "process.exit(2);")],
      ["a hook that hangs", (d: string) => writeFileSync(join(d, "record.js"), "await new Promise(() => setInterval(() => {}, 1000));")],
    ])("still exits 0 on %s", (_, mutate) => {
      const r = run({ cwd: repo(), hook_event_name: "Stop" }, { dist: broken(mutate), env: { FACTORY_HOOK_WATCHDOG_MS: "500" } });
      expect(r.code).toBe(0);
      expect(r.stderr).toMatch(/\[factory:usage\].*Not blocking/);
    });
  });
});
