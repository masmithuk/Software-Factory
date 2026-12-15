// Out of tokens in CI, end to end (#138): the workflows' real steps in the Actions emulator, a fake GitHub API, and
// a stub `claude` that answers as Claude Code does on each limit. Nothing here is live data; no network beyond localhost.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { DEFAULT_CHECKS } from "../src/checks.js";
import { parseStateComment } from "../src/issue-state.js";
import { renderLinkComment } from "../src/pr-link.js";
import { isUsageComment, parseUsageComment, renderUsageComment } from "../src/usage-store.js";
import { buildFactory, cleanup, gitRepo, loadWorkflow, runWorkflow, stub, type RunResult } from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const REVIEW = join(REPO, "templates/.github/workflows/factory.yml");
const RESUME = join(REPO, "templates/.github/workflows/factory-resume.yml");
const FAKE_GITHUB = fileURLToPath(new URL("fake-github.mjs", import.meta.url));
const canEmulate = ["bash", "git", "jq", "sha256sum"].every((t) => spawnSync(t, ["--version"]).status === 0);
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const BOT = { login: "github-actions[bot]" };
const now = new Date().toISOString();

const config = (extra: object = {}) => toYaml({
  checks: { run: Object.fromEntries(Object.keys(DEFAULT_CHECKS.run).filter((k) => k !== "secret-scan").map((k) => [k, { enabled: false }])) },
  ...extra,
});
const limited = (result: string) => JSON.stringify({ type: "result", is_error: true, result, usage: { input_tokens: 0, output_tokens: 0 } });
const good = JSON.stringify({
  type: "result", is_error: false, usage: { input_tokens: 5_000, output_tokens: 100 },
  result: JSON.stringify({ work_item: "#113", reviewer: "reviewer-lite", model: "sonnet", risk_tier: "medium", files_reviewed: ["demo-app/package.json", "src/a.ts"], findings: [] }),
});
const usage = (input: number, issue = 113) => renderUsageComment({
  timestamp: now, work_item: `#${issue}`, stage: "review", task: "review", model: "sonnet", tokens: { input, output: 0 }, outcome: "ok",
});

/** PR #200, linked to #113 by the factory (ADR 0018). */
const LINKED = {
  _issues: { 200: { body: "Closes #113", pull_request: {} } },
  200: [{ id: 9000, body: renderLinkComment({ v: 1, pr: 200, work_item: "#113", by: "synthetic-maintainer", at: "2026-12-15T09:00:00.000Z" }), user: BOT }],
};

interface Comment { id: number; body: string; user: { login: string } }
interface Extra { labels: Record<string, string[]>; issues: { number: number; body: string }[]; reran: number[] }

