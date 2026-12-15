import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planRows, writePlan, type Deps, type IdStore, type StopInput } from "../src/record.js";
import { usageLogFile } from "../src/usage-log.js";
import { currentBranch, workItemFromBranch, workItemFromFile, WORK_ITEM_FILE } from "../src/work-item.js";

const fixtures = join(import.meta.dirname, "fixtures");
const NOW = new Date("2026-12-12T12:00:00.000Z");

function memoryStore(): IdStore & { data: Map<string, Set<string>> } {
  const data = new Map<string, Set<string>>();
  return { data, load: (k) => new Set(data.get(k) ?? []), save: (k, ids) => void data.set(k, new Set(ids)) };
}

function repo(branch = "feat/52-record-usage", workItem?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "usage-repo-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/HEAD"), `ref: refs/heads/${branch}\n`);
  if (workItem !== undefined) {
    mkdirSync(join(root, ".factory/state"), { recursive: true });
    writeFileSync(join(root, WORK_ITEM_FILE), JSON.stringify(workItem));
  }
  return root;
}

let store: ReturnType<typeof memoryStore>;
let deps: Deps;
beforeEach(() => {
  vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "usage-home-"))); // the log lives in the home folder
  store = memoryStore();
  deps = { now: () => NOW, store, readFile: (p) => readFileSync(p, "utf8"), env: {} };
});

afterEach(() => void vi.unstubAllEnvs());

const stop = (cwd: string, extra: Partial<StopInput> = {}): StopInput => ({
  session_id: "s-test",
  cwd,
  hook_event_name: "Stop",
  transcript_path: join(fixtures, "session.jsonl"),
  ...extra,
});

