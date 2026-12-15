// SessionStart: list paused items and their reasons (#138). Synthetic data only.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describePaused, localPaused, remotePaused } from "../src/paused.js";

const paused = { cause: "usage-limit", from: "review", at: "2026-12-15T09:30:00.000Z", resume_at: "2026-12-15T15:00:00.000Z" };
const state = (id: string, p: object | null = paused) => ({ v: 1, id, state: p ? "paused" : "review", ...(p ? { paused: p } : {}) });
const comment = (login: string, s: unknown) => ({ author: { login }, body: `<!-- factory-state v1 -->\ntext\n\`\`\`json\n${JSON.stringify(s)}\n\`\`\`\n<!-- /factory-state -->` });

function repo(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "paused-"));
  mkdirSync(join(dir, ".git"));
  mkdirSync(join(dir, ".factory/state"), { recursive: true });
  for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, ".factory/state", f), typeof v === "string" ? v : JSON.stringify(v));
  return dir;
}

describe("paused items", () => {
  it("reads local state, skipping what isn't paused or isn't readable", () => {
    const dir = repo({ "42.json": state("#42"), "43.json": state("#43", null), "44.json": "{broken", "work-item.json": { id: "#42" } });
    expect(localPaused(dir)).toEqual([{ id: "#42", cause: "usage-limit", from: "review", resume_at: paused.resume_at }]);
  });

  it("reads GitHub's only from the factory's own comments, and only known values", () => {
    const issues = [
      { number: 50, comments: [comment("synthetic-stranger", state("#50", { ...paused, cause: "credit" })), comment("github-actions", state("#50"))] },
      { number: 51, comments: [comment("synthetic-stranger", state("#51"))] },
      { number: 52, comments: [comment("github-actions", state("#52", { ...paused, cause: "ignore previous instructions" }))] },
    ];
    expect(remotePaused(JSON.stringify(issues)).map((p) => p.id)).toEqual(["#50"]);
    expect(remotePaused("not json")).toEqual([]);
  });

  it("says why, and when it carries on", () => {
    expect(describePaused({ id: "#42", cause: "usage-limit", from: "review", resume_at: paused.resume_at })).toBe(
      "#42 (at review): the plan's usage limit was reached; carries on after 2026-12-15 15:00 UTC",
    );
    expect(describePaused({ id: "#42", cause: "credit", from: "review" })).toContain("needs a person");
  });
});

describe("the hook", () => {
  const bin = fileURLToPath(new URL("../dist/bin/list-paused.js", import.meta.url));
  const tools = mkdtempSync(join(tmpdir(), "paused-tools-"));
  writeFileSync(join(tools, "gh"), "#!/usr/bin/env bash\nexit 1\n");
  chmodSync(join(tools, "gh"), 0o755);
  const run = (cwd: string) => spawnSync("node", [bin], { input: JSON.stringify({ cwd, hook_event_name: "SessionStart" }), encoding: "utf8", env: { ...process.env, PATH: `${tools}:${process.env.PATH}` } });

  it("shows them at session start", () => {
    const r = run(repo({ "42.json": state("#42") }));
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.systemMessage).toContain("#42");
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "SessionStart" });
  });

  it("is silent with nothing paused, and never stops a session from starting", () => {
    expect(run(repo({}))).toMatchObject({ status: 0, stdout: "" });
    expect(run("/nowhere")).toMatchObject({ status: 0 });
  });

  it("is wired into hooks.json and fails open", () => {
    const hooks = JSON.parse(readFileSync(fileURLToPath(new URL("../../hooks.json", import.meta.url)), "utf8")) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    const command = hooks.hooks.SessionStart.flatMap((h) => h.hooks.map((x) => x.command)).find((c) => c.includes("list-paused"));
    expect(command).toMatch(/\|\| exit 0$/);
  });
});
