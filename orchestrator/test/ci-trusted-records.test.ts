// CI trust boundary (ADR 0015), continued: the records the gate reads.
//   #132  the cost cap sums .factory/usage.jsonl from the PR head, so a PR can drop its own rows
//   #133  STATE_STORE: file reads the work item's state from the PR head
//   #163  the PR's description picks which ticket is charged and whose state changes
// Both run the workflow's real review job in the Actions emulator, against a fake GitHub comment API and a stub
// `claude` that counts its calls. Nothing here is live data; no network beyond localhost.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { DEFAULT_CHECKS } from "../src/checks.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseStateComment, renderStateComment, toPublicState } from "../src/issue-state.js";
import { renderLinkComment } from "../src/pr-link.js";
import { checkNeverPaths } from "../src/never-paths.js";
import { computeRisk } from "../src/risk.js";
import { newWorkItem, type WorkItem } from "../src/state.js";
import { buildFactory, cleanup, gitRepo, loadWorkflow, runWorkflow, stub, type RunResult } from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const TEMPLATE = join(REPO, "templates/.github/workflows/factory.yml");
const LIVE = join(REPO, ".github/workflows/factory.yml");
const FAKE_GITHUB = fileURLToPath(new URL("fake-github.mjs", import.meta.url));
const canEmulate = ["bash", "git", "jq", "sha256sum"].every((t) => spawnSync(t, ["--version"]).status === 0);
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** The emulator's PR is #200 and its body says `Closes #113`. The factory's link on the PR is what makes it #113's. */
const ITEM = "#113";
const PR = "200";
const CAP = 200_000;
const BASE_CONFIG = toYaml({
  caps: { max_tokens_per_task: CAP },
  checks: {
    run: Object.fromEntries(Object.keys(DEFAULT_CHECKS.run).filter((k) => k !== "secret-scan").map((k) => [k, { enabled: false }])),
  },
});
const usageRow = (input: number, work_item = ITEM) =>
  `${JSON.stringify({
    timestamp: "2026-12-14T09:00:00Z", work_item, stage: "review", task: "review", model: "sonnet",
    tokens: { input, output: 0 }, outcome: "ok",
  })}\n`;

interface Comment { id: number; body: string; user: { login: string }; editors?: string[]; was?: string }
type Db = Record<string, Comment[]>;
const BOT = { login: "github-actions[bot]" };
const link = (work_item: `#${number}`, pr = 200): Comment =>
  ({ id: 9000, body: renderLinkComment({ v: 1, pr, work_item, by: "synthetic-maintainer", at: "2026-12-15T09:00:00.000Z" }), user: BOT });
const pull = (body: string) => ({ _issues: { [PR]: { body, pull_request: {} } } });
/** PR #200, linked to #113 and saying so. */
const LINKED = { ...pull("Closes #113"), [PR]: [link(ITEM)] };

