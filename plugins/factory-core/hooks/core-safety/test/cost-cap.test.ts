// #116: the cost cap must be checked before every subagent dispatch, where the
// usage-recorder hook writes the rows, not only in the CI reviewer step.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_TOKENS_PER_TASK, DISPATCH_TOOLS, costCap, parseMaxTokensPerTask } from "../src/cost-cap.js";
import type { HookInput } from "../src/types.js";
import { usageLogFile } from "../src/usage-log.js";
import { activeWorkItem, realFs } from "../src/work-item.js";

const ROOT = "/repo";
const ITEM = "#116";

/** A row as the usage-recorder hook writes it (plugins/factory-core/hooks/usage-recorder/src/record.ts). */
function hookRow(work_item: string, input: number, output = 0, extra: { cache_read?: number; cache_write?: number } = {}) {
  return {
    timestamp: "2026-12-14T20:00:00.000Z",
    work_item,
    stage: "fix",
    task: "fixer",
    model: "claude-sonnet",
    tokens: { input, output, cache_read: extra.cache_read ?? 0, cache_write: extra.cache_write ?? 0 },
    outcome: "ok",
  };
}

interface Repo {
  config?: string;
  workItem?: unknown;
  branch?: string;
  log?: string;
}

function run(input: Partial<HookInput>, repo: Repo) {
  const files: Record<string, string> = {};
  if (repo.workItem !== undefined) files[`${ROOT}/.factory/state/work-item.json`] = JSON.stringify(repo.workItem);
  if (repo.branch !== undefined) files[`${ROOT}/.git/HEAD`] = `ref: refs/heads/${repo.branch}\n`;
  if (repo.log !== undefined) files["/home/log"] = repo.log;
  return costCap(
    { cwd: ROOT, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { subagent_type: "fixer", prompt: "…" }, ...input },
    {
      readFile: (p) => files[p],
      projectDir: () => ROOT,
      usageLogFile: () => "/home/log",
      trustedConfig: () => repo.config,
    },
  );
}

