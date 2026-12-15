// All fixture data is synthetic. No live data.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import type { UsageEntry } from "../src/contracts.js";
import { buildEscalationIssue } from "../src/escalation.js";
import { newWorkItem, transition, type WorkItem } from "../src/state.js";
import {
  appendUsage,
  assertUnderCap,
  cappedTokens,
  type CapCheck,
  checkCap,
  readUsage,
  recordUsage,
  summariseUsage,
  workItemTokens,
} from "../src/usage.js";
import { usageLogFile } from "../src/usage-log.js";

const NOW = new Date("2026-12-11T12:00:00Z");

function cfg(cap: number): FactoryConfig {
  return { ...DEFAULT_CONFIG, caps: { max_tokens_per_task: cap } };
}

function run(extra: Partial<UsageEntry> = {}): UsageEntry {
  return {
    timestamp: "2026-12-11T12:00:00.000Z",
    work_item: "#16",
    stage: "build",
    task: "implement",
    model: "sonnet",
    tokens: { input: 600, output: 400 },
    outcome: "ok",
    ...extra,
  };
}

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "usage-"));
  // The log lives in the home folder, outside the repo (#142).
  const home = join(dir, "home");
  dir = join(dir, "repo");
  await mkdir(home);
  await mkdir(dir);
  vi.stubEnv("HOME", home);
  file = usageLogFile(dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dirname(dir), { recursive: true, force: true });
});

describe("cappedTokens", () => {
  it("counts input, output and cache writes but not cache reads", () => {
    expect(cappedTokens({ input: 10, output: 5, cache_read: 1000, cache_write: 3 })).toBe(18);
  });
});

describe("usage log", () => {
  it("treats a missing log as empty", async () => {
    expect(await readUsage(file)).toEqual([]);
  });

  it("appends one validated line per run, creating the folder", async () => {
    await appendUsage(file, run());
    await appendUsage(file, run({ stage: "review", task: "review", context_loaded: ["docs/INDEX.md"] }));
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(await readUsage(file)).toHaveLength(2);
  });

  it("refuses an entry that breaks the contract", async () => {
    await expect(appendUsage(file, run({ tokens: { input: -1, output: 0 } }))).rejects.toThrow(/invalid usage entry/);
    await expect(readUsage(file)).resolves.toEqual([]);
  });

  it("reports a corrupt line with its line number", async () => {
    await appendUsage(file, run());
    await writeFile(file, `${await readFile(file, "utf8")}not json\n`);
    await expect(readUsage(file)).rejects.toThrow(/line 2/);
  });

  it("totals tokens per work item", () => {
    const entries = [run(), run({ work_item: "#17" }), run({ tokens: { input: 1, output: 1, cache_write: 8 } })];
    expect(workItemTokens(entries, "#16")).toBe(1010);
    expect(workItemTokens(entries, "#17")).toBe(1000);
  });
});

describe("checkCap", () => {
  it("is quiet under the cap and trips on reaching it", () => {
    expect(checkCap("#16", 999, cfg(1000))).toBeUndefined();
    expect(checkCap("#16", 1000, cfg(1000))).toMatchObject({ type: "guard_tripped", guard: "cost-cap" });
  });
});

describe("recordUsage", () => {
  it("records runs under the cap without an event", async () => {
    const r = await recordUsage(file, run(), cfg(5000));
    expect(r).toMatchObject({ total_tokens: 1000, cap: 5000, entry: { outcome: "ok" } });
    expect(r.event).toBeUndefined();
  });

  it("counts every run of the work item, not just the last", async () => {
    await recordUsage(file, run(), cfg(2500));
    await recordUsage(file, run({ work_item: "#17" }), cfg(2500));
    const second = await recordUsage(file, run({ stage: "fix", task: "fix-round-1" }), cfg(2500));
    expect(second.total_tokens).toBe(2000);
    expect(second.event).toBeUndefined();
    const third = await recordUsage(file, run({ stage: "review", task: "re-review" }), cfg(2500));
    expect(third.total_tokens).toBe(3000);
    expect(third.event).toBeDefined();
  });

  it("marks the run that hits the cap as cap-hit, and keeps a failed outcome", async () => {
    const hit = await recordUsage(file, run({ tokens: { input: 900, output: 200 } }), cfg(1000));
    expect(hit.entry.outcome).toBe("cap-hit");
    const failed = await recordUsage(file, run({ outcome: "failed" }), cfg(1000));
    expect(failed.entry.outcome).toBe("failed");
    expect((await readUsage(file)).map((e) => e.outcome)).toEqual(["cap-hit", "failed"]);
  });

  it("escalates on a cap breach: the item blocks with cost-cap and raises an issue", async () => {
    let item: WorkItem = { ...newWorkItem("#16"), state: "fixing", fix_rounds: 1 };
    await recordUsage(file, run({ tokens: { input: 150_000, output: 20_000 } }), DEFAULT_CONFIG);
    const r = await recordUsage(file, run({ stage: "fix", tokens: { input: 30_000, output: 5_000 } }), DEFAULT_CONFIG);
    expect(r.event).toBeDefined();

    const t = transition(item, r.event!, DEFAULT_CONFIG, NOW);
    if (!t.ok) throw new Error(t.error);
    item = t.item;
    expect(item.state).toBe("blocked");
    expect(item.blocked).toMatchObject({ reason: "cost-cap", notify: true, from: "fixing" });
    expect(item.blocked?.detail).toContain("205000");

    const issue = buildEscalationIssue(item);
    expect(issue?.title).toContain("cost cap hit");
  });

  it("blocks but does not notify when on_cost_cap is off", async () => {
    const config: FactoryConfig = {
      ...cfg(100),
      escalation: { ...DEFAULT_CONFIG.escalation, on_cost_cap: false },
    };
    const r = await recordUsage(file, run(), config);
    const t = transition({ ...newWorkItem("#16"), state: "building" }, r.event!, config, NOW);
    if (!t.ok) throw new Error(t.error);
    expect(t.item.blocked).toMatchObject({ reason: "cost-cap", notify: false });
  });
});

