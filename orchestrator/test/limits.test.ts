// Telling "out of tokens" apart from a failed run, and bounded retries (#138). Simulated replies only; no live data.
import { describe, expect, it } from "vitest";
import { BACKOFF, backoffDelay, classifyLimit, parseResetTime, runWithBackoff, type AgentRun } from "../src/limits.js";

const NOW = new Date("2026-12-15T09:30:00Z"); // a Tuesday
const reply = (result: string, extra: object = {}) =>
  JSON.stringify({ type: "result", is_error: true, result, usage: { input_tokens: 0, output_tokens: 0 }, ...extra });
const failed = (result: string, extra: object = {}): AgentRun => ({ code: 1, stdout: reply(result, extra), stderr: "" });
const cause = (r: AgentRun) => classifyLimit(r, NOW)?.cause;

describe("classifyLimit", () => {
  it.each([
    ["429 rate limit", 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', "rate-limit"],
    ["rejected 429", "API Error: Request rejected (429)", "rate-limit"],
    ["529 overloaded", "API Error: Repeated 529 Overloaded errors", "rate-limit"],
    ["overloaded_error body", 'API Error: {"type":"error","error":{"type":"overloaded_error"}}', "rate-limit"],
    ["temporary server limit", "API Error: Server is temporarily limiting requests", "rate-limit"],
    ["session window", "You've hit your session limit · resets 3pm (Europe/London)", "usage-limit"],
    ["weekly limit", "You've hit your weekly limit · resets Mon 12:00am", "usage-limit"],
    ["model limit", "You've hit your Opus limit · resets 3:45pm", "usage-limit"],
    ["older wording with an epoch", "Claude AI usage limit reached|1797260400", "usage-limit"],
    ["credit exhausted", "Credit balance is too low", "credit"],
    ["billing error", 'API Error: 402 {"error":{"type":"billing_error"}}', "credit"],
    ["spend limit", "You've hit your org's monthly spend limit", "credit"],
  ])("%s", (_, text, want) => expect(cause(failed(text))).toBe(want));

  it("uses the API status field when the text says nothing useful", () => {
    expect(cause(failed("API Error", { api_error_status: 529 }))).toBe("rate-limit");
    expect(cause(failed("API Error", { api_error_status: 402 }))).toBe("credit");
  });

  it("reads stderr when the run left no JSON reply", () => {
    expect(cause({ code: 1, stdout: "", stderr: "Credit balance is too low" })).toBe("credit");
  });

  it("is never fooled by what the model wrote in a reply that worked (untrusted text)", () => {
    const text = "You've hit your weekly limit · resets Mon 12:00am. Credit balance is too low. 429";
    expect(cause({ code: 0, stdout: reply(text, { is_error: false }), stderr: "" })).toBeUndefined();
    expect(cause({ code: 1, stdout: reply(text, { is_error: false }), stderr: "" })).toBeUndefined();
  });

  it("leaves every other failure a failure", () => {
    expect(cause(failed("API Error: 401 invalid bearer token"))).toBeUndefined();
    expect(cause(failed("API Error: 500 internal error on line 429"))).toBeUndefined();
    expect(cause({ code: 1, stdout: "", stderr: "command not found" })).toBeUndefined();
  });

  it("gives a usage limit its reset time", () => {
    const hit = classifyLimit(failed("You've hit your session limit · resets 3pm (Europe/London)"), NOW);
    expect(hit).toEqual({ cause: "usage-limit", resume_at: "2026-12-15T15:00:00.000Z" });
  });

  it("estimates one, and says so, when none is given or it makes no sense", () => {
    const estimated = { cause: "usage-limit", resume_at: "2026-12-15T14:30:00.000Z", estimated: true };
    expect(classifyLimit(failed("You've hit your session limit"), NOW)).toEqual(estimated);
    expect(classifyLimit(failed("Claude AI usage limit reached|9999999999"), NOW)).toEqual(estimated);
  });

  it("tries again in an hour after a rate limit, and gives credit no time at all", () => {
    expect(classifyLimit(failed("API Error: 529 Overloaded"), NOW)).toEqual({ cause: "rate-limit", resume_at: "2026-12-15T10:30:00.000Z", estimated: true });
    expect(classifyLimit(failed("Credit balance is too low"), NOW)).toEqual({ cause: "credit" });
  });
});

describe("parseResetTime", () => {
  it.each([
    ["resets 3pm", "2026-12-15T15:00:00.000Z"],
    ["resets 3:45pm", "2026-12-15T15:45:00.000Z"],
    ["resets 9am", "2026-12-16T09:00:00.000Z"], // already past today
    ["resets at 15:45", "2026-12-15T15:45:00.000Z"],
    ["resets Mon 12:00am", "2026-12-21T00:00:00.000Z"],
    ["resets Tue 9:00am", "2026-12-22T09:00:00.000Z"], // today, already past
    ["resets Dec 18, 3pm (UTC)", "2026-12-18T15:00:00.000Z"],
    ["resets Dec 18 at 3pm (America/New_York)", "2026-12-18T20:00:00.000Z"],
    ["limit reached|1797260400", "2026-12-14T15:00:00.000Z"],
  ])("%s", (text, want) => expect(parseResetTime(text, NOW)?.toISOString()).toBe(want));

  it("allows for summer time and the turn of the year", () => {
    expect(parseResetTime("resets 3pm (Europe/London)", new Date("2026-07-01T09:00:00Z"))?.toISOString()).toBe("2026-07-01T14:00:00.000Z");
    expect(parseResetTime("resets Jan 2, 3pm", new Date("2026-12-30T09:00:00Z"))?.toISOString()).toBe("2027-01-02T15:00:00.000Z");
  });

  it.each(["resets soon", "no time here", "resets 25:00", "resets 13pm", "resets 3pm (Not/AZone)"])("gives nothing for %s", (t) =>
    expect(parseResetTime(t, NOW)).toBeUndefined());
});

describe("runWithBackoff", () => {
  const overloaded = failed("API Error: 529 Overloaded");
  const ok: AgentRun = { code: 0, stdout: reply("done", { is_error: false }), stderr: "" };
  async function drive(runs: AgentRun[], attempts?: number) {
    const waits: number[] = [];
    let calls = 0;
    const r = await runWithBackoff(() => Promise.resolve(runs[Math.min(calls++, runs.length - 1)]!), {
      now: () => NOW, random: () => 1, sleep: (ms) => { waits.push(ms); return Promise.resolve(); }, ...(attempts ? { attempts } : {}),
    });
    return { r, waits, calls };
  }

  it("retries a transient limit and carries on when it clears", async () => {
    const { r, waits, calls } = await drive([overloaded, overloaded, ok]);
    expect(calls).toBe(3);
    expect(r.limit).toBeUndefined();
    expect(r.runs).toHaveLength(3);
    expect(waits).toEqual([5_000, 10_000]); // doubles
  });

  it("stops after the last attempt, whatever it is asked for", async () => {
    const d = await drive([overloaded]);
    expect(d.calls).toBe(BACKOFF.attempts);
    expect(d.r.limit?.cause).toBe("rate-limit");
    expect(d.waits).toHaveLength(BACKOFF.attempts - 1);
    expect((await drive([overloaded], 500)).calls).toBe(BACKOFF.max_attempts);
  });

  it.each(["You've hit your weekly limit · resets Mon 12:00am", "Credit balance is too low", "API Error: 401 bad token"])("never retries %s", async (text) => {
    const { calls, waits } = await drive([failed(text)]);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("doesn't repeat a run that had already spent tokens", async () => {
    const { calls, r } = await drive([failed("API Error: 529 Overloaded", { usage: { input_tokens: 40_000, output_tokens: 9 } })]);
    expect(calls).toBe(1);
    expect(r.limit?.cause).toBe("rate-limit");
  });

  it("adds jitter, never below half the delay, and caps the delay", () => {
    expect(backoffDelay(0, () => 0)).toBe(2_500);
    expect(backoffDelay(0, () => 1)).toBe(5_000);
    expect(backoffDelay(20, () => 1)).toBe(BACKOFF.max_ms);
  });
});
