// Pausing a work item that ran out of tokens, telling people why, and carrying on (#138; design §4, §7, §11).
// State changes go through `transition`, and are saved before anything is said on GitHub: a label or comment
// that fails never loses the pause. Everything written here is built from causes, times, numbers and ids.
// Nothing here calls a model, or picks one: a limit is never a reason to use a more expensive model.
import { budgetPeriod, checkBudget, type BudgetCheck } from "./budget.js";
import type { FactoryConfig } from "./config.js";
import type { UsageEntry, WorkItemId } from "./contracts.js";
import { BLOCKED_LABEL } from "./escalation.js";
import type { IssuesApi } from "./github-issues.js";
import { refuseActor, type IssuesEvent, type PermissionLookup, type ResolveOptions } from "./issue-resolution.js";
import { trustedCommentFilter } from "./issue-state.js";
import { newWorkItem, transition, type PauseCause, type WorkEvent, type WorkItem, type WorkState } from "./state.js";
import type { StateStore } from "./store.js";
import { cappedTokens, workItemTokens } from "./usage.js";
import { repoUsage, type UsageStore } from "./usage-store.js";

export const PAUSED_LABEL = "factory:paused";
export const RESUME_LABEL = "factory:resume";
export const STATUS_LABEL = "factory:status";
/** Adding it to a PR asks for one agent review (factory.yml). */
const REVIEW_LABEL = "factory:review";
export const PAUSE_MARKER = "<!-- factory-pause v1 -->";
export const STATUS_MARKER = "<!-- factory-status v1 -->";
const REJECTED_MARKER = "<!-- factory:resume-rejected -->";

export interface PauseDeps {
  store: StateStore;
  usage: UsageStore;
  /** The factory's own accounts (ADR 0013). */
  trustedAuthors: readonly string[];
  github: IssuesApi;
  config: FactoryConfig;
  now: Date;
}

const num = (id: WorkItemId): number => Number(id.slice(1));
const idOf = (n: number): WorkItemId => `#${n}`;
const n = (x: number): string => Math.round(x).toLocaleString("en-GB");
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `Tue 15 Dec 2026, 15:00 (Europe/London)`. */
export function localTime(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(iso));
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? "";
  // ICU writes "Sept"; every other month has three letters.
  return `${p("weekday")} ${p("day")} ${p("month").slice(0, 3)} ${p("year")}, ${p("hour")}:${p("minute")} (${timeZone})`;
}

const CAUSES: Readonly<Record<PauseCause, { what: string; raise: string }>> = {
  "rate-limit": {
    what: "the API is busy (rate limited or overloaded), and still was after a few retries",
    raise: "Nothing to raise: this normally clears by itself.",
  },
  "usage-limit": {
    what: "the plan's usage limit",
    raise: "Upgrade the plan, or add extra usage, for the account whose token CI uses.",
  },
  budget: {
    what: "the factory's monthly budget (`budget.monthly_tokens`)",
    raise: "Raise `budget.monthly_tokens` in `.factory/config.yml`, in a reviewed PR. It carries on within an hour of the merge. A label can't raise it.",
  },
  credit: {
    what: "API credit or a spend limit has run out",
    raise: "Add credit or raise the spend limit, for the account whose token CI uses.",
  },
};

/** When a paused item carries on, in words. */
function when(p: { cause: PauseCause; resume_at?: string; estimated?: true }, timeZone: string): string {
  if (!p.resume_at) return "when a person resumes it";
  return `after ${localTime(p.resume_at, timeZone)}${p.estimated ? ", our estimate, as no reset time was given" : ""}`;
}

/** One plain line per paused item, e.g. for a session start. */
export function listPaused(items: readonly WorkItem[], timeZone: string): string[] {
  return items.flatMap((i) =>
    i.state === "paused" && i.paused ? [`${i.id} is paused at ${i.paused.from}: ${CAUSES[i.paused.cause].what}. Carries on ${when(i.paused, timeZone)}.`] : [],
  );
}

