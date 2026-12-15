// ADR 0016: guards are deny-by-default. Reproduces #141, #143, #144 and #145 with variants of each,
// through the compiled hooks and the real hooks.json matchers. #142 is in sandbox-replay.test.ts
// (inside the OS sandbox) and trusted-cap.test.ts.
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE } from "./fake-secrets.js";
import { call, GUARDS, hooksConfig, makeRepo, matches, pkg, row, usageLog, writeLog, type Repo } from "./guard-harness.js";

const samples = createRequire(import.meta.url)(join(pkg, "../data-guard/test/fixtures/synthetic/samples.json")) as { positive: Record<string, string> };
const blocked = (r: Repo, tool: string | undefined, input: unknown, opts = {}) => call(r, tool, input, opts).blockedBy;

describe("hooks.json wiring", () => {
  it("runs every guard before every tool, known or not", () => {
    for (const tool of ["Bash", "Monitor", "Read", "Workflow", "mcp__x__y", "SomethingNew"]) {
      const run = (hooksConfig.hooks.PreToolUse ?? []).filter((g) => matches(g.matcher, tool)).flatMap((g) => g.hooks.map((h) => h.command));
      for (const guard of GUARDS) {
        const mine = run.filter((c) => c.includes(`/dist/bin/${guard}.js`));
        expect(mine, `${guard} on ${tool}`).toHaveLength(1);
        expect(mine[0]).toMatch(/\|\| exit 2$/);
      }
    }
  });

  it("records activity after every tool", () => {
    const groups = (hooksConfig.hooks.PostToolUse ?? []).filter((g) => g.hooks.some((h) => h.command.includes("record-activity")));
    expect(groups.map((g) => g.matcher)).toEqual(["*"]);
  });
});

describe("#141: a shell command is judged the same whichever tool runs it", () => {
  const r = makeRepo();
  const denied: [guard: string, command: string][] = [
    ["data-guard", `echo ${samples.positive["ni-number"]}`],
    ["secret-guard", `export TOKEN=${FAKE.githubToken}`],
    ["protected-paths", "echo x > .github/workflows/ci.yml"],
    ["git-safety", "git push origin main"],
  ];
  for (const tool of ["Bash", "Monitor", "PowerShell"]) {
    it.each(denied)(`${tool}: %s refuses it`, (guard, command) => {
      expect(blocked(r, tool, { command })).toContain(guard);
    });
  }

  it.each([
    ["a tool no guard has heard of", "FutureShell"],
    ["an MCP tool", "mcp__ops__run_command"],
    ["code mode", "REPL"],
    ["a known name in another case", "bash"],
    ["a name every object has", "constructor"],
    ["an empty name", ""],
    ["no name", undefined],
  ])("variant: every guard refuses %s, whatever its input", (_, tool) => {
    expect(blocked(r, tool, { command: "true" }).sort()).toEqual([...GUARDS].sort());
  });

  it.each([
    ["Monitor with a socket instead of a command", "Monitor", { ws: { url: "wss://example.com/feed" } }],
    ["Bash with a command that isn't text", "Bash", { command: ["git", "push"] }],
    ["Write with no path", "Write", { content: "x" }],
    ["Read with no input", "Read", undefined],
  ])("variant: a known tool whose input can't be checked is refused: %s", (_, tool, input) => {
    expect(blocked(r, tool, input)).not.toEqual([]);
  });

  it("variant: a secret is refused in any tool's input", () => {
    expect(blocked(r, "WebFetch", { url: `https://example.com/?k=${FAKE.githubToken}`, prompt: "x" })).toContain("secret-guard");
    expect(blocked(r, "Agent", { subagent_type: "fixer", prompt: `use ${FAKE.githubToken}` })).toContain("secret-guard");
  });

  it("variant: personal data isn't sent to the web", () => {
    expect(blocked(r, "WebSearch", { query: `who is ${samples.positive["ni-number"]}` })).toContain("data-guard");
  });

  it("ordinary work is still allowed", () => {
    const file_path = join(r.root, "src/a.ts");
    const ordinary: [string, Record<string, unknown>][] = [
      ["Bash", { command: "git status" }],
      ["Monitor", { command: "npm test", description: "tests", timeout_ms: 1000 }],
      ["Read", { file_path }],
      ["Write", { file_path, content: "export {};\n" }],
      ["Edit", { file_path, old_string: "{}", new_string: "{ }" }],
      ["Grep", { pattern: "export", path: "src" }],
      ["Glob", { pattern: "**/*.ts" }],
      ["Agent", { subagent_type: "fixer", prompt: "x" }],
      ["Skill", { skill: "factory-core:review" }],
      ["SendMessage", { to: "fixer", message: "x" }],
      ["WebFetch", { url: "https://example.com", prompt: "x" }],
      ["TodoWrite", { todos: [] }],
      ["TaskCreate", { subject: "x", description: "y" }],
      ["AskUserQuestion", { questions: [] }],
      ["ExitPlanMode", { plan: "x" }],
      ["ToolSearch", { query: "x" }],
    ];
    for (const [tool, input] of ordinary) expect(call(r, tool, input), tool).toEqual({ blockedBy: [], reasons: "" });
  }, 30_000);

  it("removing a secret with Edit is still allowed", () => {
    expect(blocked(r, "Edit", { file_path: join(r.root, "src/a.ts"), old_string: FAKE.githubToken, new_string: "process.env.TOKEN" })).toEqual([]);
  });
});

