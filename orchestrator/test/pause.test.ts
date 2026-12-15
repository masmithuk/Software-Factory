// Pausing an item, telling people, and carrying on (#138). An in-memory GitHub; synthetic data only.
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import { validate, type UsageEntry } from "../src/contracts.js";
import type { GitHubIssue, IssuesApi } from "../src/github-issues.js";
import { issueCommentStateStore, type IssueComment } from "../src/issue-state.js";
import {
  PAUSE_MARKER, PAUSED_LABEL, RESUME_LABEL, STATUS_LABEL, STATUS_MARKER,
  applyResumeLabel, listPaused, pauseItem, resumeDue, updateStatus, type PauseDeps,
} from "../src/pause.js";
import { newWorkItem, type WorkItem, type WorkItemId } from "../src/index.js";
import { issueCommentUsageStore, renderUsageComment } from "../src/usage-store.js";

const NOW = new Date("2026-12-15T09:30:00Z");
const RESET = "2026-12-15T15:00:00.000Z";
const AFTER = new Date("2026-12-15T15:17:00Z");
const BOT = "github-actions[bot]";
const SHA = "a".repeat(40);

class FakeGitHub implements IssuesApi {
  issues = new Map<number, GitHubIssue & { open: boolean }>();
  comments = new Map<number, IssueComment[]>();
  reran: number[] = [];
  runHead = SHA;
  prHead: { open: boolean; head: string } = { open: true, head: SHA };
  broken = new Set<string>();
  private next = 1000;
  private fail(what: string) { if (this.broken.has(what)) throw new Error(`HTTP 500 ${what}`); }
  issue(number: number) {
    if (!this.issues.has(number)) this.issues.set(number, { number, body: "", labels: [], user: { login: "synthetic-dev" }, open: true });
    return this.issues.get(number)!;
  }
  async list(n: number) { return this.comments.get(n) ?? []; }
  async create(n: number, body: string, login = BOT) {
    this.fail("comment");
    const c: IssueComment = { id: this.next++, body, user: { login }, editors: [] };
    this.comments.set(n, [...(this.comments.get(n) ?? []), c]);
    return c;
  }
  async update(id: number, body: string) {
    const c = [...this.comments.values()].flat().find((x) => x.id === id)!;
    c.body = body;
    c.editors = [...c.editors!, BOT];
    return c;
  }
  async listSince(_: Date, wanted: (c: IssueComment) => boolean) { return [...this.comments.values()].flat().filter(wanted); }
  async listByLabel(label: string) { return [...this.issues.values()].filter((i) => i.open && i.labels.includes(label)); }
  async addLabel(n: number, label: string) { this.fail("label"); this.issue(n).labels.push(label); }
  async removeLabel(n: number, label: string) { const i = this.issue(n); i.labels = i.labels.filter((l) => l !== label); }
  async createIssue(i: { title: string; body: string; labels: string[] }) {
    const number = this.next++;
    this.issues.set(number, { number, body: i.body, labels: i.labels, user: { login: BOT }, open: true });
    return { number };
  }
  async updateIssue(n: number, body: string) { this.issue(n).body = body; }
  async rerunFailedJobs(run: number) { this.fail("rerun"); this.reran.push(run); }
  async runHeadSha() { return this.runHead; }
  async pull() { return this.prHead; }
}

let gh: FakeGitHub;
let config: FactoryConfig;
beforeEach(() => {
  gh = new FakeGitHub();
  config = structuredClone(DEFAULT_CONFIG);
  config.time_zone = "Europe/London";
});
const deps = (now = NOW): PauseDeps => ({
  store: issueCommentStateStore({ api: gh }), usage: issueCommentUsageStore({ api: gh }),
  trustedAuthors: [BOT], github: gh, config, now,
});
const seed = (id: WorkItemId, extra: Partial<WorkItem> = {}) => deps().store.save({ ...newWorkItem(id), state: "review", ...extra });
const load = (id: WorkItemId) => deps().store.load(id);
const spend = (n: number, input: number, stage: UsageEntry["stage"] = "review") => gh.create(n, renderUsageComment({
  timestamp: "2026-12-14T09:00:00Z", work_item: `#${n}`, stage, task: stage, model: "sonnet", tokens: { input, output: 0 }, outcome: "ok",
}));
const pauseComments = (n: number) => (gh.comments.get(n) ?? []).filter((c) => c.body?.startsWith(PAUSE_MARKER));
const limit = { cause: "usage-limit" as const, resume_at: RESET };
const pauseIt = (id: WorkItemId, extra: object = {}, now = NOW) => pauseItem(id, { ...limit, ...extra }, { stage: "review", run: 777, pr: 200 }, deps(now));

