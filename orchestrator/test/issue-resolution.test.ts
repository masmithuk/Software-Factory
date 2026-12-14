// GitHub issue events → resume / abandon (#58). All logins and data are synthetic. No live data.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { escalationMarker } from "../src/escalation.js";
import {
  RESET_COUNTERS_LABEL,
  RESUME_LABELS,
  applyIssueEvent,
  decideIssueEvent,
  githubPermissionLookup,
  workItemFromIssueBody,
  type IssuesEvent,
  type PermissionLookup,
} from "../src/issue-resolution.js";
import { newWorkItem, transition, type WorkItem } from "../src/state.js";
import { loadWorkItem, saveWorkItem } from "../src/store.js";

const here = (p: string) => join(dirname(fileURLToPath(import.meta.url)), p);
const NOW = new Date("2026-12-12T12:00:00Z");
const ID = "#958" as const;
const ISSUE = 4001;

function blockedItem(): WorkItem {
  const item: WorkItem = { ...newWorkItem(ID), state: "checks", fix_rounds: 3 };
  const r = transition(item, { type: "escalate", detail: "synthetic" }, DEFAULT_CONFIG, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

const BODY = `${escalationMarker(blockedItem())}\nWork item ${ID} is blocked: synthetic.`;

function labelled(label: string, extra: { labels?: string[]; sender?: IssuesEvent["sender"]; body?: string } = {}): IssuesEvent {
  return {
    action: "labeled",
    label: { name: label },
    sender: extra.sender ?? { login: "synthetic-maintainer", type: "User" },
    issue: {
      number: ISSUE,
      body: extra.body ?? BODY,
      state_reason: null,
      labels: (extra.labels ?? ["factory:blocked", label]).map((name) => ({ name })),
    },
  };
}

function closed(stateReason: string, sender: IssuesEvent["sender"] = { login: "synthetic-maintainer", type: "User" }): IssuesEvent {
  return {
    action: "closed",
    sender,
    issue: { number: ISSUE, body: BODY, state_reason: stateReason, labels: [{ name: "factory:blocked" }] },
  };
}

const writeAccess: PermissionLookup = () => Promise.resolve("write");

describe("reading the work item from the issue", () => {
  it("takes the id from the escalation marker", () => {
    expect(workItemFromIssueBody(BODY)).toBe(ID);
    expect(workItemFromIssueBody("Work item #958 is blocked")).toBeUndefined();
    expect(workItemFromIssueBody(null)).toBeUndefined();
  });
});

describe("each resume label", () => {
  it.each(Object.entries(RESUME_LABELS))("%s resumes to %s and keeps counters by default", async (label, to) => {
    const d = await decideIssueEvent(labelled(label), writeAccess);
    expect(d).toMatchObject({
      outcome: "resolve",
      issue: ISSUE,
      work_item: ID,
      actor: "synthetic-maintainer",
      event: { type: "resume", to, fix_rounds: "keep", resolution: { by: { kind: "human", login: "synthetic-maintainer" }, via: "label" } },
    });
  });

  it(`${RESET_COUNTERS_LABEL} alongside a resume label resets counters`, async () => {
    const d = await decideIssueEvent(
      labelled("factory:resume-fixing", { labels: ["factory:blocked", RESET_COUNTERS_LABEL, "factory:resume-fixing"] }),
      writeAccess,
    );
    expect(d).toMatchObject({ outcome: "resolve", event: { type: "resume", to: "fixing", fix_rounds: "reset" } });
  });

  it(`${RESET_COUNTERS_LABEL} on its own does nothing`, async () => {
    expect((await decideIssueEvent(labelled(RESET_COUNTERS_LABEL), writeAccess)).outcome).toBe("ignore");
  });

  it("admin access is also enough", async () => {
    expect((await decideIssueEvent(labelled("factory:resume-checks"), () => Promise.resolve("admin"))).outcome).toBe("resolve");
  });
});

describe("abandon", () => {
  it("closing as not planned abandons", async () => {
    const d = await decideIssueEvent(closed("not_planned"), writeAccess);
    expect(d).toMatchObject({ outcome: "resolve", work_item: ID, event: { type: "abandon", resolution: { via: "issue-close" } } });
  });

  it("closing as completed is ignored", async () => {
    expect((await decideIssueEvent(closed("completed"), writeAccess)).outcome).toBe("ignore");
  });
});

describe("ignored events", () => {
  it.each([
    ["another label", labelled("bug")],
    ["a resume label on an issue that isn't factory:blocked", labelled("factory:resume-checks", { labels: ["factory:resume-checks"] })],
    ["a pull request", { ...labelled("factory:resume-checks"), issue: { ...labelled("factory:resume-checks").issue, pull_request: {} } }],
    ["another action", { ...labelled("factory:resume-checks"), action: "edited" }],
  ])("%s", async (_name, e) => {
    const lookup = vi.fn(writeAccess);
    expect((await decideIssueEvent(e, lookup)).outcome).toBe("ignore");
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("rejected actors", () => {
  it.each([
    ["github-actions[bot]", { login: "github-actions[bot]", type: "Bot" }],
    ["any app bot", { login: "synthetic-app[bot]", type: "Bot" }],
    ["a Bot-typed account without the suffix", { login: "synthetic-automation", type: "Bot" }],
    ["a [bot] login claiming to be a user", { login: "synthetic-app[bot]", type: "User" }],
    ["the factory's own account", { login: "Synthetic-Factory", type: "User" }],
    ["no sender", undefined],
  ])("%s, without asking GitHub for its permission", async (_name, sender) => {
    const lookup = vi.fn(writeAccess);
    const e = { ...labelled("factory:resume-checks"), sender };
    const d = await decideIssueEvent(e, lookup, { factoryLogins: ["synthetic-factory"] });
    expect(d.outcome).toBe("reject");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("bots cannot abandon either", async () => {
    expect((await decideIssueEvent(closed("not_planned", { login: "github-actions[bot]", type: "Bot" }), writeAccess)).outcome).toBe("reject");
  });

  it.each(["read", "triage", "none", ""])("a person with %s access", async (level) => {
    const d = await decideIssueEvent(labelled("factory:resume-checks"), () => Promise.resolve(level));
    expect(d).toMatchObject({ outcome: "reject", actor: "synthetic-maintainer" });
    expect(d.outcome === "reject" && d.why).toMatch(/write access is needed/);
  });

  it("a failed permission lookup rejects (fails closed)", async () => {
    const d = await decideIssueEvent(labelled("factory:resume-checks"), () => Promise.reject(new Error("HTTP 500")));
    expect(d).toMatchObject({ outcome: "reject" });
  });
});

describe("rejected shapes", () => {
  it("two resume labels at once", async () => {
    const e = labelled("factory:resume-checks", { labels: ["factory:blocked", "factory:resume-checks", "factory:resume-fixing"] });
    expect(await decideIssueEvent(e, writeAccess)).toMatchObject({ outcome: "reject", why: expect.stringMatching(/more than one/) });
  });

  it("no escalation marker in the issue body", async () => {
    const e = labelled("factory:resume-checks", { body: "Work item #958 is blocked" });
    expect(await decideIssueEvent(e, writeAccess)).toMatchObject({ outcome: "reject", why: expect.stringMatching(/marker/) });
  });
});

describe("applying to the stored work item", () => {
  async function stateDir(item?: WorkItem): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "factory-resolve-"));
    if (item) await saveWorkItem(dir, item);
    return dir;
  }
  const deps = (dir: string, extra = {}) => ({ lookup: writeAccess, stateDir: dir, config: DEFAULT_CONFIG, now: NOW, ...extra });

  it("resume: saves the item, records who/when/why, and tells the workflow to tidy the issue", async () => {
    const dir = await stateDir(blockedItem());
    const e = labelled("factory:resume-checks", { labels: ["factory:blocked", RESET_COUNTERS_LABEL, "factory:resume-checks", "bug"] });
    const r = await applyIssueEvent(e, deps(dir));
    expect(r).toMatchObject({ outcome: "applied", action: "resume", state: "checks", close: true, dry_run: false });
    expect(r.outcome === "applied" && r.remove_labels.sort()).toEqual(["factory:blocked", "factory:reset-counters", "factory:resume-checks"]);
    const saved = await loadWorkItem(dir, ID);
    expect(saved?.state).toBe("checks");
    expect(saved?.fix_rounds).toBe(0);
    expect(saved?.resolutions?.at(-1)).toEqual({
      action: "resume",
      at: NOW.toISOString(),
      by: "synthetic-maintainer",
      via: "label",
      reason: `label factory:resume-checks on issue #${ISSUE}`,
      blocked_reason: "manual",
      to: "checks",
      fix_rounds: "reset",
    });
    expect(saved?.history.at(-1)).toMatchObject({ event: "resume", from: "blocked", to: "checks" });
  });

  it("abandon: saves the item as abandoned and leaves the issue closed", async () => {
    const dir = await stateDir(blockedItem());
    const r = await applyIssueEvent(closed("not_planned"), deps(dir));
    expect(r).toMatchObject({ outcome: "applied", action: "abandon", state: "abandoned", close: false, remove_labels: [] });
    const saved = await loadWorkItem(dir, ID);
    expect(saved?.resolutions?.at(-1)).toMatchObject({ action: "abandon", via: "issue-close", by: "synthetic-maintainer" });
  });

  it("dry run decides but doesn't save", async () => {
    const dir = await stateDir(blockedItem());
    const r = await applyIssueEvent(labelled("factory:resume-building"), deps(dir, { dryRun: true }));
    expect(r).toMatchObject({ outcome: "applied", state: "building", dry_run: true });
    expect((await loadWorkItem(dir, ID))?.state).toBe("blocked");
  });

  it("rejections come with a comment for the issue and change nothing", async () => {
    const dir = await stateDir(blockedItem());
    const r = await applyIssueEvent(labelled("factory:resume-checks"), deps(dir, { lookup: () => Promise.resolve("read") }));
    expect(r.outcome).toBe("rejected");
    expect(r.outcome === "rejected" && r.comment).toMatch(/action not applied[\s\S]*write access/);
    expect((await loadWorkItem(dir, ID))?.state).toBe("blocked");
  });

  it("no stored state for the item is a rejection", async () => {
    const r = await applyIssueEvent(labelled("factory:resume-checks"), deps(await stateDir()));
    expect(r).toMatchObject({ outcome: "rejected", work_item: ID, why: expect.stringMatching(/no stored state/) });
  });

  it("an item that is no longer blocked is a rejection", async () => {
    const dir = await stateDir({ ...newWorkItem(ID), state: "checks" });
    const r = await applyIssueEvent(labelled("factory:resume-checks"), deps(dir));
    expect(r).toMatchObject({ outcome: "rejected", why: expect.stringMatching(/not allowed in state checks/) });
  });

  it("ignored events touch nothing", async () => {
    const dir = await stateDir(blockedItem());
    expect(await applyIssueEvent(labelled("bug"), deps(dir))).toEqual({ outcome: "ignored", why: "label bug is not a resume label" });
  });
});

describe("GitHub permission lookup", () => {
  it("reads the collaborator permission with the token", async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ permission: "write" }), { status: 200 })));
    const lookup = githubPermissionLookup({ owner: "synthetic-org", repo: "synthetic-repo", token: "t0k", fetch });
    expect(await lookup("synthetic-maintainer")).toBe("write");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/synthetic-org/synthetic-repo/collaborators/synthetic-maintainer/permission");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer t0k");
  });

  it("404 means no access; other errors throw", async () => {
    const notFound = githubPermissionLookup({ owner: "o", repo: "r", token: "t", fetch: () => Promise.resolve(new Response("", { status: 404 })) });
    expect(await notFound("x")).toBe("none");
    const broken = githubPermissionLookup({ owner: "o", repo: "r", token: "t", fetch: () => Promise.resolve(new Response("", { status: 502 })) });
    await expect(broken("x")).rejects.toThrow("HTTP 502");
  });
});