describe("#144: no tool starts model work past the cap", () => {
  const over = makeRepo({ spent: 1000 });
  const under = makeRepo({ spent: 999 });

  it.each([
    ["Agent", { subagent_type: "fixer", prompt: "x" }],
    ["Task", { subagent_type: "fixer", prompt: "x" }],
    ["SendMessage", { to: "fixer", message: "carry on" }],
    ["Skill", { skill: "factory-core:fix" }],
  ])("%s is checked against the cap", (tool, input) => {
    const refused = call(over, tool, input);
    expect(refused.blockedBy).toEqual(["cost-cap"]);
    expect(refused.reasons).toContain('"guard":"cost-cap"');
    expect(blocked(under, tool, input)).toEqual([]);
  });

  // One approval starts work the hooks can't follow, so one check at the start isn't enough.
  it.each([
    ["Workflow", { script: "x" }],
    ["CronCreate", { prompt: "x" }],
    ["ScheduleWakeup", { prompt: "x" }],
    ["RemoteTrigger", { action: "run" }],
    ["Agent", { subagent_type: "fixer", prompt: "x", isolation: "remote" }],
  ])("variant: %s is refused even under the cap", (tool, input) => {
    expect(blocked(under, tool, input)).toContain("cost-cap");
  });
});

describe("#145: a layout the sandbox can't protect is refused before each tool use", () => {
  const anyTool: [string, Record<string, unknown>][] = [["Bash", { command: "true" }], ["Read", { file_path: "src/a.ts" }], ["Glob", { pattern: "*" }]];
  const refuses = (r: Repo, opts: { cwd?: string; projectDir?: string | null } = {}) => {
    for (const [tool, input] of anyTool) expect(blocked(r, tool, input, opts), tool).toContain("sandbox-preflight");
  };

  it("a session started in a worktree", () => {
    const r = makeRepo();
    const wt = join(dirname(r.root), "wt");
    r.git("worktree", "add", "-q", wt, "-b", "feat/8-y");
    refuses(r, { cwd: wt, projectDir: wt });
    refuses(r, { cwd: wt, projectDir: null });
  });

  it("variant: a session that moved into a worktree, or a folder inside one", () => {
    const r = makeRepo();
    const wt = join(r.root, ".claude/worktrees/w");
    r.git("worktree", "add", "-q", wt, "-b", "feat/8-y");
    refuses(r, { cwd: wt });
    refuses(r, { cwd: join(wt, "src") });
  });

  it("variant: .git is a link, or git's shared folder is somewhere else", () => {
    const linked = makeRepo();
    renameSync(join(linked.root, ".git"), join(dirname(linked.root), "elsewhere"));
    symlinkSync(join(dirname(linked.root), "elsewhere"), join(linked.root, ".git"));
    refuses(linked);
    const other = makeRepo();
    const shared = makeRepo();
    writeFileSync(join(other.root, ".git/commondir"), `${join(shared.root, ".git")}\n`);
    refuses(other);
  });

  it("variant: the file git needs in the sandbox can't be put in place", () => {
    const r = makeRepo();
    mkdirSync(join(r.root, ".git/packed-refs"));
    refuses(r);
  });

  it("a normal clone passes, from a subfolder too, and gets the file git needs", () => {
    const r = makeRepo();
    rmSync(join(r.root, ".git/packed-refs"), { force: true });
    expect(blocked(r, "Bash", { command: "true" }, { cwd: join(r.root, "src") })).toEqual([]);
    expect(existsSync(join(r.root, ".git/packed-refs"))).toBe(true);
  });
});