describe("pausing", () => {
  it("saves the state, labels the issue and says which limit, when it resets in local time, what waits and the cost to finish", async () => {
    await seed("#42");
    gh.issue(50).labels.push(PAUSED_LABEL);
    gh.issue(51).labels.push("factory:review");
    await spend(42, 30_000);
    await spend(42, 50_000);
    const r = await pauseIt("#42");
    expect(r).toMatchObject({ outcome: "paused", work_item: "#42", warnings: [] });
    expect(await load("#42")).toMatchObject({ state: "paused", paused: { from: "review", run: 777, pr: 200 } });
    expect(gh.issue(42).labels).toContain(PAUSED_LABEL);
    const [c] = pauseComments(42);
    expect(c!.body).toContain("plan's usage limit");
    expect(c!.body).toContain("Tue 15 Dec 2026, 15:00 (Europe/London)");
    expect(c!.body).toContain("#50, #51");
    expect(c!.body).toContain("about 40,000 tokens");
    expect(c!.body).toContain("120,000");
    expect(c!.body).toMatch(/Wait[\s\S]*factory:resume/);
  });

  it("shows summer time as local time", async () => {
    await seed("#42");
    await pauseIt("#42", { resume_at: "2026-07-01T14:00:00Z" }, new Date("2026-07-01T09:00:00Z"));
    expect(pauseComments(42)[0]!.body).toContain("Wed 1 Jul 2026, 15:00 (Europe/London)");
  });

  it("starts a record for a ticket the factory has no state for yet", async () => {
    expect((await pauseIt("#42")).outcome).toBe("paused");
    expect(await load("#42")).toMatchObject({ state: "paused", paused: { from: "review" } });
  });

  it("updates its one comment when the item pauses again", async () => {
    await seed("#42");
    await pauseIt("#42");
    await resumeDue(deps(AFTER));
    await pauseIt("#42", { cause: "credit", resume_at: undefined }, AFTER);
    expect(pauseComments(42)).toHaveLength(1);
    expect(pauseComments(42)[0]!.body).toContain("credit");
  });

  it("doesn't trust a look-alike comment", async () => {
    await seed("#42");
    await gh.create(42, `${PAUSE_MARKER}\nfake`, "synthetic-stranger");
    await pauseIt("#42");
    expect(pauseComments(42)).toHaveLength(2);
  });

  it("is still paused when GitHub won't take the label or comment", async () => {
    await seed("#42");
    gh.broken.add("label");
    const r = await pauseIt("#42");
    expect(r.outcome === "paused" && r.warnings.join()).toMatch(/HTTP 500 label/);
    expect((await load("#42"))?.state).toBe("paused");
    expect(pauseComments(42)).toHaveLength(1);
  });

  it("leaves a blocked item blocked", async () => {
    await seed("#42", { state: "blocked", blocked: { reason: "cost-cap", detail: "x", from: "review", notify: true } });
    expect(await pauseIt("#42")).toMatchObject({ outcome: "not-paused" });
    expect((await load("#42"))?.state).toBe("blocked");
    expect(gh.issue(42).labels).toEqual([]);
  });

  it("logs a budget pause, which had no run of its own to log", async () => {
    await seed("#42");
    await pauseIt("#42", { cause: "budget", resume_at: "2027-01-01T00:00:00Z" });
    expect((await deps().usage.list("#42")).at(-1)).toMatchObject({ outcome: "paused", pause_cause: "budget", model: "none", tokens: { input: 0, output: 0 } });
    await seed("#43");
    await pauseIt("#43");
    expect(await deps().usage.list("#43")).toEqual([]);
  });
});

