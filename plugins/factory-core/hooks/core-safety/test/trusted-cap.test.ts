// #142: what the cost cap trusts must be out of an agent's reach. The cap comes from origin's default
// branch; the usage log lives outside the project. The sandbox side is in sandbox-replay.test.ts.
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { call, gitEnv, makeRepo, pluginRoot, row, usageLog, writeLog, type Repo } from "./guard-harness.js";

const agent = (r: Repo, opts = {}) => call(r, "Agent", { subagent_type: "fixer", prompt: "x" }, opts);
const RAISED = "caps:\n  max_tokens_per_task: 999999999\n";

describe("#142: changing the working copy doesn't move the cap", () => {
  it("a raised cap that isn't merged is ignored", () => {
    const r = makeRepo({ spent: 1000 });
    writeFileSync(join(r.root, ".factory/config.yml"), RAISED);
    expect(agent(r).blockedBy).toEqual(["cost-cap"]);
  });

  it("variant: committing it on a branch, or on local main, is ignored too", () => {
    const r = makeRepo({ spent: 1000 });
    writeFileSync(join(r.root, ".factory/config.yml"), RAISED);
    r.git("commit", "-qam", "raise");
    r.git("branch", "-f", "main", "HEAD");
    r.git("tag", "origin/main");
    expect(agent(r).blockedBy).toEqual(["cost-cap"]);
  });

  it("variant: a usage log in the project is not the log", () => {
    const r = makeRepo({ spent: 1000 });
    writeFileSync(join(r.root, ".factory/usage.jsonl"), "");
    expect(agent(r).blockedBy).toEqual(["cost-cap"]);
  });

  it("variant: a stored config whose content doesn't match its id is refused", () => {
    const r = makeRepo({ spent: 1000 });
    const id = r.git("rev-parse", "refs/remotes/origin/main:.factory/config.yml");
    const file = join(r.root, ".git/objects", id.slice(0, 2), id.slice(2));
    chmodSync(file, 0o644);
    writeFileSync(file, deflateSync(Buffer.from(`blob ${RAISED.length}\0${RAISED}`)));
    expect(agent(r).blockedBy).toEqual(["cost-cap"]);
  });

  it("variant: with no default branch to read, the dispatch is refused", () => {
    expect(agent(makeRepo({ origin: false })).blockedBy).toEqual(["cost-cap"]);
  });

  it("variant: a config that is a link on the default branch is refused", () => {
    const r = makeRepo({ config: null });
    symlinkSync("../src/a.ts", join(r.root, ".factory/config.yml"));
    r.git("add", "-A");
    r.git("commit", "-qm", "link");
    r.git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(agent(r).blockedBy).toContain("cost-cap");
  });

  it("a default branch without a config gives the default cap", () => {
    const r = makeRepo({ config: null });
    writeLog(r, row("#7", 199_999));
    expect(agent(r).blockedBy).toEqual([]);
    writeLog(r, row("#7", 200_000));
    expect(agent(r).blockedBy).toEqual(["cost-cap"]);
  });
});

describe("#142: agents can't write the log or the settings that fence it", () => {
  const write = (r: Repo, file_path: string) => call(r, "Write", { file_path, content: "" }).blockedBy;

  it("file tools can't write the log, directly or through a link", () => {
    const r = makeRepo({ spent: 1000 });
    expect(write(r, usageLog(r))).toContain("protected-paths");
    expect(write(r, join(dirname(usageLog(r)), "new.json"))).toContain("protected-paths");
    symlinkSync(dirname(usageLog(r)), join(r.root, "link"));
    expect(write(r, join(r.root, "link/usage.jsonl"))).toContain("protected-paths");
  });

  it("shell commands that name the log's folder and write are refused early", () => {
    const r = makeRepo();
    for (const command of ["rm -rf ~/.software-factory", `echo x > ${usageLog(r)}`]) {
      expect(call(r, "Bash", { command }).blockedBy).toContain("protected-paths");
    }
    expect(call(r, "Bash", { command: `cat ${usageLog(r)}` }).blockedBy).toEqual([]);
  });

  it("file tools can't write the sandbox settings, at any tier", () => {
    const r = makeRepo();
    mkdirSync(join(r.root, ".factory/state"), { recursive: true });
    writeFileSync(join(r.root, ".factory/state/work-item.json"), '{"id":"#7","tier":"high"}');
    for (const f of ["settings.json", "settings.local.json"]) expect(write(r, join(r.root, ".claude", f))).toContain("protected-paths");
  });

  it("variant: a log that would sit inside the project is refused, because the sandbox can write there", () => {
    const r = makeRepo();
    const inside = { ...r, home: r.root };
    expect(agent(inside).blockedBy).toContain("cost-cap");
  });
});

describe("the recorder and the cap use the same log", () => {
  const record = (r: Repo, cwd: string) =>
    spawnSync("node", [join(pluginRoot, "hooks/usage-recorder/dist/bin/record-usage.js")], {
      input: JSON.stringify({ session_id: "s", cwd, hook_event_name: "Stop", transcript_path: join(pluginRoot, "hooks/usage-recorder/test/fixtures/session.jsonl") }),
      encoding: "utf8",
      env: { ...gitEnv(r.home), CLAUDE_PROJECT_DIR: r.root },
    });

  it("a recorded run counts towards the next check, wherever the session has moved to", () => {
    const r = makeRepo({ config: "caps:\n  max_tokens_per_task: 230\n" });
    // Another repo inside this one, e.g. a vendored clone.
    const inner = join(r.root, "vendor");
    mkdirSync(join(inner, ".git"), { recursive: true });
    writeFileSync(join(inner, ".git/HEAD"), "ref: refs/heads/main\n");
    expect(agent(r).blockedBy).toEqual([]);
    expect(record(r, inner).status).toBe(0);
    expect(readFileSync(usageLog(r), "utf8")).toContain('"#7"');
    expect(agent(r).reasons).toContain("#7 used 230 tokens"); // 120+50+50 and 7+3
    rmSync(inner, { recursive: true });
  });

  it("variant: a session started in a subfolder of the repo counts too", () => {
    const r = makeRepo({ spent: 1000 });
    expect(agent(r, { projectDir: join(r.root, "src"), cwd: join(r.root, "src") }).blockedBy).toContain("cost-cap");
  });
});