describe("summariseUsage", () => {
  it("counts usage_unknown runs instead of dropping them (#52)", () => {
    const s = summariseUsage([
      run(),
      run({ outcome: "usage_unknown", model: "unknown", tokens: { input: 0, output: 0 } }),
      run({ outcome: "failed", tokens: { input: 10, output: 5, cache_read: 999 } }),
    ]);
    expect(s).toEqual({ runs: 3, tokens: 1015, by_outcome: { ok: 1, usage_unknown: 1, failed: 1 }, usage_unknown: 1 });
  });

  it("is all zeros for an empty log", () => {
    expect(summariseUsage([])).toEqual({ runs: 0, tokens: 0, by_outcome: {}, usage_unknown: 0 });
  });
});

describe("usage-recorder hook rows (#52)", () => {
  const hookDir = fileURLToPath(new URL("../../plugins/factory-core/hooks/usage-recorder/", import.meta.url));

  it.each(["session.jsonl", "no-usage.jsonl"])("rows the compiled hook writes for %s pass the usage-entry contract", async (fixture) => {
    await mkdir(join(dir, ".git"));
    await mkdir(join(dir, ".factory/state"), { recursive: true });
    await writeFile(join(dir, ".factory/state/work-item.json"), '{"id":"#52"}');
    const r = spawnSync("node", [join(hookDir, "dist/bin/record-usage.js")], {
      input: JSON.stringify({ session_id: fixture, cwd: dir, hook_event_name: "Stop", transcript_path: join(hookDir, "test/fixtures", fixture) }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: "" },
    });
    expect(r.status).toBe(0);
    const entries = await readUsage(file); // throws if any line breaks the contract
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.work_item === "#52")).toBe(true);
  });
});

// #71: the cap must be checked before a call, and must count rows the usage-recorder
// hook appends straight to the log (they never pass through recordUsage).
describe("assertUnderCap: pre-call cap check (#71)", () => {
  /** A row as the hook writes it: appended directly, outcome ok, no cap check. */
  const hookRow = (input: number, output: number) =>
    `${JSON.stringify({
      timestamp: "2026-12-11T12:00:00.000Z",
      work_item: "#16",
      stage: "fix",
      task: "fixer",
      model: "claude-sonnet-test",
      tokens: { input, output, cache_read: 9999, cache_write: 0 },
      outcome: "ok",
    })}\n`;

  /** The refusal's event; fails the test if the call was allowed. */
  function refused(r: CapCheck) {
    if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r)}`);
    return r;
  }

  async function writeLog(text: string) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
  }

  it("blocks the next call when hook-written rows already exceed the cap", async () => {
    await writeLog(hookRow(100_000, 5_000) + hookRow(100_000, 5_000)); // 210,000 capped tokens
    const r = refused(await assertUnderCap(dir, "#16", cfg(200_000)));
    expect(r.event).toMatchObject({ type: "guard_tripped", guard: "cost-cap" });
    expect(r.total).toBe(210_000);

    // The orchestrator turns the event into a cost-cap block before dispatching.
    const t = transition({ ...newWorkItem("#16"), state: "fixing" } as WorkItem, r.event, cfg(200_000), NOW);
    expect(t.ok && t.item.state).toBe("blocked");
    expect(t.ok && t.item.blocked?.reason).toBe("cost-cap");
  });

  it("blocks at exactly the cap", async () => {
    await writeLog(hookRow(150_000, 50_000));
    expect((await assertUnderCap(dir, "#16", cfg(200_000))).ok).toBe(false);
  });

  it("allows the call under the cap, counting only this work item", async () => {
    await writeLog(hookRow(1_000, 0) + hookRow(500_000, 0).replace('"#16"', '"#17"'));
    const r = await assertUnderCap(dir, "#16", cfg(200_000));
    expect(r).toEqual({ ok: true, total: 1_000, cap: 200_000 });
  });

  it("treats a missing log as nothing spent", async () => {
    expect(await assertUnderCap(dir, "#16", cfg(200_000))).toEqual({ ok: true, total: 0, cap: 200_000 });
  });

  it("fails closed when the log has a bad line", async () => {
    await writeLog(hookRow(1, 1) + "{not json\n");
    const r = refused(await assertUnderCap(dir, "#16", cfg(200_000)));
    expect(r.event).toMatchObject({ type: "guard_tripped", guard: "cost-cap" });
    expect(r.event.type === "guard_tripped" && r.event.detail).toMatch(/could not read/);
  });

  it("fails closed when the log can't be read at all", async () => {
    await mkdir(file, { recursive: true }); // a directory where the file should be
    const r = refused(await assertUnderCap(dir, "#16", cfg(200_000)));
    expect(r.event).toMatchObject({ guard: "cost-cap" });
  });

  it("factory.yml runs `usage check` before the reviewer's claude -p call", async () => {
    const wf = await readFile(fileURLToPath(new URL("../../.github/workflows/factory.yml", import.meta.url)), "utf8");
    const check = wf.indexOf("bin/usage.js\" check");
    const call = wf.indexOf("claude -p");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(call);
  });
});