// ---- what people see ----

interface Estimate {
  /** Average tokens of this item's earlier runs at the same stage. */
  typical?: number;
  /** What is left of its per-task cap: it can't spend more. */
  most: number;
}

function estimate(entries: readonly UsageEntry[], id: WorkItemId, stage: UsageEntry["stage"], config: FactoryConfig): Estimate {
  const runs = entries.filter((e) => e.stage === stage && cappedTokens(e.tokens) > 0);
  const most = Math.max(0, config.caps.max_tokens_per_task - workItemTokens(entries, id));
  return runs.length ? { typical: Math.min(most, runs.reduce((s, e) => s + cappedTokens(e.tokens), 0) / runs.length), most } : { most };
}

function pausedComment(item: WorkItem, waiting: readonly number[], cost: Estimate | undefined, timeZone: string): string {
  const p = item.paused!;
  const c = CAUSES[p.cause];
  const finish = !cost
    ? "unknown: this item's usage could not be read"
    : `${cost.typical === undefined ? "" : `about ${n(cost.typical)} tokens for this step (the average so far), and `}at most ${n(cost.most)} before the per-task cap`;
  return [
    PAUSE_MARKER,
    `**Factory: ${item.id} is paused.** It hasn't failed, and finished steps are kept.`,
    "",
    `- **Why:** ${c.what}.`,
    `- **Stopped at:** \`${p.from}\`. It carries on from there.`,
    `- **Carries on:** ${when(p, timeZone)}.`,
    `- **Also waiting:** ${waiting.length ? waiting.map(idOf).join(", ") : "nothing else"}.`,
    `- **Cost to finish:** ${finish}.`,
    "",
    "**Your options**",
    "",
    p.resume_at
      ? "1. **Wait.** Do nothing. The factory checks every hour and carries on by itself."
      : "1. **Wait.** It stays paused until a person resumes it.",
    `2. **Raise the limit.** ${c.raise}${p.cause === "budget" ? "" : ` Then add the label \`${RESUME_LABEL}\` to this issue to carry on now (needs write access).`}`,
    "",
  ].join("\n");
}

export type Restart = "restarted" | "changed" | "failed" | "none";

function resumedComment(item: WorkItem, restart: Restart, timeZone: string): string {
  const r = item.pauses!.at(-1)!;
  const again = `To carry on, add the \`${REVIEW_LABEL}\` label to the PR.`;
  const next: Record<Restart, string> = {
    restarted: "The run that stopped has been started again.",
    changed: `The PR has changed or closed since, so the old run was not started again. ${again}`,
    failed: `The run that stopped could not be started again. ${again}`,
    none: "No CI run to restart.",
  };
  return [
    PAUSE_MARKER,
    `**Factory: ${item.id} is carrying on** from \`${r.from}\`.`,
    "",
    `- **Was paused for:** ${CAUSES[r.cause].what}.`,
    `- **From:** ${localTime(r.paused_at, timeZone)} **to** ${localTime(r.ended_at, timeZone)}.`,
    `- **Resumed by:** ${r.via === "label" ? `@${r.ended_by}` : "the hourly check"}.`,
    `- ${next[restart]}`,
    "",
  ].join("\n");
}

/** Write the item's one pause comment: edit ours if there is one, else add it. */
async function putPauseComment(id: WorkItemId, body: string, d: PauseDeps): Promise<void> {
  const ours = (await d.github.list(num(id))).find((c) => trustedCommentFilter(d.trustedAuthors)(c) && (c.body ?? "").trimStart().startsWith(PAUSE_MARKER));
  if (ours) await d.github.update(ours.id, body);
  else await d.github.create(num(id), body);
}

/** Run each step whatever happens to the others; say what went wrong. */
async function attempt(steps: readonly (() => Promise<unknown>)[]): Promise<string[]> {
  const warnings: string[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      warnings.push(message(e));
    }
  }
  return warnings;
}