describe.skipIf(!canEmulate)("running out of tokens in CI", { timeout: 60_000 }, () => {
  let factory: string, tools: string, server: ChildProcess, apiUrl: string, db: string, calls: string, replies: string, head: string;

  beforeAll(async () => {
    factory = buildFactory(REPO);
    tools = temp("factory-stubs-");
    const dir = temp("factory-github-");
    db = join(dir, "db.json");
    calls = join(dir, "claude-calls");
    replies = join(dir, "replies");
    for (const t of ["npm", "tar", "sudo"]) stub(tools, t, "exit 0");
    stub(tools, "curl", `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; shift; fi; shift; done`);
    stub(tools, "gh", `echo "gh $*" >> '${dir}/gh-calls'; case "$*" in *pulls/*/files*) echo "[[]]" ;; *labels=factory:paused*) echo "\${PAUSED_COUNT:-1}" ;; esac\nexit 0`);
    stub(tools, "python3", 'if [ "$1" = -m ] && [ "$2" = venv ]; then mkdir -p "$3/bin"; printf \'#!/usr/bin/env bash\\nexit 0\\n\' > "$3/bin/pip"; chmod +x "$3/bin/pip"; fi');
    stub(tools, "gitleaks", "echo '[]'");
    // Answers with replies/1, replies/2, … then the last one again. An is_error reply exits 1, as the CLI does.
    stub(tools, "claude", `cat > /dev/null; echo "$*" | tr '\\n' ' ' >> '${calls}'; echo >> '${calls}'; n=$(grep -c . '${calls}'); while [ ! -f "${replies}/$n" ]; do n=$((n-1)); done; cat "${replies}/$n"; ! grep -q '"is_error":true' "${replies}/$n"`);
    server = spawn("node", [FAKE_GITHUB, db], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<string>((ok, fail) => {
      server.stdout!.once("data", (d: Buffer) => ok(d.toString().trim()));
      server.once("error", fail);
    });
    apiUrl = `http://127.0.0.1:${port}`;
    head = gitRepo({ "src/a.ts": "export {};\n" });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: head });
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(join(head, "demo-app"));
    writeFileSync(join(head, "demo-app/package.json"), "{}");
    writeFileSync(join(head, "src/a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", "commit", "--quiet", "-m", "pr");
  }, 120_000);
  afterAll(() => {
    server.kill();
    cleanup(factory, tools, dirname(db), head);
  });
  beforeEach(() => {
    writeFileSync(db, JSON.stringify(LINKED));
    rmSync(`${db}.issues`, { force: true });
    writeFileSync(calls, "");
  });

  const answer = (...texts: string[]) => {
    rmSync(replies, { recursive: true, force: true });
    mkdirSync(replies);
    texts.forEach((t, i) => writeFileSync(join(replies, String(i + 1)), t));
  };
  const comments = (issue = 113) => (JSON.parse(readFileSync(db, "utf8")) as Record<string, Comment[]>)[issue] ?? [];
  const extra = (): Extra => ({ labels: {}, issues: [], reran: [], ...(existsSync(`${db}.issues`) ? (JSON.parse(readFileSync(`${db}.issues`, "utf8")) as Partial<Extra>) : {}) });
  const modelCalls = () => readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const state = () => parseStateComment(comments().find((c) => c.body.startsWith("<!-- factory-state"))!.body);
  const runs = () => comments().filter((c) => isUsageComment(c.body)).map((c) => parseUsageComment(c.body));
  const common = { GITHUB_API_URL: "", FACTORY_REPO: "example-org/example-app", FACTORY_BACKOFF_BASE_MS: "1" };
  function review(cfg = config(), env: Record<string, string> = {}): RunResult {
    return runWorkflow({
      workflow: loadWorkflow(REVIEW), head, baseRepo: gitRepo({ "demo-app/.factory/config.yml": cfg, ".factory/config.yml": cfg }), factory, stubs: tools,
      secrets: { GITHUB_TOKEN: "synthetic-token", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth" },
      env: { ...common, GITHUB_API_URL: apiUrl, APP_DIR: "demo-app", GITLEAKS_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", ...env },
    });
  }
  const log = (r: RunResult) => r.steps.filter((s) => ["review", "resume"].includes(s.job)).map((s) => `${s.step}: ${s.code}\n${s.out.slice(-900)}`).join("\n");
  const summary = (r: RunResult) => readFileSync(join(r.jobs.review!.temp, "review/summary.md"), "utf8");

  it("a plan limit pauses the item instead of looking like a failed review", () => {
    answer(limited("You've hit your weekly limit · resets in a while"));
    const r = review();
    expect(modelCalls(), log(r)).toHaveLength(1);
    expect(state(), log(r)).toMatchObject({ state: "paused", paused: { cause: "usage-limit", from: "review", run: 777, pr: 200 } });
    expect(extra().labels["113"]).toEqual(["factory:paused"]);
    expect(summary(r)).toMatch(/^## Factory review: paused/);
    expect(runs()).toMatchObject([{ outcome: "paused", pause_cause: "usage-limit", stage: "review" }]);
    expect(extra().issues).toHaveLength(1);
    expect(extra().issues[0]!.body).toContain("| #113 |");
    // Unreviewed code must never show a green review.
    expect(r.jobs.review!.result).toBe("failure");
    expect(log(r)).toMatch(/Paused, not failed/);
  });

  it("a busy API is retried a few times, and a review that then works is an ordinary review", () => {
    answer(limited("API Error: 529 Overloaded"), limited("API Error: 429 rate_limit_error"), good);
    const r = review();
    expect(modelCalls(), log(r)).toHaveLength(3);
    expect(r.jobs.review!.result, log(r)).toBe("success");
    expect(extra().labels).toEqual({});
    expect(runs()).toMatchObject([{ outcome: "ok" }]);
  });

  it("a busy API that stays busy stops after three tries and pauses", () => {
    answer(limited("API Error: 529 Overloaded"));
    const r = review();
    expect(modelCalls(), log(r)).toHaveLength(3);
    expect(state().paused).toMatchObject({ cause: "rate-limit", estimated: true });
  });

  it("never changes model to get round a limit", () => {
    answer(limited("API Error: 529 Overloaded"));
    review();
    expect(new Set(modelCalls().map((c) => /--model (\S+)/.exec(c)?.[1]))).toEqual(new Set(["sonnet"]));
    expect(modelCalls().join()).not.toContain("--fallback-model");
  });

  it("credit running out pauses with no resume time", () => {
    answer(limited("Credit balance is too low"));
    const r = review();
    expect(state().paused, log(r)).toMatchObject({ cause: "credit" });
    expect(state().paused).not.toHaveProperty("resume_at");
  });

  it("any other failure is still a failure", () => {
    answer(limited("API Error: 401 invalid token"));
    const r = review();
    expect(r.jobs.review!.result).toBe("failure");
    expect(extra().labels, log(r)).toEqual({});
    expect(log(r)).not.toMatch(/Paused, not failed/);
  });

  it("the monthly budget pauses before any model call; other tickets' spend counts", () => {
    writeFileSync(db, JSON.stringify({ ...LINKED, 50: [{ id: 1, body: usage(1_000, 50), user: BOT }, { id: 2, body: usage(9_000, 50), user: { login: "synthetic-stranger" } }] }));
    answer(good);
    expect(review(config({ budget: { monthly_tokens: 2_000 } })).jobs.review!.result).toBe("success");
    expect(modelCalls()).toHaveLength(1);
    const r = review(config({ budget: { monthly_tokens: 1_000 } }));
    expect(modelCalls(), log(r)).toHaveLength(1);
    expect(state().paused, log(r)).toMatchObject({ cause: "budget" });
    expect(summary(r)).toContain("monthly budget");
  });

  it("the per-task cap still blocks the run, and pauses nothing", () => {
    writeFileSync(db, JSON.stringify({ ...LINKED, 113: [{ id: 1, body: usage(250_000), user: BOT }] }));
    answer(good);
    const r = review(config({ budget: { monthly_tokens: 1_000 } }));
    expect(modelCalls(), log(r)).toHaveLength(0);
    expect(summary(r)).toContain("Cost cap reached");
    expect(extra().labels["113"]).toBeUndefined();
  });

  it("an item that is already paused isn't tried again", () => {
    answer(limited("Credit balance is too low"));
    review();
    const r = review();
    expect(modelCalls(), log(r)).toHaveLength(1);
    expect(summary(r)).toMatch(/paused/);
  });

  // #163: pausing writes state, a label and a comment, so it needs the same link as everything else.
  describe("which ticket is paused", () => {
    const limit = () => answer(limited("Credit balance is too low"));
    const touched = () => ({ tickets: [comments(113), comments(114)], labels: extra().labels });

    it("a PR with no link pauses no ticket, whatever its description says", () => {
      writeFileSync(db, JSON.stringify({ _issues: LINKED._issues }));
      limit();
      const r = review();
      expect(modelCalls(), log(r)).toHaveLength(1);
      expect(touched()).toEqual({ tickets: [[], []], labels: {} });
      expect(summary(r)).toMatch(/not linked to a ticket/);
    });

    it("variant: a description that disagrees with the link pauses neither ticket, and calls no model", () => {
      writeFileSync(db, JSON.stringify({ ...LINKED, _issues: { 200: { body: "Closes #114", pull_request: {} } } }));
      limit();
      const r = review();
      expect(modelCalls(), log(r)).toHaveLength(0);
      expect(touched()).toEqual({ tickets: [[], []], labels: {} });
    });

    it("variant: another ticket being paused doesn't stop a PR that only names it", () => {
      limit();
      review(); // pauses #113
      writeFileSync(db, JSON.stringify({ ...(JSON.parse(readFileSync(db, "utf8")) as object), 200: [] }));
      const r = review();
      expect(modelCalls(), log(r)).toHaveLength(2);
    });
  });

  describe("#157: the monthly budget and edited comments", () => {
    const budget = config({ budget: { monthly_tokens: 100_000 } });
    const withComment = (c: object) => writeFileSync(db, JSON.stringify({ ...LINKED, 50: [{ id: 1, user: BOT, ...c }] }));

    it.each<[string, object]>([
      ["changed", { body: usage(1, 50), was: usage(90_000, 50), editors: ["synthetic-user"] }],
      ["blanked", { body: "", was: usage(90_000, 50), editors: ["synthetic-user"] }],
    ])("no model is called once someone has %s a usage record", (_, c) => {
      withComment(c);
      answer(good);
      const r = review(budget);
      expect(modelCalls(), log(r)).toHaveLength(0);
    });

    it("someone editing another bot comment that was never a record changes nothing", () => {
      withComment({ body: "Coverage: 90%", was: "Coverage: 80%", editors: ["synthetic-user"] });
      answer(good);
      const r = review(budget);
      expect(modelCalls(), log(r)).toHaveLength(1);
    });
  });

  describe("the resume workflow", () => {
    function resume(event: object | undefined, env: Record<string, string> = {}): RunResult {
      const file = join(dirname(db), "event.json");
      writeFileSync(file, JSON.stringify(event ?? {}));
      return runWorkflow({
        workflow: loadWorkflow(RESUME), head: factoryRoot(), baseRepo: head, factory, stubs: tools, secrets: { GITHUB_TOKEN: "synthetic-token" },
        env: { ...common, GITHUB_API_URL: apiUrl, GITHUB_EVENT_PATH: file, GITHUB_EVENT_NAME: event ? "issues" : "schedule", ...env },
      });
    }
    // In the factory's own repo the checkout is the factory, so the emulator's head is the built one.
    const factoryRoot = () => factory;
    const labelled = (login: string, type: string) => ({
      action: "labeled", label: { name: "factory:resume" }, sender: { login, type }, issue: { number: 113, labels: [{ name: "factory:paused" }, { name: "factory:resume" }] },
    });
    beforeEach(() => {
      answer(limited("You've hit your weekly limit"), good);
      review();
    });

    it("hourly: leaves it alone before the reset, then restarts the run once and the review completes", () => {
      const early = resume(undefined);
      expect(early.jobs.resume!.result, log(early)).toBe("success");
      expect(extra().reran).toEqual([]);

      // Move the reset into the past, as waiting would.
      const past = JSON.parse(readFileSync(db, "utf8")) as Record<string, Comment[]>;
      for (const c of past["113"]!) c.body = c.body.replace(/"resume_at": "[^"]+"/, '"resume_at": "2026-01-01T00:00:00.000Z"');
      writeFileSync(db, JSON.stringify(past));
      const due = resume(undefined);
      expect(extra().reran, log(due)).toEqual([777]);
      expect(state().state).toBe("review");
      resume(undefined);
      expect(extra().reran).toEqual([777]);

      const again = review(config(), { GITHUB_RUN_ATTEMPT: "2" });
      expect(again.jobs.review!.result, log(again)).toBe("success");
      expect(state().state).toBe("ready");
    });

    it("a person's factory:resume restarts it now; a bot's is refused", () => {
      const bot = resume(labelled("github-actions[bot]", "Bot"));
      expect(state().state, log(bot)).toBe("paused");
      expect(extra().reran).toEqual([]);
      const person = resume(labelled("synthetic-dev", "User"));
      expect(state().state, log(person)).toBe("review");
      expect(extra().reran).toEqual([777]);
    });

    it("costs nothing when nothing is paused", () => {
      const r = resume(undefined, { PAUSED_COUNT: "0" });
      expect(r.steps.filter((s) => s.job === "resume").map((s) => s.step)).toEqual(["Anything paused?"]);
    });
  });
});

describe("factory-resume.yml", () => {
  const template = readFileSync(RESUME, "utf8");
  const live = readFileSync(join(REPO, ".github/workflows/factory-resume.yml"), "utf8");

  it("this repo's copy matches the template apart from `# per-repo` lines", () => {
    const shared = (s: string) => s.split("\n").filter((l) => !/# per-repo\b/.test(l));
    expect(shared(live)).toEqual(shared(template));
  });

  it("runs hourly, from the default branch, with least privilege and no model token", () => {
    expect(template).toMatch(/cron: "\d+ \* \* \* \*"/);
    expect(template).toMatch(/^permissions: \{\}$/m);
    const perms = /^ {4}permissions:\n((?: {6}.+\n)+)/m.exec(template)?.[1] ?? "";
    expect(perms.trim().split("\n").map((l) => l.trim().replace(/\s+#.*$/, "")).sort()).toEqual(["actions: write", "contents: read", "issues: write", "pull-requests: read"]);
    expect(template).not.toMatch(/pull_request_target|secrets\.|\n {2}pull_request:/);
  });
});
