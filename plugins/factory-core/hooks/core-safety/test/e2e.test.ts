// Runs the committed dist/ hooks exactly as Claude Code would: JSON on stdin, exit code 2 blocks.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FAKE } from "./fake-secrets.js";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(pkg, "../..");

function hook(name: string, input: unknown, env: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const r = spawnSync("node", [join(pkg, "dist/bin", `${name}.js`)], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: merged as NodeJS.ProcessEnv,
  });
  return { code: r.status, stderr: r.stderr, stdout: r.stdout };
}

describe("hooks.json", () => {
  it("references only dist files that exist", () => {
    const config = readFileSync(join(pluginRoot, "hooks/hooks.json"), "utf8");
    const paths = [...config.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\\]+)/g)].map((m) => m[1]!);
    expect(paths.filter((p) => p.includes("core-safety/dist/")).length).toBeGreaterThanOrEqual(5);
    for (const p of paths) expect(existsSync(join(pluginRoot, p)), p).toBe(true);
  });

  // #116: the cap check runs on every subagent dispatch, so the model can't skip it.
  it("runs cost-cap before Task and Agent, failing closed", () => {
    const config = JSON.parse(readFileSync(join(pluginRoot, "hooks/hooks.json"), "utf8"));
    const entries = (config.hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ command: string }> }>).filter((e) =>
      e.hooks.some((h) => h.command.includes("core-safety/dist/bin/cost-cap.js")),
    );
    expect(entries).toHaveLength(1);
    const tools = entries[0]!.matcher.split("|");
    expect(tools).toEqual(expect.arrayContaining(["Task", "Agent"]));
    for (const h of entries[0]!.hooks) expect(h.command).toMatch(/\|\| exit 2$/);
  });
});

describe("compiled hooks over stdin", () => {
  const cwd = mkdtempSync(join(tmpdir(), "factory-e2e-"));

  it("secret-guard blocks with exit 2 and explains why", () => {
    const r = hook("secret-guard", { cwd, tool_name: "Write", tool_input: { file_path: "a.ts", content: FAKE.privateKeyHeader } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("[factory:secret-guard]");
  });

  it("protected-paths blocks the data clearance file", () => {
    const r = hook("protected-paths", { cwd, tool_name: "Write", tool_input: { file_path: join(cwd, ".factory/data-clearance.yml") } });
    expect(r.code).toBe(2);
  });

  it("git-safety blocks a force push and allows status", () => {
    expect(hook("git-safety", { cwd, tool_name: "Bash", tool_input: { command: "git push --force" } }).code).toBe(2);
    expect(hook("git-safety", { cwd, tool_name: "Bash", tool_input: { command: "git status" } }).code).toBe(0);
  });

  it("record-activity + require-tests share session state", () => {
    const session_id = `e2e-${process.pid}-${Date.now()}`;
    const env = { TMPDIR: cwd, TMP: cwd, TEMP: cwd };
    expect(hook("record-activity", { session_id, cwd, tool_name: "Edit", tool_input: { file_path: "x.ts" } }, env).code).toBe(0);
    expect(hook("require-tests", { session_id, cwd, hook_event_name: "Stop" }, env).code).toBe(2);
    expect(hook("record-activity", { session_id, cwd, tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: {} }, env).code).toBe(0);
    expect(hook("require-tests", { session_id, cwd, hook_event_name: "Stop" }, env).code).toBe(0);
  });

  // #90: reproduced with the compiled hook; the agent has run `cd src`.
  it("protected-paths still blocks CI edits when cwd is a subfolder", () => {
    const repo = mkdtempSync(join(tmpdir(), "factory-e2e-repo-"));
    spawnSync("git", ["init", "-q", repo]);
    mkdirSync(join(repo, "src"));
    const ci = { tool_name: "Write", tool_input: { file_path: join(repo, ".github/workflows/ci.yml"), content: "x" } };
    expect(hook("protected-paths", { cwd: repo, ...ci }, { CLAUDE_PROJECT_DIR: undefined }).code).toBe(2);
    expect(hook("protected-paths", { cwd: join(repo, "src"), ...ci }, { CLAUDE_PROJECT_DIR: undefined }).code).toBe(2);
    expect(hook("protected-paths", { cwd: join(repo, "src"), ...ci }, { CLAUDE_PROJECT_DIR: repo }).code).toBe(2);
  });

  // #88: step 3 of the reproduction.
  it("git-safety blocks moving origin's refs", () => {
    for (const command of ["git update-ref refs/remotes/origin/HEAD HEAD", "git symbolic-ref refs/remotes/origin/HEAD refs/heads/x"]) {
      expect(hook("git-safety", { cwd, tool_name: "Bash", tool_input: { command } }).code).toBe(2);
    }
  });

  // #116 reproduction with the compiled hook: 210,000 hook-recorded tokens, cap 200,000, fix round 2.
  it("cost-cap blocks the fixer dispatch once the work item is over its cap", () => {
    const repo = mkdtempSync(join(tmpdir(), "factory-e2e-cap-"));
    spawnSync("git", ["init", "-q", "-b", "feat/116-x", repo]);
    mkdirSync(join(repo, ".factory/state"), { recursive: true });
    writeFileSync(join(repo, ".factory/config.yml"), "caps:\n  max_tokens_per_task: 200000\n");
    writeFileSync(join(repo, ".factory/state/work-item.json"), JSON.stringify({ id: "#116", fix_rounds: 2 }));
    const row = (input: number) =>
      JSON.stringify({ timestamp: "2026-12-14T20:00:00.000Z", work_item: "#116", stage: "fix", task: "fixer", model: "m",
        tokens: { input, output: 0, cache_read: 0, cache_write: 0 }, outcome: "ok" });
    writeFileSync(join(repo, ".factory/usage.jsonl"), `${row(120_000)}\n${row(90_000)}\n`);
    const task = { cwd: repo, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { subagent_type: "fixer", prompt: "x" } };
    const over = hook("cost-cap", task, { CLAUDE_PROJECT_DIR: undefined });
    expect(over.code).toBe(2);
    expect(over.stderr).toContain('"guard":"cost-cap"');
    writeFileSync(join(repo, ".factory/usage.jsonl"), `${row(120_000)}\n`);
    expect(hook("cost-cap", task, { CLAUDE_PROJECT_DIR: undefined }).code).toBe(0);
  });

  it("fails closed on unreadable input", () => {
    expect(hook("git-safety", "not json").code).toBe(2);
  });
});