/** Stands for a log that is there but can't be read (#143). */
const UNREADABLE = "(unreadable)";
const jsonl = (rows: unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const CAP_200K = "caps:\n  max_tokens_per_task: 200000\n";

describe("the monthly budget (#138)", () => {
  const at = (timestamp: string, input: number, id = "#7") => ({ ...hookRow(id, input), timestamp });
  const NOW = () => new Date("2026-12-15T09:30:00Z");
  const go = (config: string, rows: unknown[]) => {
    const files: Record<string, string> = {
      "/home/log": jsonl(rows), [`${ROOT}/.factory/state/work-item.json`]: JSON.stringify({ id: ITEM }),
    };
    return costCap(
      { cwd: ROOT, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { subagent_type: "fixer" } },
      {
        readFile: (p) => files[p], now: NOW,
        projectDir: () => ROOT, usageLogFile: () => "/home/log", trustedConfig: () => config,
      },
    );
  };
  const BUDGET = "budget:\n  monthly_tokens: 1000   # all tickets\n";

  it("refuses a dispatch once every ticket's spend this month reaches it, with a pause event", () => {
    const r = go(BUDGET, [at("2026-12-02T00:00:00Z", 600), at("2026-12-03T00:00:00Z", 400, ITEM)]);
    expect(r.decision).toBe("block");
    expect(JSON.stringify(r)).toContain('\\"type\\":\\"pause\\",\\"cause\\":\\"budget\\",\\"resume_at\\":\\"2027-01-01T00:00:00.000Z\\"');
  });

  it("doesn't count last month, and is off when unset or null", () => {
    expect(go(BUDGET, [at("2026-11-30T23:59:59Z", 5_000)]).decision).toBe("allow");
    for (const c of ["", "budget:\n  monthly_tokens: null\n", "budget: { monthly_tokens: null, warn_at_percent: 50 }\n"]) {
      expect(go(c, [at("2026-12-02T00:00:00Z", 5_000)]).decision, c).toBe("allow");
    }
  });

  it("fails closed on a budget it can't read", () => {
    expect(go("budget:\n  monthly_tokens: lots\n", []).decision).toBe("block");
  });

  it("the per-task cap is checked first, and still blocks", () => {
    const r = go(`${BUDGET}caps:\n  max_tokens_per_task: 500\n`, [at("2026-12-02T00:00:00Z", 2_000, ITEM)]);
    expect(JSON.stringify(r)).toContain("guard_tripped");
  });

  it("reads the log only from its trusted location: one left at the old in-repo path is ignored (#142)", async () => {
    const orchestrator = join(dirname(fileURLToPath(import.meta.url)), "../../../../../orchestrator/src");
    const { assertUnderCap } = await import(join(orchestrator, "usage.ts"));
    const { parseConfig } = await import(join(orchestrator, "config.ts"));
    const base = mkdtempSync(join(tmpdir(), "budget-log-"));
    try {
      const root = join(base, "repo");
      for (const d of ["home", "repo/.git", "repo/.factory"]) mkdirSync(join(base, d), { recursive: true });
      vi.stubEnv("HOME", join(base, "home"));
      writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/feat/116-x\n");
      const trusted = usageLogFile(root);
      const old = join(root, ".factory/usage.jsonl");
      mkdirSync(dirname(trusted), { recursive: true });
      const spent = (tokens: number) => jsonl([at("2026-12-02T00:00:00Z", tokens)]);
      const decide = async () => ({
        // The hook's real file reads and log path; only the merged config and the clock are given.
        hook: costCap(
          { cwd: root, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { subagent_type: "fixer" } },
          { ...realFs, projectDir: () => root, usageLogFile, trustedConfig: () => BUDGET, now: NOW },
        ),
        check: await assertUnderCap(root, ITEM, parseConfig(BUDGET, "c.yml"), NOW()),
      });

      // Over budget in the old log only: nothing is refused, and none of it is counted.
      writeFileSync(old, spent(5_000));
      writeFileSync(trusted, spent(10));
      const ignored = await decide();
      expect(ignored.hook.decision).toBe("allow");
      expect(ignored.check).toMatchObject({ ok: true, budget: { spent: 10 } });

      // Over budget in the trusted log: an old log that says otherwise doesn't hide it.
      writeFileSync(old, spent(10));
      writeFileSync(trusted, spent(5_000));
      const counted = await decide();
      expect(JSON.stringify(counted.hook)).toContain("5000 tokens used this month");
      expect(counted.check).toMatchObject({ ok: false, budget: { spent: 5_000 }, event: { type: "pause", cause: "budget" } });
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("#116 reproduction: fix round 2 over the cap", () => {
  // The reviewer's exact steps: cap 200,000; 210,000 capped tokens already logged for the
  // work item, all from hook rows; the fix skill briefs the `fixer` subagent for round 2.
  const repo: Repo = {
    config: CAP_200K,
    workItem: { id: ITEM, tier: "medium", fix_rounds: 2 },
    log: jsonl([hookRow(ITEM, 100_000, 20_000), hookRow(ITEM, 80_000, 10_000)]),
  };

  it("blocks the fixer dispatch and hands back the cost-cap event", () => {
    const r = run({}, repo);
    expect(r.decision).toBe("block");
    if (r.decision !== "block") return;
    expect(r.reason).toContain("[factory:cost-cap]");
    expect(r.reason).toContain("210000");
    const event = JSON.parse(/(\{"type":"guard_tripped".*?\})/.exec(r.reason)![1]!);
    expect(event).toEqual({ type: "guard_tripped", guard: "cost-cap", detail: `${ITEM} used 210000 tokens; cap is 200000 (caps.max_tokens_per_task)` });
  });

  it("variant: also blocks the reviewer dispatch for the next review", () => {
    expect(run({ tool_input: { subagent_type: "reviewer", prompt: "…" } }, repo).decision).toBe("block");
  });

  it("variant: blocks any subagent, through either dispatch tool name", () => {
    expect(DISPATCH_TOOLS).toEqual(expect.arrayContaining(["Task", "Agent"]));
    for (const tool_name of DISPATCH_TOOLS) {
      for (const subagent_type of ["planner", "builder", "general-purpose", "factory-core:fixer"]) {
        expect(run({ tool_name, tool_input: { subagent_type } }, repo).decision, `${tool_name}/${subagent_type}`).toBe("block");
      }
    }
  });
});

describe("cost-cap boundaries", () => {
  const at = (total: number): Repo => ({ config: CAP_200K, workItem: { id: ITEM }, log: jsonl([hookRow(ITEM, total)]) });

  it("variant: refuses at exactly the cap and allows one token under it", () => {
    expect(run({}, at(200_000)).decision).toBe("block");
    expect(run({}, at(199_999)).decision).toBe("allow");
  });

  it("variant: with no orchestrator file, counts the shared no-ticket total, not the branch's ticket (#160)", () => {
    const at = (id: string) => run({}, { config: CAP_200K, branch: "feat/116-cost-cap", log: jsonl([hookRow(id, 250_000)]) });
    expect(at("#0").decision).toBe("block");
    expect(at(ITEM).decision).toBe("allow");
  });

  it("counts only this work item's rows, and leaves cache reads out (same as the orchestrator)", () => {
    const log = jsonl([hookRow("#7", 500_000), hookRow(ITEM, 100_000, 0, { cache_read: 900_000, cache_write: 50_000 })]);
    expect(run({}, { config: CAP_200K, workItem: { id: ITEM }, log }).decision).toBe("allow");
    const over = jsonl([hookRow(ITEM, 100_000, 0, { cache_write: 100_000 })]);
    expect(run({}, { config: CAP_200K, workItem: { id: ITEM }, log: over }).decision).toBe("block");
  });

  it("uses the default cap when the repo has no config", () => {
    expect(run({}, { workItem: { id: ITEM }, log: jsonl([hookRow(ITEM, DEFAULT_MAX_TOKENS_PER_TASK)]) }).decision).toBe("block");
    expect(run({}, { workItem: { id: ITEM }, log: jsonl([hookRow(ITEM, DEFAULT_MAX_TOKENS_PER_TASK - 1)]) }).decision).toBe("allow");
  });

  it("allows when the log is empty or missing", () => {
    expect(run({}, { config: CAP_200K, workItem: { id: ITEM } }).decision).toBe("allow");
    expect(run({}, { config: CAP_200K, workItem: { id: ITEM }, log: "" }).decision).toBe("allow");
  });
});

describe("cost-cap fails closed", () => {
  it("variant: blocks when a log line is not a usage row", () => {
    for (const bad of ["{not json\n", `${JSON.stringify({ work_item: ITEM, tokens: { input: "lots", output: 1 } })}\n`, "[]\n"]) {
      const r = run({}, { config: CAP_200K, workItem: { id: ITEM }, log: jsonl([hookRow(ITEM, 1)]) + bad });
      expect(r.decision, bad).toBe("block");
    }
  });

  it("variant: blocks when the cap in config can't be read", () => {
    for (const config of ["caps:\n  max_tokens_per_task: lots\n", "caps:\n  max_tokens_per_task: 0\n", "caps:\n  max_tokens_per_task: 1.5\n"]) {
      expect(run({}, { config, workItem: { id: ITEM } }).decision, config).toBe("block");
    }
  });

  it("with no work item, another ticket's spend is not counted", () => {
    expect(run({}, { config: CAP_200K, branch: "docs/topic", log: jsonl([hookRow(ITEM, 999_999)]) }).decision).toBe("allow");
  });

  it("ignores tools that don't dispatch a model", () => {
    const repo: Repo = { config: CAP_200K, workItem: { id: ITEM }, log: jsonl([hookRow(ITEM, 999_999)]) };
    expect(run({ tool_name: "Read", tool_input: { file_path: "a" } }, repo).decision).toBe("allow");
  });
});

describe("parseMaxTokensPerTask", () => {
  it("reads block style, comments and quotes; undefined when absent", () => {
    expect(parseMaxTokensPerTask("edition: lite\ncaps:\n  # per item\n  max_tokens_per_task: 150000 # tokens\n")).toBe(150_000);
    expect(parseMaxTokensPerTask("caps:\n  max_tokens_per_task: \"90000\"\n")).toBe(90_000);
    expect(parseMaxTokensPerTask("caps: { max_tokens_per_task: 120000 }\n")).toBe(120_000);
    expect(parseMaxTokensPerTask("edition: lite\n")).toBeUndefined();
    expect(parseMaxTokensPerTask("a: 1 # caps.max_tokens_per_task\n")).toBeUndefined();
    // Not under caps: the loader refuses this file too, so don't guess.
    expect(() => parseMaxTokensPerTask("other:\n  max_tokens_per_task: 5\n")).toThrow(/can't read/);
  });
});

// Drift guards against the orchestrator and the usage recorder (imported at test time only).
describe("agrees with the orchestrator (#71) and the usage recorder (#52)", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  it.each([
    ["tools.ts", "plugins/factory-core/hooks/data-guard"],
    ["usage-log.ts", "plugins/factory-core/hooks/usage-recorder"],
    ["usage-log.ts", "orchestrator"],
    ["trusted-file.ts", "plugins/factory-core/hooks/data-guard"],
    ["trusted-file.ts", "orchestrator"],
  ])("%s is the same file in %s", (file, other) => {
    expect(readFileSync(join(repo, other, "src", file), "utf8")).toBe(readFileSync(join(repo, "plugins/factory-core/hooks/core-safety/src", file), "utf8"));
  });

  it("default cap matches DEFAULT_CONFIG", async () => {
    const { DEFAULT_CONFIG } = await import(join(repo, "orchestrator/src/config.ts"));
    expect(DEFAULT_MAX_TOKENS_PER_TASK).toBe(DEFAULT_CONFIG.caps.max_tokens_per_task);
  });

  it("reads the template config's cap the same way the loader does", async () => {
    const { parseConfig } = await import(join(repo, "orchestrator/src/config.ts"));
    const text = readFileSync(join(repo, "templates/.factory/config.yml"), "utf8");
    expect(parseMaxTokensPerTask(text) ?? DEFAULT_MAX_TOKENS_PER_TASK).toBe(parseConfig(text, "t.yml").caps.max_tokens_per_task);
  });

  it("makes the same decision as assertUnderCap on the same logs", async () => {
    const { assertUnderCap } = await import(join(repo, "orchestrator/src/usage.ts"));
    const { parseConfig } = await import(join(repo, "orchestrator/src/config.ts"));
    const logs = [
      jsonl([hookRow(ITEM, 100_000, 20_000), hookRow(ITEM, 80_000, 10_000)]),
      jsonl([hookRow(ITEM, 199_999)]),
      jsonl([hookRow(ITEM, 200_000)]),
      jsonl([hookRow("#7", 500_000), hookRow(ITEM, 100_000, 0, { cache_read: 900_000 })]),
      jsonl([hookRow(ITEM, 1)]) + "{not json\n",
      UNREADABLE,
    ];
    for (const log of logs) {
      const dir = mkdtempSync(join(tmpdir(), "cost-cap-parity-"));
      dirs.push(dir);
      vi.stubEnv("HOME", join(dir, "home"));
      mkdirSync(join(dir, "home"));
      mkdirSync(join(dir, "repo"));
      const file = usageLogFile(join(dir, "repo"));
      mkdirSync(dirname(file), { recursive: true });
      if (log === UNREADABLE) mkdirSync(file);
      else writeFileSync(file, log);
      const lib = await assertUnderCap(join(dir, "repo"), ITEM, parseConfig(CAP_200K, "c.yml"));
      if (log === UNREADABLE) {
        expect(lib.ok).toBe(false);
        expect(() => realFs.readFile(file)).toThrow(); // end to end in deny-by-default.test.ts
        continue;
      }
      const hook = run({}, { config: CAP_200K, workItem: { id: ITEM }, log });
      expect(hook.decision === "allow", log).toBe(lib.ok);
    }
  });

  it("resolves the work item the same way the usage recorder does", async () => {
    const recorder = await import(join(repo, "plugins/factory-core/hooks/usage-recorder/src/work-item.ts"));
    const cases: Array<{ file?: string; head?: string }> = [
      { file: JSON.stringify({ id: "#5" }), head: "ref: refs/heads/feat/9-x\n" },
      { head: "ref: refs/heads/feat/9-x\n" },
      { head: "ref: refs/heads/docs/topic\n" },
      { file: JSON.stringify({ tier: "low" }), head: "ref: refs/heads/fix/12\n" },
    ];
    for (const c of cases) {
      const dir = mkdtempSync(join(tmpdir(), "cost-cap-item-"));
      dirs.push(dir);
      mkdirSync(join(dir, ".git"));
      mkdirSync(join(dir, ".factory/state"), { recursive: true });
      if (c.head) writeFileSync(join(dir, ".git/HEAD"), c.head);
      if (c.file) writeFileSync(join(dir, ".factory/state/work-item.json"), c.file);
      expect(activeWorkItem(dir), JSON.stringify(c)).toBe(recorder.activeWorkItem(dir));
    }
  });
});
