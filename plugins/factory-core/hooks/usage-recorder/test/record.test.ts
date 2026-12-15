import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planRows, writePlan, type Deps, type IdStore, type StopInput } from "../src/record.js";
import { usageLogFile } from "../src/usage-log.js";
import { activeWorkItem, NO_TICKET, WORK_ITEM_FILE } from "../src/work-item.js";

const fixtures = join(import.meta.dirname, "fixtures");
const NOW = new Date("2026-12-12T12:00:00.000Z");

function memoryStore(): IdStore & { data: Map<string, Set<string>> } {
  const data = new Map<string, Set<string>>();
  return { data, load: (k) => new Set(data.get(k) ?? []), save: (k, ids) => void data.set(k, new Set(ids)) };
}

function repo(branch = "feat/9-x", workItem: unknown = { id: "#52" }): string {
  const root = mkdtempSync(join(tmpdir(), "usage-repo-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/HEAD"), `ref: refs/heads/${branch}\n`);
  if (workItem !== null) {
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

  it.each([["no work item", null], ["a work item with no id", { tier: "low" }], ["an unreadable id", { id: "52" }]])(
    "#160: with %s, counts the run as work with no ticket, never the branch's",
    (_, item) => {
      const plan = planRows(stop(repo("feat/52-record-usage", item)), deps);
      expect(plan.rows.map((r) => r.work_item)).toEqual([NO_TICKET, NO_TICKET]);
      expect(plan.flags).toEqual([]);
    },
  );

  it("finds the repo from a subfolder", () => {
    const root = repo();
    mkdirSync(join(root, "a/b"), { recursive: true });
    expect(planRows(stop(join(root, "a/b")), deps).root).toBe(root);
  });
});

describe("which repo a run belongs to (#142)", () => {
  it("is the session's project, not a repo the session moved into", () => {
    const project = repo("main", { id: "#7" });
    const plan = planRows(stop(repo("main", { id: "#9" })), { ...deps, env: { CLAUDE_PROJECT_DIR: project } });
    expect(plan.root).toBe(project);
    expect(plan.rows[0]?.work_item).toBe("#7");
  });
});

describe("work item lookup", () => {
  it("is the id in the state file, else no ticket", () => {
    expect(activeWorkItem(repo("main", { id: "#7", tier: "low" }))).toBe("#7");
    for (const bad of [{ tier: "high" }, { id: "52" }, { id: "#0" }, { id: "#052" }, [], "x"]) {
      expect(activeWorkItem(repo("feat/52-x", bad)), JSON.stringify(bad)).toBe(NO_TICKET);
    }
  });
});
