// The factory's record of which work item a PR is for (#163, ADR 0018). All data is synthetic.
import { describe, expect, it, vi } from "vitest";
import type { IssueComment } from "../src/issue-state.js";
import { closingRefs, githubIssueReader, linkPr, parseLinkComment, prWorkItem, renderLinkComment, type IssueInfo, type LinkDeps, type PrLink } from "../src/pr-link.js";

const BOT = "github-actions[bot]";
const REPO = "example-org/example-app";
const NOW = new Date("2026-12-15T12:00:00Z");
const link = (over: Partial<PrLink> = {}): PrLink => ({ v: 1, pr: 200, work_item: "#113", by: "synthetic-maintainer", at: "2026-12-15T09:00:00.000Z", ...over });

function github(o: { comments?: Partial<IssueComment>[]; body?: string; issues?: Record<number, Partial<IssueInfo>>; permission?: string } = {}) {
  const comments: IssueComment[] = (o.comments ?? []).map((c, i) => ({ id: i + 1, user: { login: BOT }, editors: [], ...c }));
  const issues: Record<number, Partial<IssueInfo>> = { 200: { isPullRequest: true, body: o.body ?? "" }, 113: {}, ...o.issues };
  const create = vi.fn((_: number, body: string) => {
    const c: IssueComment = { id: 50, body, user: { login: BOT }, editors: [] };
    comments.push(c);
    return Promise.resolve(c);
  });
  const deps: LinkDeps & { repo: string } = {
    repo: REPO,
    comments: { list: () => Promise.resolve(comments), create },
    issue: (n) => (issues[n] ? Promise.resolve({ isPullRequest: false, open: true, body: "", ...issues[n] }) : Promise.reject(new Error("HTTP 404"))),
    permission: () => Promise.resolve(o.permission ?? "write"),
    now: NOW,
  };
  return { deps, create, comments };
}
const claim = (g: ReturnType<typeof github>, over: object = {}) => linkPr({ pr: 200, work_item: "#113", by: "synthetic-maintainer", ...over }, g.deps);

describe("linking a PR to its work item", () => {
  it("writes one record on the PR, saying who linked it and when", async () => {
    const g = github();
    expect(await claim(g)).toEqual({ outcome: "linked", link: link({ at: NOW.toISOString() }) });
    expect(g.create).toHaveBeenCalledWith(200, renderLinkComment(link({ at: NOW.toISOString() })));
    expect(await prWorkItem(200, g.deps)).toEqual({ work_item: "#113", linked: true });
  });

  it("linking it again to the same ticket changes nothing", async () => {
    const g = github({ comments: [{ body: renderLinkComment(link()) }] });
    expect(await claim(g)).toEqual({ outcome: "unchanged", link: link() });
    expect(g.create).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof github>[0], object, RegExp]>([
    ["someone without write access", { permission: "read" }, {}, /write access/],
    ["a bot", {}, { by: "synthetic-app[bot]" }, /only a person/],
    ["the factory's own account", {}, { by: "Synthetic-Factory", factoryLogins: ["synthetic-factory"] }, /only a person/],
    ["a PR already linked to another ticket", { comments: [{ body: renderLinkComment(link({ work_item: "#7" })) }] }, {}, /already linked to #7/],
    ["a PR whose link someone edited", { comments: [{ body: renderLinkComment(link()), editors: ["synthetic-user"] }] }, {}, /edited by/],
    ["an issue given as the PR", { issues: { 200: { isPullRequest: false } } }, {}, /#200 is not a pull request/],
    ["a PR given as the ticket", { issues: { 113: { isPullRequest: true } } }, {}, /#113 is a pull request/],
    ["a closed ticket", { issues: { 113: { open: false } } }, {}, /#113 is closed/],
    ["a ticket that doesn't exist", {}, { work_item: "#999" }, /404/],
    ["a ticket the PR's description disagrees with", { body: "Closes #114" }, {}, /#114/],
  ])("refuses %s and writes nothing", async (_, o, over, why) => {
    const g = github(o);
    await expect(claim(g, over)).rejects.toThrow(why);
    expect(g.create).not.toHaveBeenCalled();
  });

  it("says so if its comment wasn't written by an account the factory trusts", async () => {
    const g = github();
    g.deps.comments.create = (_, body) => Promise.resolve({ id: 1, body, user: { login: "synthetic-maintainer" } });
    await expect(claim(g)).rejects.toThrow(/synthetic-maintainer/);
  });
});

describe("which work item a PR is for", () => {
  it("with no link, is the PR's own number; its description only adds a hint", async () => {
    expect(await prWorkItem(200, github({ body: "Closes #113" }).deps)).toEqual({ work_item: "#200", linked: false });
  });

  it("a PR that closes several tickets is fine if its own is one of them", async () => {
    const g = github({ comments: [{ body: renderLinkComment(link()) }], body: "Closes #7\nCloses #113" });
    expect(await prWorkItem(200, g.deps)).toEqual({ work_item: "#113", linked: true });
  });

  it("variant: GitHub can't be read, so nothing is known: a problem, never 'no link'", async () => {
    const g = github();
    g.deps.comments.list = () => Promise.reject(new Error("HTTP 500"));
    expect(await prWorkItem(200, g.deps)).toMatchObject({ work_item: "#200", linked: false, problem: expect.stringMatching(/HTTP 500/) });
  });

  it.each([
    ["unknown fields", (b: string) => b.replace('"v": 1', '"v": 1,\n  "note": "x"')],
    ["no block", (b: string) => b.split("\n")[0]!],
    ["a bad id", (b: string) => b.replace('"#113"', '"#0113"')],
  ])("a link with %s is a problem", async (_, change) => {
    const g = github({ comments: [{ body: change(renderLinkComment(link())) }] });
    expect((await prWorkItem(200, g.deps)).problem).toBeDefined();
  });

  it("round-trips", () => expect(parseLinkComment(renderLinkComment(link()))).toEqual(link()));
});

describe("closingRefs reads what GitHub would close in this repo", () => {
  it.each<[string | null, number[]]>([
    ["Closes #20 and refs #3", [20]],
    ["fixes #7, RESOLVED: #8", [7, 8]],
    ["closes Example-Org/example-app#9", [9]],
    ["Fixes https://github.com/example-org/example-app/issues/10", [10]],
    ["closes other-org/other#11 fixes https://github.com/other-org/other/issues/12", []],
    ["<!-- Closes #13 -->", []],
    ["Related to #20, discloses #21", []],
    [null, []],
  ])("%j", (body, refs) => expect(closingRefs(body, REPO)).toEqual(refs));
});

describe("githubIssueReader", () => {
  it("tells issues from PRs, and fails on HTTP errors", async () => {
    const reply = (v: unknown, status = 200) => (() => Promise.resolve(new Response(JSON.stringify(v), { status }))) as unknown as typeof globalThis.fetch;
    const read = (f: typeof globalThis.fetch) => githubIssueReader({ owner: "o", repo: "r", token: "t", fetch: f })(5);
    expect(await read(reply({ state: "open", body: "b", pull_request: {} }))).toEqual({ isPullRequest: true, open: true, body: "b" });
    expect(await read(reply({ state: "closed", body: null }))).toEqual({ isPullRequest: false, open: false, body: "" });
    await expect(read(reply({}, 403))).rejects.toThrow(/HTTP 403/);
  });
});