describe("resolve CLI (dry-run harness)", () => {
  const bin = here("../dist/src/bin/resolve.js");
  let repo: string;
  const run = (args: string[]) => {
    try {
      return { code: 0, out: execFileSync("node", [bin, ...args, repo], { encoding: "utf8", stdio: "pipe", env: { ...process.env, GITHUB_TOKEN: "" } }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };
  const eventFile = (e: IssuesEvent) => {
    const f = join(repo, `event-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(f, JSON.stringify(e));
    return f;
  };

  beforeAll(async () => {
    execFileSync("npm", ["run", "build"], { cwd: here(".."), stdio: "ignore" });
    repo = mkdtempSync(join(tmpdir(), "factory-resolve-cli-"));
    await saveWorkItem(join(repo, ".factory/state"), blockedItem());
  }, 120_000);

  it("applies a resume in dry-run without saving", () => {
    const r = run(["--event", eventFile(labelled("factory:resume-fixing")), "--dry-run", "--permission", "write"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ outcome: "applied", state: "fixing", dry_run: true });
    expect(JSON.parse(readFileSync(join(repo, ".factory/state/958.json"), "utf8")).state).toBe("blocked");
  });

  it("exits 1 for a rejected read-only actor", () => {
    const r = run(["--event", eventFile(labelled("factory:resume-checks")), "--dry-run", "--permission", "read"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).outcome).toBe("rejected");
  });

  it("exits 1 for the factory's own login", () => {
    const e = labelled("factory:resume-checks", { sender: { login: "synthetic-factory", type: "User" } });
    const r = run(["--event", eventFile(e), "--factory-logins", "synthetic-factory", "--dry-run", "--permission", "write"]);
    expect(r.code).toBe(1);
  });

  it("--store issue needs a repo and a token, and an unknown store is a usage error (#98)", () => {
    const e = eventFile(labelled("factory:resume-checks"));
    expect(run(["--event", e, "--store", "issue", "--dry-run", "--permission", "write"]).code).toBe(2);
    expect(run(["--event", e, "--store", "issue", "--repo", "synthetic-org/synthetic-repo", "--dry-run", "--permission", "write"]).code).toBe(2);
    expect(run(["--event", e, "--store", "cloud", "--dry-run", "--permission", "write"]).code).toBe(2);
  });

  it("refuses --permission outside dry-run, and runs without a token only in dry-run", () => {
    expect(run(["--event", eventFile(labelled("factory:resume-checks")), "--permission", "write"]).code).toBe(2);
    expect(existsSync(bin)).toBe(true);
  });
});

describe("factory-resolve workflow", () => {
  const template = readFileSync(here("../../templates/.github/workflows/factory-resolve.yml"), "utf8");
  const live = readFileSync(here("../../.github/workflows/factory-resolve.yml"), "utf8");
  const shared = (s: string) => s.split("\n").filter((l) => !/# per-repo\b/.test(l));

  it("this repo's copy matches the template apart from `# per-repo` lines", () => {
    expect(shared(live)).toEqual(shared(template));
  });

  it("runs on issue label/close only, with least-privilege permissions", () => {
    expect(template).toMatch(/^on:\n {2}issues:\n {4}types: \[labeled, closed\]$/m);
    expect(template).toMatch(/^permissions: \{\}$/m);
    const jobPerms = /^ {4}permissions:\n((?: {6}.+\n)+)/m.exec(template)?.[1] ?? "";
    expect(jobPerms.trim().split("\n").map((l) => l.trim()).sort()).toEqual(["contents: read", "issues: write"]);
    expect(template).not.toMatch(/pull_request_target|secrets\./);
  });

  it("never inlines issue or label text into a script", () => {
    for (const line of template.split("\n")) {
      if (/github\.event\.(issue\.(title|body)|comment|label\.name)/.test(line)) {
        expect(line).not.toMatch(/^\s+(run:|node |gh |echo )/);
        expect(line).not.toMatch(/\$\{\{.*github\.event\.issue\.(title|body)/);
      }
    }
    expect(template).toContain('--event "$GITHUB_EVENT_PATH"');
  });
});