const readLog = (root: string) =>
  readFileSync(usageLogFile(root), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("planRows + writePlan", () => {
  it("writes the right usage rows for a sample transcript", () => {
    const root = repo();
    const plan = planRows(stop(join(root)), deps);
    writePlan(plan, store);
    expect(plan.flags).toEqual([]);
    expect(readLog(root)).toEqual([
      {
        timestamp: "2026-12-12T12:00:00.000Z",
        work_item: "#52",
        stage: "other",
        task: "session",
        model: "claude-sonnet-test",
        tokens: { input: 120, output: 50, cache_read: 2100, cache_write: 50 },
        outcome: "ok",
      },
      {
        timestamp: "2026-12-12T12:00:00.000Z",
        work_item: "#52",
        stage: "other",
        task: "session",
        model: "claude-haiku-test",
        tokens: { input: 7, output: 3, cache_read: 0, cache_write: 0 },
        outcome: "ok",
      },
    ]);
  });

  it("writes a usage_unknown row when the transcript has no usage", () => {
    const root = repo();
    const plan = planRows(stop(root, { transcript_path: join(fixtures, "no-usage.jsonl") }), deps);
    writePlan(plan, store);
    expect(readLog(root)).toEqual([
      {
        timestamp: "2026-12-12T12:00:00.000Z",
        work_item: "#52",
        stage: "other",
        task: "session",
        model: "unknown",
        tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        outcome: "usage_unknown",
      },
    ]);
    expect(plan.flags.join(" ")).toMatch(/usage_unknown/);
  });

  it.each([
    ["the transcript can't be read", { transcript_path: join(fixtures, "missing.jsonl") }],
    ["there is no transcript path", { transcript_path: undefined }],
    ["a subagent gives no transcript of its own", { hook_event_name: "SubagentStop" }],
  ])("writes a usage_unknown row when %s", (_, extra) => {
    const root = repo();
    writePlan(planRows(stop(root, extra), deps), store);
    expect(readLog(root).map((r) => r.outcome)).toEqual(["usage_unknown"]);
  });

  it("records only new messages on each Stop of a growing session", () => {
    const root = repo();
    const dir = mkdtempSync(join(tmpdir(), "usage-transcript-"));
    const transcript = join(dir, "t.jsonl");
    const lines = readFileSync(join(fixtures, "session.jsonl"), "utf8").trim().split("\n");
    writeFileSync(transcript, `${lines.slice(0, 3).join("\n")}\n`); // first turn: msg_1 only
    writePlan(planRows(stop(root, { transcript_path: transcript }), deps), store);
    writeFileSync(transcript, `${lines.join("\n")}\n`); // second turn adds msg_2, msg_3
    writePlan(planRows(stop(root, { transcript_path: transcript }), deps), store);
    writePlan(planRows(stop(root, { transcript_path: transcript }), deps), store); // nothing new
    expect(readLog(root).map((r) => [r.model, (r.tokens as { input: number }).input])).toEqual([
      ["claude-sonnet-test", 100],
      ["claude-sonnet-test", 20],
      ["claude-haiku-test", 7],
    ]);
  });

  it("records a subagent's own transcript, counting sidechain events, with its stage", () => {
    const root = repo();
    const plan = planRows(
      stop(root, { hook_event_name: "SubagentStop", agent_type: "factory-core:reviewer", agent_transcript_path: join(fixtures, "session.jsonl") }),
      deps,
    );
    expect(plan.rows[0]).toMatchObject({ stage: "review", task: "reviewer", tokens: { input: 1119 } });
  });

  it("takes the stage from FACTORY_STAGE when valid, and ignores an invalid one", () => {
    const root = repo();
    expect(planRows(stop(root), { ...deps, env: { FACTORY_STAGE: "build" } }).rows[0]?.stage).toBe("build");
    expect(planRows(stop(root), { ...deps, env: { FACTORY_STAGE: "bogus" } }).rows[0]?.stage).toBe("other");
  });

  it("never copies an odd agent type into the row", () => {
    const root = repo();
    const plan = planRows(
      stop(root, { hook_event_name: "SubagentStop", agent_type: "some free text!", agent_transcript_path: join(fixtures, "session.jsonl") }),
      deps,
    );
    expect(plan.rows[0]?.task).toBe("subagent");
  });

  it("prefers the orchestrator's work-item id over the branch", () => {
    const root = repo("feat/52-record-usage", { id: "#7", tier: "low" });
    expect(planRows(stop(root), deps).rows[0]?.work_item).toBe("#7");
  });

  it("writes nothing and flags when the work item is unknown", () => {
    const root = repo("main");
    const plan = planRows(stop(root), deps);
    expect(plan.rows).toEqual([]);
    expect(plan.flags[0]).toMatch(/which work item/);
  });

  it("finds the repo from a subfolder", () => {
    const root = repo();
    mkdirSync(join(root, "a/b"), { recursive: true });
    expect(planRows(stop(join(root, "a/b")), deps).root).toBe(root);
  });
});

describe("which repo a run belongs to (#142)", () => {
  it("is the session's project, not a repo the session moved into", () => {
    const project = repo("feat/7-x");
    const plan = planRows(stop(repo("feat/9-y")), { ...deps, env: { CLAUDE_PROJECT_DIR: project } });
    expect(plan.root).toBe(project);
    expect(plan.rows[0]?.work_item).toBe("#7");
  });
});

describe("work item lookup", () => {
  it.each([
    ["feat/52-record-usage", "#52"],
    ["fix/7", "#7"],
    ["docs/usage", undefined],
    ["main", undefined],
    [undefined, undefined],
  ])("branch %s -> %s", (branch, id) => {
    expect(workItemFromBranch(branch)).toBe(id);
  });

  it("ignores a work-item file without a valid id", () => {
    expect(workItemFromFile(repo("main", { tier: "high" }))).toBeUndefined();
    expect(workItemFromFile(repo("main", { id: "52" }))).toBeUndefined();
  });

  it("follows a worktree's gitdir file to its HEAD", () => {
    const main = repo("main");
    const wt = mkdtempSync(join(tmpdir(), "usage-wt-"));
    mkdirSync(join(main, ".git/worktrees/wt"), { recursive: true });
    writeFileSync(join(main, ".git/worktrees/wt/HEAD"), "ref: refs/heads/feat/9-x\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git/worktrees/wt")}\n`);
    expect(currentBranch(wt)).toBe("feat/9-x");
  });
});
