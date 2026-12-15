// Usage records on the work item's issue (#132, ADR 0015). All data is synthetic.
import { describe, expect, it } from "vitest";
import type { UsageEntry } from "../src/contracts.js";
import type { IssueComment, IssueCommentApi } from "../src/issue-state.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseCheckArgs, parseRecordReplyArgs } from "../src/usage-args.js";
import { issueCommentUsageStore, renderUsageComment, replyUsage } from "../src/usage-store.js";
import { checkSpend } from "../src/usage.js";

const entry = (input = 100, work_item: UsageEntry["work_item"] = "#132"): UsageEntry => ({
  timestamp: "2026-12-15T09:00:00.000Z", work_item, stage: "review", task: "review", model: "sonnet",
  tokens: { input, output: 0 }, outcome: "ok",
});

function issue(seed: { body: string; login: string; editors?: string[] }[] = []) {
  const all: IssueComment[] = seed.map((c, i) => ({ id: i + 1, body: c.body, user: { login: c.login }, editors: c.editors ?? [] }));
  const api: IssueCommentApi = {
    list: () => Promise.resolve(all),
    create: (_, body) => {
      const c = { id: all.length + 1, body, user: { login: "github-actions[bot]" }, editors: [] };
      all.push(c);
      return Promise.resolve(c);
    },
    update: () => Promise.reject(new Error("usage records are never edited")),
  };
  return { all, api };
}
const BOT = "github-actions[bot]";

describe("issueCommentUsageStore", () => {
  it("adds one comment per run and reads them all back", async () => {
    const { all, api } = issue();
    const store = issueCommentUsageStore({ api });
    await store.append(entry(1));
    await store.append(entry(2));
    expect(all).toHaveLength(2);
    expect((await store.list("#132")).map((e) => e.tokens.input)).toEqual([1, 2]);
  });

  it("ignores look-alikes by anyone else, and other factory comments", async () => {
    const { api } = issue([
      { body: renderUsageComment(entry(999)), login: "synthetic-user" },
      { body: `Quoting:\n${renderUsageComment(entry(999))}`, login: BOT },
      { body: renderUsageComment(entry(5)), login: BOT },
      { body: renderUsageComment(entry(7)), login: "Synthetic-Factory" },
    ]);
    const store = issueCommentUsageStore({ api, trustedAuthors: [BOT, "synthetic-factory"] });
    expect((await store.list("#132")).map((e) => e.tokens.input)).toEqual([5, 7]);
  });

  it.each([
    ["broken JSON", renderUsageComment(entry()).replace('"tokens"', "tokens")],
    ["no block", "<!-- factory-usage v1 -->\nedited away"],
    ["negative tokens", renderUsageComment(entry()).replace('"input": 100', '"input": -100')],
    ["another item's record", renderUsageComment(entry(1, "#1"))],
  ])("a factory record with %s refuses the call rather than being skipped", async (_, body) => {
    const { api } = issue([{ body, login: BOT }]);
    const store = issueCommentUsageStore({ api });
    const r = await checkSpend(() => store.list("#132"), "the usage records", "#132", DEFAULT_CONFIG);
    expect(r).toMatchObject({ ok: false, event: { guard: "cost-cap", detail: expect.stringMatching(/could not read/) } });
  });
});

describe("#157: an edited usage record is refused, not counted or skipped", () => {
  const refused = async (c: { body: string; login: string; editors: string[] }, trustedAuthors = [BOT]) => {
    const store = issueCommentUsageStore({ api: issue([c]).api, trustedAuthors });
    const r = await checkSpend(() => store.list("#132"), "the usage records", "#132", DEFAULT_CONFIG);
    expect(r).toMatchObject({ ok: false, event: { guard: "cost-cap", detail: expect.stringMatching(/edited/) } });
  };
  it("by someone else", () => refused({ body: renderUsageComment(entry(1)), login: BOT, editors: ["synthetic-maintainer"] }));
  it("variant: with the marker taken out", () => refused({ body: "", login: BOT, editors: ["synthetic-maintainer"] }));
  it("variant: by a factory account, because the factory never edits one", () =>
    refused({ body: renderUsageComment(entry(1)), login: BOT, editors: ["synthetic-factory"] }, [BOT, "synthetic-factory"]));
});

describe("replyUsage", () => {
  it("reads the tokens of a Claude Code JSON reply, cache included", () => {
    const usage = { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 };
    expect(replyUsage(JSON.stringify({ usage }))).toEqual({ tokens: { input: 1, output: 2, cache_write: 3, cache_read: 4 }, outcome: "ok" });
    expect(replyUsage(JSON.stringify({ usage, is_error: true })).outcome).toBe("failed");
  });

  it.each([undefined, "", "null", "{", "{}", '{"usage":null}', '{"usage":{"input_tokens":-1,"output_tokens":1}}'])(
    "%j is usage_unknown, not dropped",
    (raw) => expect(replyUsage(raw)).toEqual({ tokens: { input: 0, output: 0 }, outcome: "usage_unknown" }),
  );
});

describe("arguments", () => {
  it("check takes the issue store; an unknown store is an error", () => {
    expect(parseCheckArgs(["--task", "#1", "--store", "issue", "--repo", "o/r", "--factory-logins", "a, b"])).toMatchObject({
      ok: true, store: "issue", repo: "o/r", factoryLogins: ["a", "b"],
    });
    expect(parseCheckArgs(["--task", "#1", "--store", "cloud"]).ok).toBe(false);
  });

  it("record-reply only writes to the issue store", () => {
    const args = ["--task", "#1", "--stage", "review", "--model", "sonnet", "--reply", "r.json"];
    expect(parseRecordReplyArgs([...args, "--store", "issue"]).ok).toBe(true);
    expect(parseRecordReplyArgs(args).ok).toBe(false);
    expect(parseRecordReplyArgs([...args, "--store", "file"]).ok).toBe(false);
  });
});