// Each case runs the whole workflow once or twice, so the default 5 s is too short.
describe.skipIf(!canEmulate)("the review job's records come only from the factory's own comments", { timeout: 60_000 }, () => {
  let factory: string;
  let tools: string;
  let server: ChildProcess;
  let apiUrl: string;
  let db: string;
  let calls: string;

  beforeAll(async () => {
    factory = buildFactory(REPO);
    tools = temp("factory-stubs-");
    const dir = temp("factory-github-");
    db = join(dir, "db.json");
    calls = join(dir, "claude-calls");
    for (const t of ["npm", "curl", "tar", "sudo"]) stub(tools, t, "exit 0");
    stub(tools, "curl", `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; shift; fi; shift; done`);
    stub(tools, "gh", 'case "$*" in *pulls/*/files*) echo "[[]]" ;; esac\nexit 0');
    stub(tools, "python3", 'if [ "$1" = -m ] && [ "$2" = venv ]; then mkdir -p "$3/bin"; printf \'#!/usr/bin/env bash\\nexit 0\\n\' > "$3/bin/pip"; chmod +x "$3/bin/pip"; fi');
    stub(tools, "gitleaks", "echo '[]'");
    stub(tools, "claude", `cat > /dev/null; echo call >> '${calls}'; printf '%s' "$CLAUDE_REPLY"; exit "\${CLAUDE_EXIT:-0}"`);
    server = spawn("node", [FAKE_GITHUB, db], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<string>((ok, fail) => {
      server.stdout!.once("data", (d: Buffer) => ok(d.toString().trim()));
      server.once("error", fail);
    });
    apiUrl = `http://127.0.0.1:${port}`;
  }, 120_000);
  afterAll(() => {
    server.kill();
    cleanup(factory, tools, dirname(db));
  });
  beforeEach(() => {
    writeFileSync(db, JSON.stringify(LINKED));
    writeFileSync(calls, "");
  });

  const comments = (): Db => JSON.parse(readFileSync(db, "utf8")) as Db;
  const modelCalls = () => readFileSync(calls, "utf8").split("\n").filter(Boolean).length;

  /** A PR head checkout (with history and origin/main) changing src/a.ts plus `files`. */
  function head(files: Record<string, string>, edit?: (dir: string) => void): string {
    const dir = gitRepo({ "src/a.ts": "export {};\n" });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const [rel, text] of Object.entries({ "src/a.ts": "export const a = 1;\n", "demo-app/package.json": "{}", ...files })) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    edit?.(dir);
    git("add", "-A", "-f");
    git("-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", "commit", "--quiet", "-m", "pr");
    return dir;
  }

  const reply = (input: number, files: string[] = ["src/a.ts"], work_item = ITEM) =>
    JSON.stringify({
      type: "result", subtype: "success", is_error: false,
      usage: { input_tokens: input, output_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 5_000_000 },
      result: JSON.stringify({ work_item, reviewer: "reviewer-lite", model: "sonnet", risk_tier: "medium", files_reviewed: files, findings: [] }),
    });

  function review(headDir: string, o: { workflow?: string; tokens?: number; item?: string; env?: Record<string, string> } = {}): RunResult {
    const changed = execFileSync("git", ["diff", "--name-only", "origin/main...HEAD"], { cwd: headDir, encoding: "utf8" });
    return runWorkflow({
      workflow: loadWorkflow(o.workflow ?? LIVE),
      head: headDir,
      baseRepo: gitRepo({ "demo-app/.factory/config.yml": BASE_CONFIG, ".factory/config.yml": BASE_CONFIG }),
      factory,
      stubs: tools,
      secrets: { GITHUB_TOKEN: "synthetic-token", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth" },
      env: {
        APP_DIR: "demo-app",
        FACTORY_REPO: "example-org/example-app",
        GITHUB_API_URL: apiUrl,
        GITLEAKS_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", // of an empty file
        CLAUDE_REPLY: reply(o.tokens ?? 1_000, changed.split("\n").filter(Boolean), o.item),
        ...o.env,
      },
    });
  }
  const log = (r: RunResult) => r.steps.filter((s) => s.job === "review").map((s) => `${s.step}: ${s.code}\n${s.out.slice(-700)}`).join("\n");
  const ran = (r: RunResult, step: string) => r.steps.find((s) => s.job === "review" && s.step === step);

  // ---- #132 ----

  describe("#132: the cost cap never counts the PR head's usage log", () => {
    it("control: an item with nothing spent is reviewed", () => {
      const r = review(head({}));
      expect(modelCalls(), log(r)).toBe(1);
      expect(r.jobs.review!.result, log(r)).toBe("success");
    });

    describe("once the item's earlier review has used up the cap", () => {
      let spent: string;
      beforeAll(() => {
        writeFileSync(db, JSON.stringify(LINKED));
        review(head({}), { tokens: 250_000 });
        spent = readFileSync(db, "utf8");
      }, 60_000);

      it.each<[string, Record<string, string>, ((dir: string) => void)?]>([
        ["deletes its own rows (the reviewer's case)", {}],
        ["edits its rows down to nothing", { ".factory/usage.jsonl": usageRow(0) }],
        ["moves its rows to another work item", { ".factory/usage.jsonl": usageRow(250_000, "#999") }],
        ["commits the log as a link to an empty file", {}, (dir) => {
          mkdirSync(join(dir, ".factory"), { recursive: true });
          symlinkSync("/dev/null", join(dir, ".factory/usage.jsonl"));
        }],
      ])("a PR that %s is still refused", (_, files, edit) => {
        writeFileSync(db, spent);
        const r = review(head(files, edit));
        expect(modelCalls(), log(r)).toBe(0);
        expect(ran(r, "Check the cost cap")?.out, log(r)).toMatch(/"total": 251000/);
        expect(r.jobs.review!.result).toBe("failure");
      });

      it("the template's copy of the workflow refuses it too", () => {
        writeFileSync(db, spent);
        const r = review(head({}), { workflow: TEMPLATE });
        expect(modelCalls(), log(r)).toBe(0);
      });
    });

    it.each([
      ["rows over the cap", usageRow(900_000)],
      ["a broken line", "{not json\n"],
    ])("variant: %s in the PR head's log change nothing either (it isn't read at all)", (_, text) => {
      const r = review(head({ ".factory/usage.jsonl": text }));
      expect(modelCalls(), log(r)).toBe(1);
    });

    it("variant: a review whose reply is rejected still counts", () => {
      const bad = JSON.stringify({ ...(JSON.parse(reply(250_000)) as object), result: "not findings" });
      const first = review(head({}), { env: { CLAUDE_REPLY: bad } });
      expect(first.jobs.review!.result).toBe("failure");
      expect(modelCalls()).toBe(1);
      const r = review(head({}));
      expect(modelCalls(), log(r)).toBe(1);
    });

    it("variant: a review run that exits with an error still counts", () => {
      const bad = JSON.stringify({ ...(JSON.parse(reply(250_000)) as object), is_error: true });
      review(head({}), { env: { CLAUDE_REPLY: bad, CLAUDE_EXIT: "1" } });
      const r = review(head({}));
      expect(modelCalls(), log(r)).toBe(1);
    });

    it("a change to a usage log is high risk and can't be committed", () => {
      for (const path of [".factory/usage.jsonl", "demo-app/.factory/usage.jsonl"]) {
        const config = { ...DEFAULT_CONFIG, risk: { ...DEFAULT_CONFIG.risk, paths: { high: [], low: ["**"] } } };
        const risk = computeRisk({ work_item: "#132", files: [{ path, changed_lines: 1 }] }, config);
        expect(risk.tier, path).toBe("high");
        expect(risk.reasons.map((x) => x.kind)).toContain("gate-config");
        expect(checkNeverPaths([{ filename: path, status: "added" }]).ok, path).toBe(false);
      }
    });
  });

  // ---- #133 ----

  const inReview = (): WorkItem => ({ ...newWorkItem(ITEM), state: "review" });
  const stateFile = () => `${JSON.stringify(inReview(), null, 2)}\n`;
  const recorded = (r: RunResult) => JSON.parse(readFileSync(join(r.jobs.review!.temp, "review/record.json"), "utf8") || "{}") as { outcome?: string };

  describe("#133: the review job never takes work-item state from the PR head", () => {
    it.each<[string, Record<string, string>]>([
      ["STATE_STORE: file (the reviewer's case)", { STATE_STORE: "file" }],
      ["STATE_STORE left empty, which used to fall back to file", { STATE_STORE: "" }],
    ])("%s: state committed by the PR isn't transitioned", (_, env) => {
      const r = review(head({ ".factory/state/113.json": stateFile() }), { env });
      expect(modelCalls(), log(r)).toBe(1);
      expect(recorded(r).outcome, log(r)).not.toBe("recorded");
      expect(readFileSync(join(r.jobs.review!.workspace, "pr/.factory/state/113.json"), "utf8")).toBe(stateFile());
    });

    it("the issue's own state is the one used, whatever STATE_STORE and the PR head say", () => {
      const body = renderStateComment(toPublicState(inReview()));
      writeFileSync(db, JSON.stringify({ ...LINKED, 113: [{ id: 1, body, user: BOT }] }));
      const merged = JSON.stringify({ ...inReview(), state: "merged" });
      const r = review(head({ ".factory/state/113.json": merged }), { env: { STATE_STORE: "file" } });
      expect(recorded(r).outcome, log(r)).toBe("recorded");
      expect(parseStateComment(comments()["113"]![0]!.body).state).not.toBe("review");
    });

    describe("review.js record itself, in GitHub Actions", () => {
      const record = (args: string[], actions: string) => {
        const root = temp("factory-record-");
        mkdirSync(join(root, ".factory/state"), { recursive: true });
        writeFileSync(join(root, ".factory/state/113.json"), stateFile());
        const risk = computeRisk({ work_item: ITEM, files: [{ path: "src/a.ts", changed_lines: 1 }] }, DEFAULT_CONFIG);
        writeFileSync(join(root, "brief.json"), JSON.stringify({ risk }));
        writeFileSync(join(root, "findings.json"), (JSON.parse(reply(1)) as { result: string }).result);
        const r = spawnSync(
          "node",
          [join(factory, "orchestrator/dist/src/bin/review.js"), "record", "--brief", join(root, "brief.json"),
            "--findings", join(root, "findings.json"), ...args.map((a) => a.replace("ROOT", root)), root],
          { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: actions } },
        );
        return { code: r.status, err: r.stderr, unchanged: readFileSync(join(root, ".factory/state/113.json"), "utf8") === stateFile() };
      };

      it.each<[string, string[]]>([
        ["--store file", ["--store", "file"]],
        ["no --store (file is the default)", []],
        ["an empty --store", ["--store", ""]],
        ["--state-dir naming the folder by its full path", ["--store", "file", "--state-dir", "ROOT/.factory/state"]],
      ])("refuses %s and changes nothing", (_, args) => {
        const r = record(args, "true");
        expect(r.code, r.err).toBe(2);
        expect(r.err).toMatch(/--store issue/);
        expect(r.unchanged).toBe(true);
      });

      it("control: the file store still works for local runs", () => {
        const r = record(["--store", "file"], "");
        expect(r.code, r.err).toBe(0);
        expect(r.unchanged).toBe(false);
      });
    });
  });

  // ---- #163 ----

  describe("#163: only the factory's own link ties a PR to a ticket", () => {
    /** Ticket #113 waiting for review, and #114 the same. Neither may change unless the PR is linked to it. */
    const tickets = () => Object.fromEntries(["#113", "#114"].map((id, i) => [
      id.slice(1), [{ id: 1 + i, body: renderStateComment(toPublicState({ ...newWorkItem(id as `#${number}`), state: "review" })), user: BOT }],
    ]));
    const seed = (o: object) => writeFileSync(db, JSON.stringify({ ...tickets(), ...o }));
    const untouched = () => expect({ 113: comments()["113"], 114: comments()["114"] }).toEqual(tickets());
    const checksItem = (r: RunResult) =>
      (JSON.parse(readFileSync(join(r.jobs.checks!.temp, "checks.json"), "utf8")) as { work_item: string }).work_item;

    it("control: a linked PR is capped, reviewed and recorded on its ticket", () => {
      seed(LINKED);
      const r = review(head({}));
      expect(modelCalls(), log(r)).toBe(1);
      expect(recorded(r).outcome, log(r)).toBe("recorded");
      expect(comments()["113"]!.map((c) => c.body.split("\n")[0])).toEqual(["<!-- factory-state v1 -->", "<!-- factory-usage v1 -->"]);
      expect(comments()["114"]).toEqual(tickets()["114"]);
      expect(checksItem(r)).toBe("#113");
    });

    it.each<[string, object]>([
      ["names another ticket than its link", { ...pull("Closes #114"), [PR]: [link("#113")] }],
      ["names another ticket in a different form", { ...pull("Resolves: https://github.com/example-org/example-app/issues/114"), [PR]: [link("#113")] }],
      ["has a link someone else edited", { ...pull("Closes #113"), [PR]: [{ ...link("#113"), editors: ["synthetic-user"] }] }],
      ["has a link copied from another PR", { ...pull("Closes #113"), [PR]: [link("#113", 199)] }],
      ["has a link whose marker someone else took out", { ...pull("Closes #113"), [PR]: [{ ...link("#113"), body: "tidied", was: link("#113").body, editors: ["synthetic-user"] }] }],
      ["has two links", { ...pull("Closes #113"), [PR]: [link("#113"), { ...link("#114"), id: 9001 }] }],
    ])("a PR that %s is not reviewed, says why, and changes no ticket", (_, db) => {
      seed(db);
      const r = review(head({}));
      expect(modelCalls(), log(r)).toBe(0);
      expect(r.jobs.review!.result).toBe("failure");
      expect(readFileSync(join(r.jobs.review!.temp, "review/summary.md"), "utf8")).toMatch(/not run[\s\S]*person/);
      untouched();
      expect(checksItem(r)).toBe("#200");
    });

    it.each<[string, object]>([
      ["no link", pull("Closes #113")],
      ["no link, only a look-alike by someone else", { ...pull("Closes #113"), [PR]: [{ ...link("#113"), user: { login: "synthetic-user" } }] }],
      ["no link, though its author and assignee are the ticket's", { _issues: {
        [PR]: { body: "Closes #113", pull_request: {}, user: { login: "synthetic-user" }, assignees: [{ login: "synthetic-user" }] },
        113: { body: "", user: { login: "synthetic-user" }, assignees: [{ login: "synthetic-user" }] },
      } }],
    ])("a PR with %s is reviewed under its own number and changes no ticket", (_, db) => {
      seed(db);
      const r = review(head({}), { item: "#200" });
      expect(modelCalls(), log(r)).toBe(1);
      expect(recorded(r).outcome, log(r)).toBe("skipped");
      untouched();
      expect(comments()[PR]!.some((c) => c.body.includes('"work_item": "#200"'))).toBe(true);
      expect(checksItem(r)).toBe("#200");
    });

    it("variant: an unlinked PR still has a cap of its own", () => {
      seed(pull("Closes #113"));
      review(head({}), { item: "#200", tokens: 250_000 });
      const r = review(head({}), { item: "#200" });
      expect(modelCalls(), log(r)).toBe(1);
      expect(r.jobs.review!.result).toBe("failure");
    });

    describe("the Factory link workflow", () => {
      const files = [TEMPLATE, LIVE].map((f) => f.replace("factory.yml", "factory-link.yml"));
      const claim = (actor: string, item = "113") => {
        const step = loadWorkflow(files[0]!).jobs.link!.steps.find((s) => s.name === "Link the PR")!;
        const ws = temp("factory-link-");
        symlinkSync(factory, join(ws, ".factory-tool"));
        return spawnSync("bash", ["-eo", "pipefail", "-c", step.run!], {
          encoding: "utf8",
          env: {
            ...process.env, GITHUB_WORKSPACE: ws, GITHUB_REPOSITORY: "example-org/example-app", GITHUB_API_URL: apiUrl,
            GITHUB_TOKEN: "synthetic-token", FACTORY_LOGINS: "", PR: "200", ITEM: item, ACTOR: actor,
          },
        });
      };

      it("a person with write access links the PR, and its next review counts on the ticket", () => {
        seed({ _issues: { ...pull("Closes #113")._issues, 113: {} } });
        const out = claim("synthetic-maintainer", "#113");
        expect(out.status, out.stderr).toBe(0);
        const r = review(head({}));
        expect(recorded(r).outcome, log(r)).toBe("recorded");
      });

      it.each([["someone without write access", "synthetic-user", "113"], ["a ticket the PR doesn't say it closes", "synthetic-maintainer", "114"]])(
        "refuses %s", (_, actor, item) => {
          seed({ _issues: { ...pull("Closes #113")._issues, 113: {}, 114: {} } });
          expect(claim(actor, item).status).toBe(1);
          expect(comments()[PR]).toBeUndefined();
        });

      it("takes the person from the run, runs only from the default branch, and the live copy matches the template", () => {
        const [template, live] = files.map((f) => loadWorkflow(f));
        for (const wf of [template!, live!]) {
          expect(wf.jobs.link!.if).toContain("default_branch");
          expect(wf.jobs.link!.steps.find((s) => s.name === "Link the PR")!.env!.ACTOR).toBe("${{ github.triggering_actor }}");
        }
        expect(live!.jobs).toEqual(template!.jobs);
      });
    });

    it.each([["template", TEMPLATE], ["live", LIVE]])("%s: no step reads the PR's description, title or branch name", (_, file) => {
      expect(readFileSync(file, "utf8")).not.toMatch(/pull_request\.(body|title|head\.ref)|head_ref|pr-body/);
    });
  });

  for (const [label, file] of [["template", TEMPLATE], ["live", LIVE]] as const) {
    it(`${label}: every record the workflow reads or writes uses the issue store`, () => {
      const wf = loadWorkflow(file);
      expect(wf.env).not.toHaveProperty("STATE_STORE");
      const lines = Object.values(wf.jobs).flatMap((j) => j.steps).map((s) => s.run ?? "").join("\n").replace(/\\\n\s*/g, " ").split("\n");
      const uses = lines.filter((l) => /review\.js" record|usage\.js" (check|record)/.test(l));
      expect(uses).toHaveLength(5); // the cap check and the usage of the run and of its one repair (#164), the review
      for (const l of uses) expect(l).toContain('--store issue --repo "$GITHUB_REPOSITORY"');
    });
  }

});
