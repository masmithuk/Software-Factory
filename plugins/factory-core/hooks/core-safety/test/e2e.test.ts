// Runs the committed dist/ hooks exactly as Claude Code would: JSON on stdin, exit code 2 blocks.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FAKE } from "./fake-secrets.js";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(pkg, "../..");

function hook(name: string, input: unknown, env: Record<string, string> = {}) {
  const r = spawnSync("node", [join(pkg, "dist/bin", `${name}.js`)], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, ...env },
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

  it("fails closed on unreadable input", () => {
    expect(hook("git-safety", "not json").code).toBe(2);
  });
});
