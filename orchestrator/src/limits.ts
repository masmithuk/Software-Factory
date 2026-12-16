// Recognising "out of tokens" in an agent run, and bounded retries (#138, design §11).
// A run that stopped on a limit is not a failed run: the item pauses and carries on later.
//
// What a reply says is untrusted: a PR can talk the model into writing "weekly limit reached". So the text is
// only read when the run itself reports an error (`is_error` in Claude Code's JSON reply), or left no JSON
// reply at all and exited non-zero. Nothing from the text is kept: only a cause and a time come out.
import type { FailureReason } from "./contracts.js";
import type { PauseCause } from "./state.js";
import { replyUsage } from "./usage-store.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** One finished run of an agent command. */
export interface AgentRun {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LimitHit {
  /** Never `budget`: that one is the factory's own, checked before a call (budget.ts). */
  cause: Exclude<PauseCause, "budget">;
  /** When to carry on. None for `credit`: only a person can fix that. */
  resume_at?: string;
  /** The provider gave no usable time, so `resume_at` is our guess. */
  estimated?: true;
}

/** A subscription window is five hours; a limit can't last longer than a month. */
const USAGE_WINDOW = 5 * HOUR;
const LONGEST_LIMIT = 31 * DAY;
const RATE_LIMIT_WAIT = HOUR;

const CREDIT = /credit balance is too low|billing_error|usage credits ran out|\bspend limit\b|\b(?:shared|group's) budget\b/i;
const USAGE = /\b(?:usage|session|weekly|5-hour|opus|sonnet|haiku|fable) limit\b|\busage limit reached\b/i;
const RATE = /rate_limit_error|overloaded|temporarily limiting requests|API Error:\s*(?:repeated\s+|request rejected\s*\(?)?(?:429|529)\b/i;
const BILLING_STATUS = /API Error:\s*402\b/i;

/** The run's own error text and HTTP status, or undefined if it didn't report an error. */
function errorOf(run: AgentRun): { text: string; status?: number } | undefined {
  let reply: { is_error?: unknown; result?: unknown; errors?: unknown; api_error_status?: unknown } | null | undefined;
  try {
    reply = JSON.parse(run.stdout) as typeof reply;
  } catch {
    return run.code === 0 ? undefined : { text: `${run.stdout}\n${run.stderr}` };
  }
  if (typeof reply !== "object" || reply === null || reply.is_error !== true) return undefined;
  const parts = [reply.result, ...(Array.isArray(reply.errors) ? (reply.errors as unknown[]) : [])];
  return {
    text: parts.filter((p): p is string => typeof p === "string").join("\n"),
    ...(typeof reply.api_error_status === "number" ? { status: reply.api_error_status } : {}),
  };
}

/** Why the run stopped, if it was a limit. Undefined: it worked, or it failed for another reason. */
export function classifyLimit(run: AgentRun, now: Date = new Date()): LimitHit | undefined {
  const err = errorOf(run);
  if (!err) return undefined;
  const { text, status } = err;

  const reset = parseResetTime(text, now);
  const wait = reset ? reset.getTime() - now.getTime() : 0;
  const usable = wait > 0 && wait <= LONGEST_LIMIT ? reset : undefined;

  // A spend limit that resets by itself is a window to wait out; one that doesn't needs a person.
  if (status === 402 || CREDIT.test(text) || BILLING_STATUS.test(text)) {
    return usable ? { cause: "usage-limit", resume_at: usable.toISOString() } : { cause: "credit" };
  }
  if (USAGE.test(text)) {
    return usable
      ? { cause: "usage-limit", resume_at: usable.toISOString() }
      : { cause: "usage-limit", resume_at: new Date(now.getTime() + USAGE_WINDOW).toISOString(), estimated: true };
  }
  if (status === 429 || status === 529 || RATE.test(text)) {
    return { cause: "rate-limit", resume_at: new Date(now.getTime() + RATE_LIMIT_WAIT).toISOString(), estimated: true };
  }
  return undefined;
}

// ---- other failures (#164) ----

export interface Failure {
  reason: FailureReason;
  http_status?: number;
}

const TOKEN = /authentication_error|invalid api key|please run \/login|oauth token (?:has )?(?:expired|been revoked)/i;
const LIMIT_REASON: Readonly<Record<LimitHit["cause"], FailureReason>> = { "rate-limit": "api-busy", "usage-limit": "usage-limit", credit: "credit" };

const httpStatus = (v: unknown): number | undefined => (Number.isInteger(v) && (v as number) >= 100 && (v as number) <= 599 ? (v as number) : undefined);

/**
 * Why a run failed, as one of a fixed list. Undefined if it reported no error: whether its reply is any good is the
 * parser's business. As for limits, nothing of the error's text is kept, only a reason and a status code.
 */
export function classifyFailure(run: AgentRun, now: Date = new Date()): Failure | undefined {
  const err = errorOf(run);
  if (!err) return run.code === 0 ? undefined : { reason: "unknown" };
  const status = httpStatus(err.status) ?? httpStatus(Number(/API Error:\s*(\d{3})\b/i.exec(err.text)?.[1]));
  const limit = classifyLimit(run, now);
  const reason: FailureReason = limit ? LIMIT_REASON[limit.cause]
    : status === 401 || status === 403 || (status === undefined && TOKEN.test(err.text)) ? "token-rejected"
    : status === 408 || status === 504 ? "timed-out"
    : "unknown";
  return { reason, ...(status === undefined ? {} : { http_status: status }) };
}

// ---- reset times ----

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESET = new RegExp(
  String.raw`\bresets?\s+(?:at\s+)?(?:(${WEEKDAYS.join("|")})[a-z]*,?\s+|(${MONTHS.join("|")})[a-z]*\s+(\d{1,2}),?\s+)?` +
    String.raw`(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?!\d)(?:\s*\(([A-Za-z_+\-/0-9]{1,40})\))?`,
  "i",
);

/** How far `zone` is ahead of UTC at `at`. Throws on an unknown zone. */
function zoneOffset(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(at / 1000) * 1000;
}

/** The instant a wall-clock time (given as if it were UTC) happens in `zone`. */
function fromWall(wall: number, zone: string): number {
  const guess = wall - zoneOffset(wall, zone);
  return wall - zoneOffset(guess, zone);
}

/**
 * The reset time in a limit message: "resets 3:45pm", "resets Mon 12:00am", "resets Dec 18, 3pm (Europe/London)",
 * or the older "limit reached|<epoch seconds>". A time with no zone is UTC, as CI runners are.
 * Undefined if there is none we can read for certain.
 */
export function parseResetTime(text: string, now: Date): Date | undefined {
  const epoch = /limit reached\|(\d{10})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const m = RESET.exec(text);
  if (!m) return undefined;
  const [, weekday, month, dayText, hourText, minuteText, half, zone = "UTC"] = m;
  if (!half && minuteText === undefined) return undefined; // a bare number isn't a time
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return undefined;
  if (half) hour = (hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0);

  try {
    const today = new Date(now.getTime() + zoneOffset(now.getTime(), zone)); // wall clock in the zone
    const year = today.getUTCFullYear();
    const at = (y: number, mo: number, d: number) => fromWall(Date.UTC(y, mo, d, hour, minute), zone);
    if (month) {
      const mo = MONTHS.indexOf(month.toLowerCase());
      const t = at(year, mo, Number(dayText));
      // A date well in the past is next year's (a limit seen in December that resets in January).
      return new Date(t < now.getTime() - 180 * DAY ? at(year + 1, mo, Number(dayText)) : t);
    }
    const ahead = weekday ? (WEEKDAYS.indexOf(weekday.toLowerCase()) - today.getUTCDay() + 7) % 7 : 0;
    const day = today.getUTCDate() + ahead;
    const t = at(year, today.getUTCMonth(), day);
    return new Date(t > now.getTime() ? t : at(year, today.getUTCMonth(), day + (weekday ? 7 : 1)));
  } catch {
    return undefined; // unknown time zone
  }
}

// ---- retries ----

/** Attempts in total, not extra ones. `max_attempts` holds whatever the caller asks for. */
export const BACKOFF = { attempts: 3, max_attempts: 5, base_ms: 5_000, max_ms: 60_000 } as const;

/** Wait before retry number `retry` (from 0): doubles each time, capped, with up to half taken off at random. */
export function backoffDelay(retry: number, random: () => number = Math.random, baseMs: number = BACKOFF.base_ms): number {
  const full = Math.min(BACKOFF.max_ms, baseMs * 2 ** retry);
  return Math.round(full * (0.5 + random() / 2));
}

export interface BackoffOptions {
  attempts?: number;
  baseMs?: number;
  now?: () => Date;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface BackoffResult {
  /** Every attempt, oldest first: each one counts as usage. */
  runs: AgentRun[];
  /** The limit the last attempt stopped on. Undefined: it worked, or failed for another reason. */
  limit?: LimitHit;
}

/**
 * Run an agent, retrying only a transient limit (429, 529) that stopped it before it spent anything.
 * A run that had already spent tokens isn't repeated: it would pay for the same work again.
 */
export async function runWithBackoff(run: () => Promise<AgentRun>, o: BackoffOptions = {}): Promise<BackoffResult> {
  const attempts = Math.min(Math.max(1, o.attempts ?? BACKOFF.attempts), BACKOFF.max_attempts);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const runs: AgentRun[] = [];
  for (;;) {
    const r = await run();
    runs.push(r);
    const limit = classifyLimit(r, o.now?.() ?? new Date());
    if (!limit) return { runs };
    const t = replyUsage(r.stdout).tokens;
    const spent = t.input + t.output + (t.cache_write ?? 0) + (t.cache_read ?? 0) > 0;
    if (limit.cause !== "rate-limit" || spent || runs.length >= attempts) return { runs, limit };
    await sleep(backoffDelay(runs.length - 1, o.random, o.baseMs));
  }
}