function logEvent(id: WorkItemId, outcome: "paused" | "resumed", cause: PauseCause, now: Date): UsageEntry {
  return {
    timestamp: now.toISOString(), work_item: id, stage: "other", task: outcome === "paused" ? "pause" : "resume", model: "none",
    tokens: { input: 0, output: 0 }, outcome, pause_cause: cause,
  };
}

// ---- pausing ----

export interface PauseLimit {
  cause: PauseCause;
  resume_at?: string;
  estimated?: boolean;
}

export interface StoppedRun {
  /** The step that stopped. Also the state a ticket starts in if the factory has none stored for it yet. */
  stage: Extract<WorkState, UsageEntry["stage"]>;
  run?: number;
  pr?: number;
}

export type PauseResult =
  | { outcome: "paused"; work_item: WorkItemId; item: WorkItem; warnings: string[] }
  | { outcome: "not-paused"; work_item: WorkItemId; why: string };

/** Pause an item and say so on its issue. Throws only if its stored state can't be read or saved. */
export async function pauseItem(id: WorkItemId, limit: PauseLimit, stopped: StoppedRun, d: PauseDeps): Promise<PauseResult> {
  // Most tickets have no stored state until the whole loop runs: this is then the first thing we know about them.
  const item = (await d.store.load(id)) ?? { ...newWorkItem(id), state: stopped.stage };
  const r = transition(item, {
    type: "pause", cause: limit.cause,
    ...(limit.resume_at ? { resume_at: limit.resume_at } : {}),
    ...(limit.estimated ? { estimated: true } : {}),
    ...(stopped.run ? { run: stopped.run } : {}),
    ...(stopped.pr ? { pr: stopped.pr } : {}),
  }, d.config, d.now);
  if (!r.ok) return { outcome: "not-paused", work_item: id, why: r.error };
  await d.store.save(r.item);

  const warnings = await attempt([
    () => d.github.addLabel(num(id), PAUSED_LABEL),
    // A run that stopped is logged with its own tokens; a budget pause stopped before any run.
    ...(limit.cause === "budget" ? [() => d.usage.append(logEvent(id, "paused", limit.cause, d.now))] : []),
    async () => {
      const others = [...(await d.github.listByLabel(PAUSED_LABEL)), ...(await d.github.listByLabel(REVIEW_LABEL))];
      const waiting = [...new Set(others.map((i) => i.number))].filter((x) => x !== num(id) && x !== stopped.pr).sort((a, b) => a - b);
      const cost = await d.usage.list(id).then((e) => estimate(e, id, stopped.stage, d.config), () => undefined);
      await putPauseComment(id, pausedComment(r.item, waiting, cost, d.config.time_zone), d);
    },
  ]);
  return { outcome: "paused", work_item: id, item: r.item, warnings };
}

// ---- carrying on ----

/** This month's budget, or undefined when none is set. Throws if the spend can't be read. */
export async function currentBudget(d: Pick<PauseDeps, "github" | "trustedAuthors" | "config" | "now">): Promise<BudgetCheck | undefined> {
  if (d.config.budget.monthly_tokens === null) return undefined;
  return checkBudget(await repoUsage(d.github, d.trustedAuthors, budgetPeriod(d.now).start), d.config, d.now);
}

/** Start the stopped run again, unless the PR has moved on: a review of old code helps nobody. */
async function restart(item: WorkItem, d: PauseDeps): Promise<Restart> {
  const last = item.pauses?.at(-1);
  if (!last?.run) return "none";
  try {
    if (last.pr) {
      const pr = await d.github.pull(last.pr);
      if (!pr.open || pr.head !== (await d.github.runHeadSha(last.run))) return "changed";
    }
    await d.github.rerunFailedJobs(last.run);
    return "restarted";
  } catch {
    return "failed";
  }
}

export interface Resumed {
  work_item: WorkItemId;
  restart: Restart;
  warnings: string[];
}

/**
 * Save the resumed item, then restart and tidy up. Saving first means a run is never started twice:
 * whoever comes second finds the item no longer paused.
 */
