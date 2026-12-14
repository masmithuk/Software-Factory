// Work-item state on the work item's own issue (#98, ADR 0013). All data is synthetic. No live data.
import { describe, expect, it, vi } from "vitest";
import { recordCiReview } from "../src/ci-review.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { Finding } from "../src/contracts.js";
import { escalate, escalationMarker, type IssueTracker } from "../src/escalation.js";
import { applyIssueEvent, type IssuesEvent } from "../src/issue-resolution.js";
import {
  STATE_COMMENT_MARKER,
  WITHHELD,
  fromPublicState,
  githubIssueCommentApi,
  issueCommentStateStore,
  parseStateComment,
  publicStateErrors,
  renderStateComment,
  toPublicState,
  type IssueComment,
  type IssueCommentApi,
} from "../src/issue-state.js";
import { fingerprintKey, newWorkItem, transition, type WorkItem } from "../src/state.js";
import { changeRisk, REV } from "./gate-helpers.js";

const NOW = new Date("2026-12-14T12:00:00Z");
const ID = "#958" as const;
const BOT = { login: "github-actions[bot]", type: "Bot" };
/** Stands in for a data value a guard matched or a reviewer quoted. Must never reach the issue. */
const SECRET_TEXT = "synthetic-sensitive-text-do-not-publish";

/** In-memory GitHub issue comments. */
function fakeIssue(initial: IssueComment[] = []) {
  const comments = [...initial];
  let next = 1000;
  const api: IssueCommentApi = {
    list: vi.fn((issue: number) => {
      expect(issue).toBe(958);
      return Promise.resolve(comments.map((c) => ({ ...c })));
    }),
    create: vi.fn((_issue: number, body: string) => {
      const c = { id: next++, body, user: BOT };
      comments.push(c);
      return Promise.resolve(c);
    }),
    update: vi.fn((id: number, body: string) => {
      const c = comments.find((x) => x.id === id);
      if (!c) throw new Error("no such comment");
      c.body = body;
      return Promise.resolve(c);
    }),
  };
  return { api, comments };
}

function finding(extra: Partial<Finding> = {}): Finding {
  return {
    id: "R1",
    severity: "blocking",
    file: "demo-app/src/form.ts",
    line: 12,
    category: "null-handling",
    message: `reviewer text quoting ${SECRET_TEXT}`,
    suggestion: `code using ${SECRET_TEXT}`,
    fingerprint_candidate: { category: "null-handling", area: "demo-app", detail: "unchecked optional field", paths: ["demo-app/src/form.ts"], source: "review", date: "2026-12-13" },
    ...extra,
  };
}

