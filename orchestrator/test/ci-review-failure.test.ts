// A review that fails or is stopped says why, and a reply that breaks the contract gets one repair (#164).
// Runs the workflow's real review job in the Actions emulator, against a fake GitHub API and a stub `claude`.
// Nothing here is live data; no network beyond localhost.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { DEFAULT_CHECKS } from "../src/checks.js";
import type { UsageEntry } from "../src/contracts.js";
import { renderLinkComment } from "../src/pr-link.js";
import { workItemTokens } from "../src/usage.js";
import { isUsageComment, parseUsageComment, renderUsageComment } from "../src/usage-store.js";
import { buildFactory, cleanup, gitRepo, loadWorkflow, runWorkflow, stub, type RunResult } from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const REVIEW = join(REPO, "templates/.github/workflows/factory.yml");
const FAKE_GITHUB = fileURLToPath(new URL("fake-github.mjs", import.meta.url));
const canEmulate = ["bash", "git", "jq", "sha256sum", "timeout"].every((t) => spawnSync(t, ["--version"]).status === 0);
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const BOT = { login: "github-actions[bot]" };
const PLANTED = "PLANTED-TEXT-7f3a";

const config = (caps: object = {}) => toYaml({
  caps: { max_tokens_per_task: 200_000, ...caps },
  checks: { run: Object.fromEntries(Object.keys(DEFAULT_CHECKS.run).filter((k) => k !== "secret-scan").map((k) => [k, { enabled: false }])) },
});
const seeded = (input: number) => renderUsageComment({
  timestamp: "2026-12-15T09:00:00.000Z", work_item: "#113", stage: "review", task: "review", model: "sonnet", tokens: { input, output: 0 }, outcome: "ok",
});
const LINKED = {
  _issues: { 200: { body: "Closes #113", pull_request: {} } },
  200: [{ id: 9000, body: renderLinkComment({ v: 1, pr: 200, work_item: "#113", by: "synthetic-maintainer", at: "2026-12-15T09:00:00.000Z" }), user: BOT }],
};

/** One answer from the stub `claude`. */
interface Answer { text: string; code?: number; sleep?: number }
const envelope = (result: string, extra: object = {}, tokens = 5_000): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: tokens, output_tokens: 100 }, result, ...extra });
const ok = (result: unknown, tokens?: number): Answer => ({ text: envelope(typeof result === "string" ? result : JSON.stringify(result), {}, tokens) });
const error = (result: string, extra: object = {}): Answer => ({ code: 1, text: envelope(result, { is_error: true, subtype: PLANTED, usage: { input_tokens: 0, output_tokens: 0 }, ...extra }) });