async function carryOn(item: WorkItem, d: PauseDeps): Promise<Resumed> {
  await d.store.save(item);
  const done = await restart(item, d);
  const warnings = await attempt([
    () => d.github.removeLabel(num(item.id), PAUSED_LABEL),
    () => d.github.removeLabel(num(item.id), RESUME_LABEL),
    () => d.usage.append(logEvent(item.id, "resumed", item.pauses!.at(-1)!.cause, d.now)),
    () => putPauseComment(item.id, resumedComment(item, done, d.config.time_zone), d),
  ]);
  return { work_item: item.id, restart: done, warnings };
}

export interface ResumeDueResult {
  resumed: Resumed[];
  waiting: WorkItemId[];
  errors: string[];
}

/** The hourly check: carry on every paused item whose time has come, or whose budget now has room. */
export async function resumeDue(d: PauseDeps): Promise<ResumeDueResult> {
  const out: ResumeDueResult = { resumed: [], waiting: [], errors: [] };
  let budget: Promise<boolean> | undefined;
  for (const issue of await d.github.listByLabel(PAUSED_LABEL)) {
    const id = idOf(issue.number);
    try {
      // The label only says where to look. The stored state decides (ADR 0013).
      const item = await d.store.load(id);
      if (item?.state !== "paused") {
        await d.github.removeLabel(issue.number, PAUSED_LABEL);
        continue;
      }
      const event: WorkEvent = { type: "unpause", via: "schedule" };
      if (item.paused?.cause === "budget") event.within_budget = await (budget ??= currentBudget(d).then((b) => !b?.over));
      const r = transition(item, event, d.config, d.now);
      if (r.ok) out.resumed.push(await carryOn(r.item, d));
      else out.waiting.push(id);
    } catch (e) {
      out.errors.push(`${id}: ${message(e)}`);
    }
  }
  return out;
}

export type ResumeLabelResult =
  | { outcome: "ignored"; why: string }
  | { outcome: "rejected"; work_item: WorkItemId; why: string; warnings: string[] }
  | ({ outcome: "resumed" } & Resumed);

/** A person added `factory:resume` to a paused item's issue. Same rules for who may as `factory:resume-*` (#58). */
export async function applyResumeLabel(e: IssuesEvent, lookup: PermissionLookup, d: PauseDeps, opts: ResolveOptions = {}): Promise<ResumeLabelResult> {
  const issue = e.issue;
  if (e.action !== "labeled" || e.label?.name !== RESUME_LABEL) return { outcome: "ignored", why: `not the ${RESUME_LABEL} label` };
  if (typeof issue?.number !== "number" || issue.pull_request !== undefined) return { outcome: "ignored", why: "not an issue" };
  const id = idOf(issue.number);

  const reject = async (why: string): Promise<ResumeLabelResult> => {
    const warnings = await attempt([
      // Take the label off, so a person can add it again once the reason is dealt with.
      () => d.github.removeLabel(num(id), RESUME_LABEL),
      () => d.github.create(num(id), [REJECTED_MARKER, `**Factory: \`${RESUME_LABEL}\` not applied.** Nothing has changed.`, "", `- Why: ${why.replace(/[\u0000-\u001f\u007f]+/g, " ")}`, ""].join("\n")),
    ]);
    return { outcome: "rejected", work_item: id, why, warnings };
  };

  const refused = await refuseActor(e.sender, lookup, opts, "resume a paused item");
  if (refused) return reject(refused);
  if ((issue.labels ?? []).some((l) => (typeof l === "string" ? l : l.name) === BLOCKED_LABEL)) {
    return reject("this issue is about a blocked item, which needs a decision: use one of the factory:resume-… labels");
  }
  try {
    const item = await d.store.load(id);
    if (item?.state !== "paused") return await reject(`work item ${id} is not paused`);
    const login = e.sender!.login!;
    const r = transition(item, {
      type: "unpause", via: "label",
      resolution: { by: { kind: "human", login }, via: "label", reason: `label ${RESUME_LABEL} on issue ${id}` },
      ...(item.paused?.cause === "budget" ? { within_budget: !(await currentBudget(d))?.over } : {}),
    }, d.config, d.now);
    if (!r.ok) return await reject(r.error);
    return { outcome: "resumed", ...(await carryOn(r.item, d)) };
  } catch (err) {
    return reject(`work item ${id} could not be resumed: ${message(err)}`);
  }
}