/** An item carrying every field, with free text in all the places it can hide. */
function richItem(): WorkItem {
  const base: WorkItem = {
    ...newWorkItem(ID),
    state: "fixing",
    risk_tier: "medium",
    fix_rounds: 2,
    seen_fingerprints: [fingerprintKey(finding())],
    rereview_files: ["demo-app/src/form.ts"],
    revision: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0",
    open_findings: [finding()],
    fixed_findings: [],
    history: [{ at: "2026-12-13T10:00:00.000Z", event: "review_done", from: "review", to: "fixing", note: `blocking: ${SECRET_TEXT}` }],
  };
  const r = transition(base, { type: "guard_tripped", guard: "data-guard", detail: `matched ${SECRET_TEXT}` }, DEFAULT_CONFIG, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

describe("public state projection", () => {
  it("keeps ids, states, counters, fingerprint keys, paths, logins and reasons, and drops all free text", () => {
    const item = richItem();
    const p = toPublicState(item);
    expect(publicStateErrors(p)).toEqual([]);
    expect(JSON.stringify(p)).not.toContain(SECRET_TEXT);
    expect(p).toMatchObject({
      id: ID,
      state: "blocked",
      fix_rounds: 2,
      seen_fingerprints: ["null-handling|demo-app|unchecked optional field"],
      blocked: { reason: "data-guard", from: "fixing", notify: true },
      open_findings: [{ id: "R1", file: "demo-app/src/form.ts", fingerprint: "null-handling|demo-app|unchecked optional field" }],
    });
    expect(p.history.every((h) => !("note" in h))).toBe(true);
  });

  it("rebuilds an item the state machine can run with; text it never kept reads as withheld", () => {
    const item = richItem();
    const back = fromPublicState(toPublicState(item));
    expect(back).toMatchObject({ id: ID, state: "blocked", fix_rounds: 2, seen_fingerprints: item.seen_fingerprints, revision: item.revision });
    expect(back.blocked?.detail).toBe(WITHHELD);
    expect(back.open_findings?.[0]?.message).toBe(WITHHELD);
    expect(fingerprintKey(back.open_findings![0]!)).toBe(fingerprintKey(finding()));
    // A second trip changes nothing.
    expect(toPublicState(back)).toEqual(toPublicState(item));
  });

  it("keeps orchestrator-written resolution reasons and withholds any other text", () => {
    const res = { action: "resume" as const, at: NOW.toISOString(), by: "synthetic-maintainer", via: "label" as const, blocked_reason: "manual" as const, to: "checks" as const, fix_rounds: "keep" as const };
    const item: WorkItem = {
      ...newWorkItem(ID),
      resolutions: [
        { ...res, reason: "label factory:resume-checks on issue #4001" },
        { ...res, reason: `free text: ${SECRET_TEXT}` },
      ],
    };
    expect(toPublicState(item).resolutions?.map((r) => r.reason)).toEqual(["label factory:resume-checks on issue #4001", WITHHELD]);
  });
});

describe("public state allow-list", () => {
  const valid = () => toPublicState(richItem()) as unknown as Record<string, unknown>;

  it.each([
    ["a top-level free-text field", (p: Record<string, unknown>) => ({ ...p, notes: "anything" })],
    ["a history note", (p: Record<string, unknown>) => ({ ...p, history: [{ ...(p.history as object[])[0], note: SECRET_TEXT }] })],
    ["a block detail", (p: Record<string, unknown>) => ({ ...p, blocked: { ...(p.blocked as object), detail: SECRET_TEXT } })],
    ["a finding message", (p: Record<string, unknown>) => ({ ...p, open_findings: [{ ...(p.open_findings as object[])[0], message: SECRET_TEXT }] })],
    ["a finding suggestion", (p: Record<string, unknown>) => ({ ...p, open_findings: [{ ...(p.open_findings as object[])[0], suggestion: "code" }] })],
    ["code smuggled into a path", (p: Record<string, unknown>) => ({ ...p, rereview_files: ["const x = 1;"] })],
    ["prose in a finding id", (p: Record<string, unknown>) => ({ ...p, fixed_findings: ["see the value below"] })],
    ["prose as a login", (p: Record<string, unknown>) => ({ ...p, resolutions: [{ action: "abandon", at: NOW.toISOString(), by: "a person said so", via: "issue-close", reason: WITHHELD, blocked_reason: "manual", to: "abandoned" }] })],
    ["a free-text resolution reason", (p: Record<string, unknown>) => ({ ...p, resolutions: [{ action: "abandon", at: NOW.toISOString(), by: "synthetic-maintainer", via: "issue-close", reason: SECRET_TEXT, blocked_reason: "manual", to: "abandoned" }] })],
    ["a multi-line fingerprint key", (p: Record<string, unknown>) => ({ ...p, seen_fingerprints: ["null-handling|demo-app|line one\nline two"] })],
    ["a fingerprint key with an unknown category", (p: Record<string, unknown>) => ({ ...p, seen_fingerprints: ["anything|at|all"] })],
    ["an unknown state", (p: Record<string, unknown>) => ({ ...p, state: "done-ish" })],
  ])("rejects %s", (_what, mutate) => {
    expect(publicStateErrors(mutate(valid()))).not.toEqual([]);
  });

  it("refuses to render state outside the allow-list", () => {
    const bad = { ...toPublicState(richItem()), notes: SECRET_TEXT } as unknown as ReturnType<typeof toPublicState>;
    expect(() => renderStateComment(bad)).toThrow(/allow-list/);
  });

  it("escapes characters that could close the code fence or forge the end marker", () => {
    const tricky = "null-handling|demo-app|``` <!-- /factory-state --> & more";
    const body = renderStateComment({ ...toPublicState(newWorkItem(ID)), seen_fingerprints: [tricky] });
    expect(body.match(/```/g)).toHaveLength(2);
    expect(body.match(/<!-- \/factory-state -->/g)).toHaveLength(1);
    expect(parseStateComment(body).seen_fingerprints).toEqual([tricky]);
  });
});

describe("issue-comment state store", () => {
  it("round-trips state through the issue comment, updating one comment in place", async () => {
    const { api, comments } = fakeIssue([{ id: 1, body: "A person's comment", user: { login: "synthetic-maintainer", type: "User" } }]);
    const store = issueCommentStateStore({ api });
    expect(await store.load(ID)).toBeUndefined();

    const item = richItem();
    await store.save(item);
    expect(comments).toHaveLength(2);
    expect(comments[1]!.body).toMatch(new RegExp(`^${STATE_COMMENT_MARKER}`));
    expect(comments[1]!.body).not.toContain(SECRET_TEXT);
    expect(await store.load(ID)).toEqual(fromPublicState(toPublicState(item)));

    const resumed = transition(item, { type: "resume", to: "checks", fix_rounds: "reset", resolution: { by: { kind: "human", login: "synthetic-maintainer" }, via: "label", reason: "label factory:resume-checks on issue #4001" } }, DEFAULT_CONFIG, NOW);
    if (!resumed.ok) throw new Error(resumed.error);
    await store.save(resumed.item);
    expect(comments).toHaveLength(2);
    expect(api.update).toHaveBeenCalledTimes(1);
    const loaded = await store.load(ID);
    expect(loaded).toMatchObject({ state: "checks", fix_rounds: 0, resolutions: [{ by: "synthetic-maintainer", to: "checks" }] });
    expect(loaded?.history).toHaveLength(resumed.item.history.length);
  });

  it("ignores a look-alike state comment from anyone else", async () => {
    const forged = renderStateComment({ ...toPublicState(newWorkItem(ID)), state: "ready" });
    const { api, comments } = fakeIssue([
      { id: 1, body: forged, user: { login: "synthetic-outsider", type: "User" } },
      { id: 2, body: forged, user: { login: "github-actions", type: "User" } },
    ]);
    const store = issueCommentStateStore({ api });
    expect(await store.load(ID)).toBeUndefined();
    // Saving writes the factory's own comment and leaves the look-alikes alone.
    await store.save({ ...newWorkItem(ID), state: "planned" });
    expect(comments.map((c) => c.id)).toEqual([1, 2, 1000]);
    expect(comments[0]!.body).toBe(forged);
    expect((await store.load(ID))?.state).toBe("planned");
  });

  it("trusts the factory's configured accounts, case-insensitively", async () => {
    const body = renderStateComment(toPublicState({ ...newWorkItem(ID), state: "planned" }));
    const { api } = fakeIssue([{ id: 1, body, user: { login: "Synthetic-Factory", type: "User" } }]);
    expect(await issueCommentStateStore({ api }).load(ID)).toBeUndefined();
    expect((await issueCommentStateStore({ api, trustedAuthors: ["github-actions[bot]", "synthetic-factory"] }).load(ID))?.state).toBe("planned");
    expect(() => issueCommentStateStore({ api, trustedAuthors: [" "] })).toThrow(/trusted author/);
  });

  it("throws on invalid, misplaced or duplicated factory state instead of guessing", async () => {
    const good = renderStateComment(toPublicState(newWorkItem(ID)));
    const cases: IssueComment[][] = [
      [{ id: 1, body: `${STATE_COMMENT_MARKER}\nnot json`, user: BOT }],
      [{ id: 1, body: good.replace('"fix_rounds": 0', '"fix_rounds": 0,\n  "notes": "x"'), user: BOT }],
      [{ id: 1, body: renderStateComment(toPublicState(newWorkItem("#959"))), user: BOT }],
      [{ id: 1, body: good, user: BOT }, { id: 2, body: good, user: BOT }],
    ];
    for (const comments of cases) {
      await expect(issueCommentStateStore({ api: fakeIssue(comments).api }).load(ID)).rejects.toThrow();
    }
  });

  it("refuses a save that would rewrite history (append-only)", async () => {
    const { api } = fakeIssue();
    const store = issueCommentStateStore({ api });
    const item = richItem();
    await store.save(item);
    await expect(store.save({ ...item, history: item.history.slice(1) })).rejects.toThrow(/append-only/);
    await expect(store.save({ ...item, history: [{ ...item.history[0]!, to: "ready" }, ...item.history.slice(1)] })).rejects.toThrow(/append-only/);
    expect(api.update).not.toHaveBeenCalled();
  });

  it("refuses to save an item whose state can't be made public", async () => {
    const { api } = fakeIssue();
    await expect(issueCommentStateStore({ api }).save({ ...newWorkItem(ID), rereview_files: ["path with spaces.ts"] })).rejects.toThrow(/allow-list/);
    expect(api.create).not.toHaveBeenCalled();
  });
});

describe("resume in the #58 workflow with state on the issue", () => {
  function blockedItem(): WorkItem {
    const r = transition({ ...newWorkItem(ID), state: "checks", fix_rounds: 3 }, { type: "escalate", detail: "synthetic" }, DEFAULT_CONFIG, NOW);
    if (!r.ok) throw new Error(r.error);
    return r.item;
  }
  const event: IssuesEvent = {
    action: "labeled",
    label: { name: "factory:resume-checks" },
    sender: { login: "synthetic-maintainer", type: "User" },
    issue: { number: 4001, body: `${escalationMarker(blockedItem())}\nblocked`, state_reason: null, labels: [{ name: "factory:blocked" }, { name: "factory:resume-checks" }] },
  };
  const deps = (api: IssueCommentApi) => ({ lookup: () => Promise.resolve("write"), store: issueCommentStateStore({ api }), config: DEFAULT_CONFIG, now: NOW });

  it("succeeds with stored state and saves the resumed item back to the issue", async () => {
    const { api } = fakeIssue([{ id: 7, body: renderStateComment(toPublicState(blockedItem())), user: BOT }]);
    const r = await applyIssueEvent(event, deps(api));
    expect(r).toMatchObject({ outcome: "applied", work_item: ID, state: "checks" });
    expect(api.update).toHaveBeenCalledWith(7, expect.stringContaining('"state": "checks"'));
  });

  it("rejects safely, with a comment, when there is no stored state or only a look-alike", async () => {
    const lookAlike = renderStateComment(toPublicState(blockedItem()));
    const r = await applyIssueEvent(event, deps(fakeIssue([{ id: 7, body: lookAlike, user: { login: "synthetic-outsider", type: "User" } }]).api));
    expect(r).toMatchObject({ outcome: "rejected", why: expect.stringMatching(/no stored state/), comment: expect.stringMatching(/action not applied/) });
  });

  it("rejects safely when the factory's comment is not valid state", async () => {
    const { api } = fakeIssue([{ id: 7, body: `${STATE_COMMENT_MARKER}\n\`\`\`json\n{}\n\`\`\`\n<!-- /factory-state -->`, user: BOT }]);
    const r = await applyIssueEvent(event, deps(api));
    expect(r).toMatchObject({ outcome: "rejected", why: expect.stringMatching(/can't be used/) });
    expect(api.update).not.toHaveBeenCalled();
  });
});

describe("local escalation pushes state to the issue", () => {
  const tracker: IssueTracker = { createIssue: () => Promise.resolve({ number: 99, url: "https://github.test/i/99" }) };
  const blocked = () => {
    const r = transition({ ...newWorkItem(ID), state: "checks" }, { type: "escalate", detail: "synthetic" }, DEFAULT_CONFIG, NOW);
    if (!r.ok) throw new Error(r.error);
    return r.item;
  };

  it("saves the blocked item before raising the issue", async () => {
    const { api } = fakeIssue();
    const store = issueCommentStateStore({ api });
    expect(await escalate(blocked(), tracker, { pushState: store })).toEqual({
      status: "created", number: 99, url: "https://github.test/i/99", state: { status: "saved", store: "issue-comment" },
    });
    expect((await store.load(ID))?.state).toBe("blocked");
  });

  it("a failed push is reported but never stops the escalation", async () => {
    const store = { kind: "issue-comment", load: () => Promise.resolve(undefined), save: () => Promise.reject(new Error("HTTP 403")) };
    expect(await escalate(blocked(), tracker, { pushState: store })).toMatchObject({ status: "created", state: { status: "failed", error: "HTTP 403" } });
  });

  it("doesn't push an item that isn't blocked", async () => {
    const { api } = fakeIssue();
    const r = await escalate(newWorkItem(ID), tracker, { pushState: issueCommentStateStore({ api }) });
    expect(r).toEqual({ status: "skipped", reason: "item not blocked" });
    expect(api.create).not.toHaveBeenCalled();
  });
});

describe("GitHub comment API", () => {
  const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));

  it("pages through comments with the token", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i, body: "x", user: BOT }));
    const fetch = vi.fn((url: string) => ok(url.endsWith("&page=1") ? page1 : [{ id: 100, body: "y", user: BOT }]));
    const api = githubIssueCommentApi({ owner: "synthetic-org", repo: "synthetic-repo", token: "t0k", fetch: fetch as typeof globalThis.fetch });
    expect(await api.list(958)).toHaveLength(101);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![0]).toBe("https://api.github.com/repos/synthetic-org/synthetic-repo/issues/958/comments?per_page=100&page=1");
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: "Bearer t0k" });
  });

  it("creates on the issue and updates by comment id; HTTP errors throw", async () => {
    const fetch = vi.fn((...args: [string, RequestInit?]) => (args.length ? ok({ id: 5, body: "b", user: BOT }) : ok({})));
    const api = githubIssueCommentApi({ owner: "o", repo: "r", token: "t", apiUrl: "https://ghe.test/api/v3/", fetch: fetch as typeof globalThis.fetch });
    await api.create(958, "b");
    await api.update(5, "c");
    expect(fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ["https://ghe.test/api/v3/repos/o/r/issues/958/comments", "POST"],
      ["https://ghe.test/api/v3/repos/o/r/issues/comments/5", "PATCH"],
    ]);
    const failing = githubIssueCommentApi({ owner: "o", repo: "r", token: "t", fetch: (() => Promise.resolve(new Response("", { status: 403 }))) as typeof globalThis.fetch });
    await expect(failing.list(958)).rejects.toThrow(/HTTP 403/);
  });
});