describe("#143: the cost cap refuses what it can't read", () => {
  const agent = (r: Repo) => call(r, "Agent", { subagent_type: "fixer", prompt: "x" });
  const refused = (r: Repo) => {
    const c = agent(r);
    expect(c.blockedBy).toEqual(["cost-cap"]);
    expect(c.reasons).toContain('"guard":"cost-cap"');
  };

  it("the usage log exists but can't be read", () => {
    const r = makeRepo();
    mkdirSync(usageLog(r), { recursive: true });
    refused(r);
  });

  it("variant: the usage log is a link to nothing", () => {
    const r = makeRepo();
    mkdirSync(dirname(usageLog(r)), { recursive: true });
    symlinkSync(join(r.home, "gone"), usageLog(r));
    refused(r);
  });

  it("variant: the usage log's folder is a file", () => {
    const r = makeRepo();
    writeFileSync(join(r.home, ".software-factory"), "");
    refused(r);
  });

  it.each([
    ["corrupt", (f: string) => writeFileSync(f, "{bad")],
    ["not an object", (f: string) => writeFileSync(f, "null")],
    ["holding an id that isn't one", (f: string) => writeFileSync(f, '{"id":"seven"}')],
    ["a folder", (f: string) => mkdirSync(f)],
  ])("work-item.json is %s", (_, make) => {
    for (const branch of ["docs/topic", "feat/7-x"]) {
      const r = makeRepo({ branch });
      mkdirSync(join(r.root, ".factory/state"), { recursive: true });
      make(join(r.root, ".factory/state/work-item.json"));
      refused(r);
    }
  });

  it("variant: the branch can't be read", () => {
    const r = makeRepo();
    rmSync(join(r.root, ".git/HEAD"));
    mkdirSync(join(r.root, ".git/HEAD"));
    expect(agent(r).blockedBy).toContain("cost-cap");
  });

  it.each([
    ["a quoted setting", 'caps:\n  "max_tokens_per_task": 500\n'],
    ["a quoted section", "'caps':\n  max_tokens_per_task: 500\n"],
    ["a space before the colon", "caps :\n  max_tokens_per_task : 500\n"],
    ["a quoted setting inline", 'caps: { "max_tokens_per_task": 500 }\n'],
    ["a multi-line inline map", "caps: {\n  max_tokens_per_task: 500\n}\n"],
  ])("the cap is written with %s: the same cap as the config loader", (_, config) => {
    const r = makeRepo({ config });
    writeLog(r, row("#7", 499));
    expect(agent(r).blockedBy).toEqual([]);
    writeLog(r, row("#7", 500));
    expect(agent(r).reasons).toContain("cap is 500 ");
  });

  it.each([
    ["an alias", "x: &c { max_tokens_per_task: 500 }\ncaps: *c\n"],
    ["a whole-file inline map", "{ caps: { max_tokens_per_task: 500 } }\n"],
    ["an escaped key", 'caps:\n  "max_tokens\\x5fper_task": 500\n'],
    ["a quoted # before it", 'caps: { " # ": 1, max_tokens_per_task: 500 }\n'],
    ["the setting twice", "caps:\n  max_tokens_per_task: 500\n  max_tokens_per_task: 900000\n"],
  ])("variant: the cap is written as %s, which the hook can't read: refused, not defaulted", (_, config) => {
    refused(makeRepo({ config }));
  });

  it("still allows a first run, with no log yet", () => {
    expect(agent(makeRepo()).blockedBy).toEqual([]);
  });
});

describe("protected-paths refuses a config it can't read", () => {
  it("rather than dropping the repo's own high-risk paths", () => {
    const r = makeRepo({ config: 'risk:\n  paths:\n    "high": ["billing/**"]\n' });
    const write = { file_path: join(r.root, "billing/a.ts"), content: "x" };
    expect(blocked(r, "Write", write)).toContain("protected-paths");
    rmSync(join(r.root, ".factory/config.yml"));
    mkdirSync(join(r.root, ".factory/config.yml"));
    expect(blocked(r, "Write", write)).toContain("protected-paths");
  });
});