// ---- the status issue ----

export type StatusResult = { outcome: "created" | "updated"; issue: number; paused: number } | { outcome: "nothing-to-report" };

/** Keep one issue that shows everything paused, why, and where the budget stands. Opened the first time it's needed. */
export async function updateStatus(d: PauseDeps): Promise<StatusResult> {
  const rows: string[] = [];
  for (const issue of (await d.github.listByLabel(PAUSED_LABEL)).sort((a, b) => a.number - b.number)) {
    const id = idOf(issue.number);
    try {
      const p = (await d.store.load(id))?.paused;
      if (p) rows.push(`| ${id} | ${CAUSES[p.cause].what} | \`${p.from}\` | ${localTime(p.at, d.config.time_zone)} | ${when(p, d.config.time_zone)} |`);
    } catch {
      rows.push(`| ${id} | its stored state can't be read: a person needs to look | ? | ? | ? |`);
    }
  }
  const budget = await currentBudget(d);
  const existing = (await d.github.listByLabel(STATUS_LABEL))
    .filter((i) => i.body.startsWith(STATUS_MARKER) && trustedCommentFilter(d.trustedAuthors)({ id: 0, user: i.user }))
    .sort((a, b) => a.number - b.number)[0];
  if (!existing && !rows.length && !budget?.warn) return { outcome: "nothing-to-report" };

  const share = budget ? Math.floor((budget.spent * 100) / budget.budget) : 0;
  const body = [
    STATUS_MARKER,
    "Kept up to date by the factory. Please don't edit it.",
    "",
    "## Paused",
    "",
    ...(rows.length
      ? ["| Item | Why | Stopped at | Since | Carries on |", "|---|---|---|---|---|", ...rows, "", "Each item's own issue has its options."]
      : ["Nothing is paused."]),
    "",
    "## Monthly budget",
    "",
    budget
      ? `${budget.over ? "**Spent.** " : budget.warn ? "**Running low.** " : ""}${n(budget.spent)} of ${n(budget.budget)} tokens used in ${budget.period} (${share}%). Resets ${localTime(budget.resume_at, d.config.time_zone)}. Counts CI runs only.`
      : "None set (`budget.monthly_tokens`).",
    "",
    `_Last updated ${localTime(d.now.toISOString(), d.config.time_zone)}._`,
    "",
  ].join("\n");

  const number = existing?.number ?? (await d.github.createIssue({ title: "Factory status", body, labels: [STATUS_LABEL] })).number;
  if (existing) await d.github.updateIssue(number, body);
  if (budget?.warn) {
    // Editing the issue notifies nobody, so the warning is a comment: once a month.
    const marker = `<!-- factory-budget-warning ${budget.period} -->`;
    const said = (await d.github.list(number)).some((c) => trustedCommentFilter(d.trustedAuthors)(c) && (c.body ?? "").startsWith(marker));
    if (!said) {
      await d.github.create(number, [
        marker,
        `**Factory: ${share}% of this month's token budget is used** (${n(budget.spent)} of ${n(budget.budget)}; the warning is set at ${d.config.budget.warn_at_percent}%).`,
        "",
        `At 100% new agent runs pause until ${localTime(budget.resume_at, d.config.time_zone)}. To avoid that, raise \`budget.monthly_tokens\` in a reviewed PR.`,
        "",
      ].join("\n"));
    }
  }
  return { outcome: existing ? "updated" : "created", issue: number, paused: rows.length };
}