describe("carrying on by the schedule", () => {
  beforeEach(async () => { await seed("#42"); });

  it("does nothing before the reset", async () => {
    await pauseIt("#42");
    expect(await resumeDue(deps(new Date("2026-12-15T14:59:00Z")))).toMatchObject({ resumed: [], waiting: ["#42"] });
    expect(gh.reran).toEqual([]);
  });

  it("after the reset: back to the same step, the stopped run restarted once, label gone, comment updated, usage logged", async () => {
    await pauseIt("#42");
    expect(await resumeDue(deps(AFTER))).toMatchObject({ resumed: [{ work_item: "#42", restart: "restarted" }], waiting: [] });
    expect((await load("#42"))?.state).toBe("review");
    expect(gh.reran).toEqual([777]);
    expect(gh.issue(42).labels).not.toContain(PAUSED_LABEL);
    expect(pauseComments(42)).toHaveLength(1);
    expect(pauseComments(42)[0]!.body).toMatch(/carrying on/);
    expect((await deps().usage.list("#42")).at(-1)).toMatchObject({ outcome: "resumed", pause_cause: "usage-limit", model: "none" });
    expect(await resumeDue(deps(AFTER))).toMatchObject({ resumed: [], waiting: [] });
    expect(gh.reran).toEqual([777]);
  });

  it("never resumes a credit pause", async () => {
    await pauseIt("#42", { cause: "credit", resume_at: undefined });
    expect(await resumeDue(deps(new Date("2027-06-01T00:00:00Z")))).toMatchObject({ resumed: [], waiting: ["#42"] });
  });

  it("resumes a budget pause when the budget is raised, not before", async () => {
    config.budget.monthly_tokens = 1_000;
    await spend(7, 1_000);
    await pauseIt("#42", { cause: "budget", resume_at: "2027-01-01T00:00:00Z" });
    expect((await resumeDue(deps())).resumed).toEqual([]);
    config.budget.monthly_tokens = 5_000;
    expect((await resumeDue(deps())).resumed).toHaveLength(1);
  });

  it("doesn't restart a review of code that has since changed", async () => {
    await pauseIt("#42");
    gh.prHead = { open: true, head: "b".repeat(40) };
    expect((await resumeDue(deps(AFTER))).resumed[0]).toMatchObject({ restart: "changed" });
    expect(gh.reran).toEqual([]);
    expect(pauseComments(42)[0]!.body).toContain("factory:review");
  });

  it("is started once when the hourly check and a person get there together", async () => {
    await pauseIt("#42");
    const stale = await load("#42");
    const slow: PauseDeps = { ...deps(AFTER), store: { ...deps().store, load: () => Promise.resolve(stale) } };
    await resumeDue(deps(AFTER));
    expect((await resumeDue({ ...slow, now: new Date("2026-12-15T15:18:00Z") })).resumed).toEqual([]);
    gh.issue(42).labels.push(PAUSED_LABEL);
    expect((await resumeDue({ ...slow, now: new Date("2026-12-15T15:18:00Z") })).errors.join()).toMatch(/append-only/);
    expect(gh.reran).toEqual([777]);
  });

  it("says so when the run can't be restarted", async () => {
    await pauseIt("#42");
    gh.broken.add("rerun");
    expect((await resumeDue(deps(AFTER))).resumed[0]).toMatchObject({ restart: "failed" });
    expect(pauseComments(42)[0]!.body).toContain("factory:review");
  });

  it("one item it can't read doesn't hold up the others", async () => {
    await pauseIt("#42");
    gh.issue(41).labels.push(PAUSED_LABEL);
    await gh.create(41, "<!-- factory-state v1 -->\nbroken");
    const r = await resumeDue(deps(AFTER));
    expect(r.resumed).toHaveLength(1);
    expect(r.errors.join()).toMatch(/#41/);
  });

  it("a label someone added by hand resumes nothing", async () => {
    gh.issue(42).labels.push(PAUSED_LABEL);
    expect(await resumeDue(deps(AFTER))).toMatchObject({ resumed: [] });
    expect(gh.issue(42).labels).toEqual([]);
  });
});

describe("factory:resume", () => {
  beforeEach(async () => { await seed("#42"); await pauseIt("#42"); });
  const event = (sender: object = { login: "synthetic-dev", type: "User" }, labels: string[] = [PAUSED_LABEL, RESUME_LABEL]) => ({
    action: "labeled", label: { name: RESUME_LABEL }, sender, issue: { number: 42, labels: labels.map((name) => ({ name })) },
  });
  const resume = (e: object, permission = "write") => {
    gh.issue(42).labels.push(RESUME_LABEL);
    return applyResumeLabel(e, () => Promise.resolve(permission), deps(), { factoryLogins: ["synthetic-factory"] });
  };

  it.each(["write", "admin"])("by a person with %s access carries on now", async (permission) => {
    expect(await resume(event(), permission)).toMatchObject({ outcome: "resumed", restart: "restarted" });
    const item = await load("#42");
    expect(item).toMatchObject({ state: "review", pauses: [{ ended_by: "synthetic-dev", via: "label" }] });
    expect(gh.issue(42).labels).toEqual([]);
  });

  it.each([
    ["a bot", { login: "some-app[bot]", type: "Bot" }, "write"],
    ["the workflow token", { login: BOT, type: "Bot" }, "write"],
    ["the factory's own account", { login: "synthetic-factory", type: "User" }, "admin"],
    ["someone who can only read", { login: "synthetic-reader", type: "User" }, "read"],
    ["someone who can only triage", { login: "synthetic-triager", type: "User" }, "triage"],
  ])("by %s is refused, with a reason, and nothing changes", async (_, sender, permission) => {
    const r = await resume(event(sender), permission);
    expect(r.outcome).toBe("rejected");
    expect((await load("#42"))?.state).toBe("paused");
    expect(gh.reran).toEqual([]);
    expect(gh.issue(42).labels).toEqual([PAUSED_LABEL]); // so a person can add it again
    expect(gh.comments.get(42)!.at(-1)!.body).toMatch(/not applied/);
  });

  it("is refused when access can't be checked", async () => {
    const r = await applyResumeLabel(event(), () => Promise.reject(new Error("HTTP 500")), deps());
    expect(r.outcome).toBe("rejected");
  });

  it("can't get round the budget", async () => {
    await seed("#43");
    config.budget.monthly_tokens = 1_000;
    await spend(7, 2_000);
    await pauseItem("#43", { cause: "budget", resume_at: "2027-01-01T00:00:00Z" }, { stage: "review" }, deps());
    const e = { ...event(), issue: { number: 43, labels: [{ name: RESUME_LABEL }] } };
    const r = await applyResumeLabel(e, () => Promise.resolve("admin"), deps());
    expect(r).toMatchObject({ outcome: "rejected", why: expect.stringMatching(/reviewed PR/) as string });
  });

  it("on an item that isn't paused, or other labels, does nothing", async () => {
    expect((await applyResumeLabel({ ...event(), label: { name: "bug" } }, () => Promise.resolve("admin"), deps())).outcome).toBe("ignored");
    await seed("#44");
    const r = await applyResumeLabel({ ...event(), issue: { number: 44, labels: [] } }, () => Promise.resolve("admin"), deps());
    expect(r).toMatchObject({ outcome: "rejected", why: expect.stringMatching(/not paused/) as string });
  });
});

describe("the status issue", () => {
  const status = () => [...gh.issues.values()].filter((i) => i.labels.includes(STATUS_LABEL));

  it("isn't opened while there is nothing to say", async () => {
    expect(await updateStatus(deps())).toMatchObject({ outcome: "nothing-to-report" });
    expect(status()).toHaveLength(0);
  });

  it("is one issue listing everything paused and why, kept up to date", async () => {
    await seed("#42");
    await seed("#43");
    await pauseIt("#42");
    await pauseIt("#43", { cause: "credit", resume_at: undefined });
    expect(await updateStatus(deps())).toMatchObject({ outcome: "created" });
    expect(status()[0]!.body).toContain(STATUS_MARKER);
    expect(status()[0]!.body).toMatch(/#42 .*plan's usage limit.*15:00/);
    expect(status()[0]!.body).toMatch(/#43 .*credit.*person/);
    await resumeDue(deps(AFTER));
    expect(await updateStatus(deps(AFTER))).toMatchObject({ outcome: "updated" });
    expect(status()).toHaveLength(1);
    expect(status()[0]!.body).not.toContain("| #42 ");
  });

  it("warns once a month from 80% of the budget", async () => {
    config.budget.monthly_tokens = 1_000;
    await spend(7, 799);
    await updateStatus(deps());
    expect(status()).toHaveLength(0);
    await spend(7, 1);
    await updateStatus(deps());
    await updateStatus(deps());
    const n = status()[0]!.number;
    expect(status()[0]!.body).toContain("800 of 1,000");
    expect(gh.comments.get(n)).toHaveLength(1);
    expect(gh.comments.get(n)![0]!.body).toContain("80%");
  });

  it("ignores look-alike issues", async () => {
    gh.issues.set(5, { number: 5, body: STATUS_MARKER, labels: [STATUS_LABEL], user: { login: "synthetic-stranger" }, open: true });
    await seed("#42");
    await pauseIt("#42");
    await updateStatus(deps());
    expect(gh.issue(5).body).toBe(STATUS_MARKER);
    expect(status()).toHaveLength(2);
  });
});

it("lists paused items and their reasons without GitHub (local runs)", async () => {
  await seed("#42");
  await pauseIt("#42");
  expect(listPaused([(await load("#42"))!], "Europe/London")).toEqual([
    "#42 is paused at review: the plan's usage limit. Carries on after Tue 15 Dec 2026, 15:00 (Europe/London).",
  ]);
});

it("pause events fit the usage and provenance contracts, and keep free text out", () => {
  const e = { timestamp: "2026-12-15T09:30:00Z", work_item: "#42", stage: "review", task: "pause", model: "none", tokens: { input: 0, output: 0 }, outcome: "paused", pause_cause: "credit" };
  expect(validate("usage-entry", e).ok).toBe(true);
  expect(validate("usage-entry", { ...e, pause_cause: "ran out of money" }).ok).toBe(false);
});
