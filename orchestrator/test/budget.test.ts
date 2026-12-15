// The factory's own monthly token budget (#138). All data is synthetic.
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { budgetPeriod, checkBudget } from "../src/budget.js";
import { DEFAULT_CONFIG, validateConfig, type FactoryConfig } from "../src/config.js";
import type { UsageEntry } from "../src/contracts.js";
import { assertUnderCap } from "../src/usage.js";
import { usageLogFile } from "../src/usage-log.js";

const NOW = new Date("2026-12-15T09:30:00Z");
const cfg = (monthly: number | null, warn = 80, cap = 200_000): FactoryConfig => ({
  ...DEFAULT_CONFIG, caps: { max_tokens_per_task: cap }, budget: { monthly_tokens: monthly, warn_at_percent: warn },
});
const row = (input: number, timestamp = "2026-12-10T09:00:00Z", work_item: `#${number}` = "#7"): UsageEntry => ({
  timestamp, work_item, stage: "review", task: "review", model: "sonnet", tokens: { input, output: 0, cache_read: 1e9 }, outcome: "ok",
});

describe("checkBudget", () => {
  it("is off by default", () => {
    expect(DEFAULT_CONFIG.budget).toEqual({ monthly_tokens: null, warn_at_percent: 80 });
    expect(checkBudget([row(1e9)], DEFAULT_CONFIG, NOW)).toBeUndefined();
  });

  it("counts every ticket's tokens this calendar month (UTC), not last month's", () => {
    const r = checkBudget([row(300), row(200, "2026-12-01T00:00:00Z", "#8"), row(5_000, "2026-11-30T23:59:59Z")], cfg(1_000), NOW);
    expect(r).toMatchObject({ spent: 500, budget: 1_000, over: false, warn: false });
  });

  it("warns from 80%, or from the configured share", () => {
    expect(checkBudget([row(799)], cfg(1_000), NOW)?.warn).toBe(false);
    expect(checkBudget([row(800)], cfg(1_000), NOW)?.warn).toBe(true);
    expect(checkBudget([row(500)], cfg(1_000, 50), NOW)?.warn).toBe(true);
  });

  it("is reached at 100% and resumes when the next month starts", () => {
    expect(checkBudget([row(1_000)], cfg(1_000), NOW)).toMatchObject({ over: true, period: "2026-12", resume_at: "2027-01-01T00:00:00.000Z" });
    expect(budgetPeriod(new Date("2026-02-28T23:59:59Z")).end.toISOString()).toBe("2026-03-01T00:00:00.000Z");
  });

  it("rejects settings that make no sense", () => {
    for (const budget of [{ monthly_tokens: 0 }, { monthly_tokens: -5 }, { monthly_tokens: "lots" }, { warn_at_percent: 0 }, { warn_at_percent: 101 }]) {
      expect(validateConfig({ budget }).ok, JSON.stringify(budget)).toBe(false);
    }
    expect(validateConfig({ budget: { monthly_tokens: null } }).ok).toBe(true);
  });
});

describe("the pre-call check", () => {
  afterEach(() => vi.unstubAllEnvs());
  async function check(rows: UsageEntry[], config: FactoryConfig) {
    const base = await mkdtemp(join(tmpdir(), "budget-"));
    const dir = join(base, "repo");
    await mkdir(dir);
    await mkdir(join(base, "home"));
    vi.stubEnv("HOME", join(base, "home")); // the usage log lives in the home folder (#142)
    await mkdir(dirname(usageLogFile(dir)), { recursive: true });
    await writeFile(usageLogFile(dir), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
    return assertUnderCap(dir, "#7", config, NOW);
  }

  it("pauses, not blocks, when the budget is spent", async () => {
    const r = await check([row(900, undefined, "#8"), row(100)], cfg(1_000));
    expect(r).toMatchObject({ ok: false, event: { type: "pause", cause: "budget", resume_at: "2027-01-01T00:00:00.000Z" } });
  });

  it("still blocks on the per-task cap, even when the budget is spent too", async () => {
    const r = await check([row(1_000)], cfg(1_000, 80, 1_000));
    expect(r).toMatchObject({ ok: false, event: { type: "guard_tripped", guard: "cost-cap" } });
  });

  it("passes with a warning from 80%", async () => {
    const r = await check([row(850)], cfg(1_000));
    expect(r).toMatchObject({ ok: true, budget: { warn: true, spent: 850 } });
  });
});