describe("the #20 review workflow records the review on the issue", () => {
  const FILE = "demo-app/src/form.ts";
  const findings = (list: Finding[]) => ({ work_item: ID, reviewer: "reviewer", model: "sonnet", risk_tier: "low", files_reviewed: [FILE], findings: list });
  const inReview = (): WorkItem => ({ ...newWorkItem(ID), state: "review", revision: REV });
  const stored = (item: WorkItem) => fakeIssue([{ id: 7, body: renderStateComment(toPublicState(item)), user: BOT }]);

  it("applies review_done through the gate and saves it, without the finding text", async () => {
    const { api, comments } = stored(inReview());
    const store = issueCommentStateStore({ api });
    const r = await recordCiReview({ store, risk: changeRisk(ID, [FILE]), findings: findings([finding({ file: FILE })]), config: DEFAULT_CONFIG, now: NOW });
    expect(r).toEqual({ outcome: "recorded", work_item: ID, state: "fixing" });
    expect(comments[0]!.body).not.toContain(SECRET_TEXT);
    expect(await store.load(ID)).toMatchObject({ state: "fixing", fix_rounds: 1, open_findings: [{ id: "R1", message: WITHHELD }] });
  });

  it("a clean review moves the item to ready", async () => {
    const { api } = stored(inReview());
    const r = await recordCiReview({ store: issueCommentStateStore({ api }), risk: changeRisk(ID, [FILE]), findings: findings([]), config: DEFAULT_CONFIG, now: NOW });
    expect(r).toMatchObject({ outcome: "recorded", state: "ready" });
  });

  it("skips a PR with no stored work item, or one not waiting for review", async () => {
    const none = await recordCiReview({ store: issueCommentStateStore({ api: fakeIssue().api }), risk: changeRisk(ID, [FILE]), findings: findings([]), config: DEFAULT_CONFIG });
    expect(none).toMatchObject({ outcome: "skipped", why: expect.stringMatching(/no stored state/) });
    const { api } = stored({ ...newWorkItem(ID), state: "building" });
    const wrong = await recordCiReview({ store: issueCommentStateStore({ api }), risk: changeRisk(ID, [FILE]), findings: findings([]), config: DEFAULT_CONFIG });
    expect(wrong).toMatchObject({ outcome: "skipped", why: expect.stringMatching(/in building, not review/) });
    expect(api.update).not.toHaveBeenCalled();
  });
});