const finding = (severity: string, extra: object = {}) => ({
  id: "R1", severity, file: "src/a.ts", line: 1, category: "null-handling", message: "Synthetic finding",
  fingerprint_candidate: { category: "null-handling", detail: "synthetic", area: "src", paths: ["src/a.ts"], source: "review", date: "2026-12-16" },
  ...extra,
});
const findings = (...list: object[]) => ({
  work_item: "#113", reviewer: "reviewer-lite", model: "sonnet", risk_tier: "medium", files_reviewed: ["demo-app/package.json", "src/a.ts"], findings: list,
});
const without = (o: object, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

interface Comment { id: number; body: string; user: { login: string } }

describe.skipIf(!canEmulate)("#164: a review that doesn't finish says why", { timeout: 60_000 }, () => {
  let factory: string, tools: string, server: ChildProcess, apiUrl: string, dir: string, db: string, head: string;

  beforeAll(async () => {
    factory = buildFactory(REPO);
    tools = temp("factory-stubs-");
    dir = temp("factory-github-");
    db = join(dir, "db.json");
    for (const t of ["npm", "tar", "sudo"]) stub(tools, t, "exit 0");
    stub(tools, "curl", `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; shift; fi; shift; done`);
    stub(tools, "gh", `case "$*" in *pulls/*/files*) echo "[[]]" ;; "pr comment"*) while [ "$1" != --body-file ]; do shift; done; cp "$2" '${dir}/posted.md' ;; esac\nexit 0`);
    stub(tools, "python3", 'if [ "$1" = -m ] && [ "$2" = venv ]; then mkdir -p "$3/bin"; printf \'#!/usr/bin/env bash\\nexit 0\\n\' > "$3/bin/pip"; chmod +x "$3/bin/pip"; fi');
    stub(tools, "gitleaks", "echo '[]'");
    // Answers with answers/1, answers/2, … and keeps each call's arguments, stdin and folder in calls/<n>.*
    stub(tools, "claude", [
      `n=$(( $(ls '${dir}/calls' | grep -c 'args$') + 1 ))`,
      `printf '%s\\n' "$*" > '${dir}/calls/'$n.args; cat > '${dir}/calls/'$n.stdin; pwd > '${dir}/calls/'$n.cwd`,
      `a='${dir}/answers/'$n; if [ ! -f "$a" ]; then echo "no answer $n" >&2; exit 9; fi`,
      `if [ -f "$a.sleep" ]; then sleep "$(cat "$a.sleep")"; fi; cat "$a"; exit "$(cat "$a.code")"`,
    ].join("\n"));
    server = spawn("node", [FAKE_GITHUB, db], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<string>((done, fail) => {
      server.stdout!.once("data", (d: Buffer) => done(d.toString().trim()));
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
    cleanup(factory, tools, dir, head);
  });
  beforeEach(() => {
    writeFileSync(db, JSON.stringify(LINKED));
    rmSync(`${db}.issues`, { force: true });
    rmSync(join(dir, "posted.md"), { force: true });
    for (const d of ["calls", "answers"]) {
      rmSync(join(dir, d), { recursive: true, force: true });
      mkdirSync(join(dir, d));
    }
  });

  const answer = (...answers: Answer[]) => answers.forEach((a, i) => {
    const f = join(dir, "answers", String(i + 1));
    writeFileSync(f, a.text);
    writeFileSync(`${f}.code`, String(a.code ?? 0));
    if (a.sleep) writeFileSync(`${f}.sleep`, String(a.sleep));
  });
  const calls = () => readdirSync(join(dir, "calls")).filter((f) => f.endsWith(".args")).length;
  const call = (n: number, what: "args" | "stdin" | "cwd") => readFileSync(join(dir, "calls", `${n}.${what}`), "utf8");
  const comments = (issue = 113) => (JSON.parse(readFileSync(db, "utf8")) as Record<string, Comment[]>)[issue] ?? [];
  const seed = (...list: object[]) => writeFileSync(db, JSON.stringify({ ...LINKED, 113: list.map((c, i) => ({ id: i + 1, user: BOT, ...c })) }));
  const records = (): UsageEntry[] => comments().filter((c) => isUsageComment(c.body)).map((c) => parseUsageComment(c.body));
  const posted = () => (existsSync(join(dir, "posted.md")) ? readFileSync(join(dir, "posted.md"), "utf8") : "");
  const log = (r: RunResult) => r.steps.filter((s) => s.job === "review").map((s) => `${s.step}: ${s.code}\n${s.out.slice(-900)}`).join("\n");
  const rejected = (r: RunResult) => {
    const d = join(r.artifacts, "rejected-reply");
    return existsSync(d) ? Object.fromEntries(readdirSync(d).map((f) => [f, readFileSync(join(d, f), "utf8")])) : undefined;
  };
  function review(o: { env?: Record<string, string>; cfg?: string; token?: string; factory?: string } = {}): RunResult {
    const cfg = o.cfg ?? config();
    return runWorkflow({
      workflow: loadWorkflow(REVIEW), head, baseRepo: gitRepo({ "demo-app/.factory/config.yml": cfg, ".factory/config.yml": cfg }), factory: o.factory ?? factory, stubs: tools,
      secrets: { GITHUB_TOKEN: "synthetic-token", CLAUDE_CODE_OAUTH_TOKEN: o.token ?? "synthetic-oauth" },
      env: {
        GITHUB_API_URL: apiUrl, GITHUB_SERVER_URL: "https://github.example", FACTORY_REPO: "example-org/example-app", FACTORY_BACKOFF_BASE_MS: "1", APP_DIR: "demo-app",
        GITLEAKS_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", ...o.env,
      },
    });
  }
  const red = (r: RunResult) => expect(r.jobs.review!.result, log(r)).toBe("failure");

  describe("each reason has its own comment and usage record", () => {
    it.each<[string, Answer, Partial<UsageEntry> & Record<string, unknown>, RegExp]>([
      ["a rejected token", error(`API Error: 401 ${PLANTED}`, { api_error_status: 401 }), { outcome: "failed", reason: "token-rejected", http_status: 401 }, /token was rejected.*HTTP 401/],
      ["an error we don't recognise", error(`API Error: 500 ${PLANTED}`), { outcome: "failed", reason: "unknown", http_status: 500 }, /not one the factory recognises.*HTTP 500/],
      ["an error with no status", error(PLANTED), { outcome: "failed", reason: "unknown" }, /not one the factory recognises/],
      ["a crash with no reply", { text: PLANTED, code: 3 }, { outcome: "usage_unknown", reason: "unknown" }, /not one the factory recognises/],
    ])("%s", (_, a, record, comment) => {
      answer(a);
      const r = review();
      red(r);
      expect(calls()).toBe(1);
      expect(records(), log(r)).toMatchObject([{ stage: "review", model: "sonnet", ...record }]);
      if (!("http_status" in record)) expect(records()[0]).not.toHaveProperty("http_status");
      expect(posted(), log(r)).toMatch(comment);
      expect(posted()).toMatch(/^## Factory review: failed/);
      expect(posted() + JSON.stringify(comments())).not.toContain(PLANTED);
      expect(log(r)).toMatch(new RegExp(`::error.*${String(record.reason)}`));
      expect(rejected(r), "an error isn't a reply").toBeUndefined();
    });

    it("a run that takes too long", () => {
      answer({ ...ok(findings()), sleep: 20 });
      const r = review({ env: { REVIEW_TIMEOUT: "1s" } });
      red(r);
      expect(records(), log(r)).toMatchObject([{ outcome: "usage_unknown", reason: "timed-out" }]);
      expect(posted()).toMatch(/took too long/);
    });

    it("over the cap: shows the tokens used and the cap, and records that it was stopped", () => {
      seed({ body: seeded(250_000) });
      const r = review();
      red(r);
      expect(calls()).toBe(0);
      expect(posted(), log(r)).toMatch(/Cost cap reached[\s\S]*250,000[\s\S]*200,000/);
      expect(posted()).not.toMatch(/could not be read/);
      expect(records()).toMatchObject([{ outcome: "ok" }, { outcome: "stopped", reason: "cap-hit", model: "none", tokens: { input: 0, output: 0 } }]);
    });

    it("usage records that can't be read: a different comment from the cap's", () => {
      seed({ body: seeded(10), was: seeded(250_000), editors: ["synthetic-user"] });
      const r = review();
      red(r);
      expect(calls()).toBe(0);
      expect(posted(), log(r)).toMatch(/usage records could not be read/);
      expect(posted()).not.toMatch(/Cost cap reached/);
      expect(records().at(-1)).toMatchObject({ outcome: "stopped", reason: "usage-unreadable" });
    });

    it("no token secret", () => {
      const r = review({ token: "" });
      red(r);
      expect(calls()).toBe(0);
      expect(posted(), log(r)).toMatch(/CLAUDE_CODE_OAUTH_TOKEN.*not set/);
      expect(records()).toMatchObject([{ outcome: "stopped", reason: "token-missing" }]);
    });

    it("a diff that's too large", () => {
      const r = review({ env: { MAX_PROMPT_BYTES: "10" } });
      red(r);
      expect(calls()).toBe(0);
      expect(posted(), log(r)).toMatch(/too large to review/);
      expect(records()).toMatchObject([{ outcome: "stopped", reason: "too-large" }]);
    });
  });

  it("recording stopped reviews never changes the ticket's total", () => {
    seed({ body: seeded(150_000) });
    review({ token: "" });
    review({ token: "" });
    expect(records()).toHaveLength(3);
    expect(workItemTokens(records(), "#113")).toBe(150_000);
    answer(ok(findings()));
    const r = review();
    expect(r.jobs.review!.result, log(r)).toBe("success");
  });

  it("the failed run's own tokens are in the comment, with the ticket's new total", () => {
    seed({ body: seeded(1_000) });
    answer(error("API Error: 500", { usage: { input_tokens: 3_000, output_tokens: 20 } }));
    const r = review();
    expect(posted(), log(r)).toMatch(/3,020[\s\S]*4,020[\s\S]*200,000/);
  });

  describe("a reply that breaks the contract gets one repair", () => {
    const broken = (...list: object[]) => without(findings(...list), "reviewer");

    it("missing required field: the repair's findings go through the gate, and both calls are counted", () => {
      answer(ok(broken(finding("blocking")), 5_000), ok(findings(finding("blocking")), 700));
      const r = review();
      expect(calls(), log(r)).toBe(2);
      red(r); // blocking
      expect(posted(), log(r)).toMatch(/1 blocking finding/);
      expect(posted()).toMatch(/corrected/);
      expect(records()).toMatchObject([
        { outcome: "failed", reason: "reply-unreadable", tokens: { input: 5_000, output: 100 } },
        { outcome: "ok", task: "review-repair", tokens: { input: 700, output: 100 } },
      ]);
      expect(r.steps.find((s) => s.step === "Record the review on the work item"), log(r)).toBeDefined();
    });

    it("the repair gets the error and its own reply, no tools, and not the PR's files", () => {
      answer(ok(broken(finding("minor"))), ok(findings(finding("minor"))));
      const r = review();
      expect(call(2, "stdin"), log(r)).toContain("must have required property 'reviewer'");
      expect(call(2, "stdin")).toContain("Synthetic finding");
      expect(call(2, "stdin")).not.toContain("## Diff");
      expect(call(2, "args")).not.toMatch(/--allowedTools/);
      expect(call(2, "args")).toMatch(/--disallowedTools \S*Read/);
      expect(call(2, "cwd")).not.toMatch(/work\/pr/);
      expect(/--model (\S+)/.exec(call(2, "args"))?.[1]).toBe("sonnet");
    });

    it("a pass that was in the reply survives a repair of something else", () => {
      answer(ok(broken()), ok(findings()));
      const r = review();
      expect(r.jobs.review!.result, log(r)).toBe("success");
      expect(posted()).toMatch(/No blocking findings/);
    });

    it("the repair fails: closed, with both full replies kept, the errors and a count", () => {
      const long = `${PLANTED} ${"x".repeat(1_000)}`;
      const first = JSON.stringify(broken(finding("blocking", { message: long }), finding("minor", { id: "R2" })));
      answer(ok(first), ok(`still not JSON ${PLANTED}`));
      const r = review();
      red(r);
      expect(calls()).toBe(2); // once, never again
      expect(rejected(r), log(r)).toEqual({ "reply.txt": first, "repair-reply.txt": `still not JSON ${PLANTED}` });
      expect(posted()).toMatch(/^## Factory review: could not be read/);
      expect(posted()).toContain("must have required property 'reviewer'");
      expect(posted()).toMatch(/2 findings/);
      expect(posted()).toContain("https://github.example/example-org/example-app/actions/runs/777");
      expect(posted()).toContain("rejected-reply");
      expect(posted() + JSON.stringify(comments()) + log(r)).not.toContain(PLANTED);
      expect(records()).toMatchObject([{ reason: "reply-unreadable" }, { reason: "reply-unreadable", task: "review-repair" }]);
    });

    it.each<[string, unknown, unknown]>([
      ["a prose reply becomes a clean review", `I found a problem in ${PLANTED}.`, findings()],
      ["a blocking finding is dropped", broken(finding("blocking")), findings()],
      ["a blocking finding is made minor", broken(finding("blocking")), findings(finding("minor"))],
      ["a severity nobody can read becomes minor", findings(finding("critical")), findings(finding("minor"))],
      ["files it never said it reviewed are added", without(findings(), "files_reviewed"), findings()],
      ["findings it never gave become none", without(findings(), "findings"), findings()],
    ])("a repair can't add a pass: %s", (_, first, second) => {
      answer(ok(first), ok(second));
      const r = review();
      red(r);
      expect(calls(), log(r)).toBe(2);
      expect(posted()).toMatch(/could not be read/);
      expect(posted()).not.toMatch(/No blocking findings/);
      expect(r.steps.find((s) => s.step === "Record the review on the work item")).toBeUndefined();
    });

    it("a review that skipped a file isn't repaired: only a new review can fix that", () => {
      answer(ok({ ...findings(), files_reviewed: ["src/a.ts"] }), ok(findings()));
      const r = review();
      red(r);
      expect(calls(), log(r)).toBe(1);
      expect(rejected(r)).toHaveProperty(["reply.txt"]);
    });

    it("no repair once the first call has used up the cap", () => {
      answer(ok(broken(finding("minor")), 250_000), ok(findings(finding("minor"))));
      const r = review();
      red(r);
      expect(calls(), log(r)).toBe(1);
      expect(posted()).toMatch(/repair was not tried/i);
      expect(rejected(r)).toHaveProperty(["reply.txt"]);
    });

    it("a repair call that errors is counted, and fails closed with its reason", () => {
      answer(ok(broken(finding("minor"))), error(`API Error: 401 ${PLANTED}`));
      const r = review();
      red(r);
      expect(calls(), log(r)).toBe(2);
      expect(records()).toMatchObject([{ reason: "reply-unreadable" }, { task: "review-repair", outcome: "failed", reason: "token-rejected" }]);
      expect(posted()).toMatch(/repair did not finish.*token was rejected/i);
      expect(posted()).not.toContain(PLANTED);
    });

    it("a reply holding a credential is neither kept nor sent anywhere", () => {
      const secret = "sk-ant-oat01-SYNTHETICxxxxxxxxxxxx";
      answer(ok(broken(finding("minor", { message: secret }))), ok(findings()));
      const r = review();
      red(r);
      expect(calls(), log(r)).toBe(1);
      expect(rejected(r)).toBeUndefined();
      expect(posted() + log(r)).not.toContain(secret);
    });
  });

  it("a gate from before #164 still reviews: this workflow can run against an older base commit", () => {
    const old = temp("factory-old-");
    cpSync(factory, old, { recursive: true, verbatimSymlinks: true });
    rmSync(join(old, "orchestrator/dist/src/bin/review-failure.js"), { force: true });
    answer(ok(findings()));
    const r = review({ factory: old });
    expect(r.jobs.review!.result, log(r)).toBe("success");
    cleanup(old);
  });
});
