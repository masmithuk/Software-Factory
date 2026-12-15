// Work-item state machine and gate (#3), resume from blocked (#32). Design §4, §5, §7; ADR 0002.
// Only the orchestrator calls `transition`. Agents and checks hand over JSON;
// this module validates it against the #4 contracts and decides by rule.
import { missingRequiredChecks } from "./checks.js";
import type { FactoryConfig } from "./config.js";
import {
  validate,
  type ContractName,
  type ContractTypes,
  type Finding,
  type RiskTier,
  type WorkItemId,
} from "./contracts.js";
import { fixerBriefErrors, type FixBrief } from "./fix.js";
import { reviewScopeErrors } from "./review.js";
import { writeWorkItemTier } from "./risk.js";

export const STATES = [
  "intake", "planned", "building", "checks", "review", "fixing", "ready", "merged", "blocked", "abandoned", "paused",
] as const;
export type WorkState = (typeof STATES)[number];

/**
 * Allowed moves (design §4). Every open state may also go to `blocked`, or to `paused` (#138).
 * `blocked` is left only by a human resolution (#32): resume or abandon.
 * `paused` goes back to the state it came from (checked in `unpause`), or to `blocked` if a guard trips.
 */
export const TRANSITIONS: Readonly<Record<WorkState, readonly WorkState[]>> = {
  intake: ["planned", "blocked", "paused"],
  planned: ["building", "blocked", "paused"],
  building: ["checks", "blocked", "paused"],
  checks: ["review", "fixing", "blocked", "paused"],
  review: ["ready", "fixing", "blocked", "paused"],
  fixing: ["checks", "blocked", "paused"],
  ready: ["merged", "blocked", "paused"],
  merged: [],
  blocked: ["building", "checks", "fixing", "abandoned"],
  abandoned: [],
  paused: ["intake", "planned", "building", "checks", "review", "fixing", "ready", "blocked"],
};

/**
 * What a paused item is waiting for (#138). All of them are outside the item, so no work is lost:
 * `rate-limit` a busy API, `usage-limit` the plan's window, `budget` the factory's monthly budget, `credit` billing.
 * The per-task cost cap is not one of them: that blocks.
 */
export const PAUSE_CAUSES = ["rate-limit", "usage-limit", "budget", "credit"] as const;
export type PauseCause = (typeof PAUSE_CAUSES)[number];

/** Nothing we wait for takes longer than a month; a later time is a misreading. */
const LONGEST_PAUSE_MS = 32 * 86_400_000;

export interface PausedInfo {
  cause: PauseCause;
  /** The state to go back to. */
  from: WorkState;
  at: string;
  /** When it carries on by itself. Absent for `credit`: only a person resumes that. */
  resume_at?: string;
  /** `resume_at` is our guess: the provider didn't say. */
  estimated?: true;
  /** CI only: the workflow run that stopped, to restart on resume, and its PR. */
  run?: number;
  pr?: number;
}

/** A pause that is over, kept for provenance and the digest. */
export interface PauseRecord {
  cause: PauseCause;
  from: WorkState;
  paused_at: string;
  ended_at: string;
  /** A login, or `factory` when the schedule or a guard ended it. */
  ended_by: string;
  via: "schedule" | "label" | "blocked";
  run?: number;
  pr?: number;
}

/** Where a human may send a blocked item back to (#32). */
export const RESUME_TARGETS = ["building", "checks", "fixing"] as const;
export type ResumeTarget = (typeof RESUME_TARGETS)[number];

/** Who acted. Only `human` may resolve a blocked item. */
export interface Actor {
  kind: "human" | "agent" | "bot";
  /** Account name, e.g. a GitHub login. */
  login: string;
}

/**
 * How a resolution reached the orchestrator. `label` and `issue-close` are
 * structured actions on the `factory:blocked` issue that GitHub attributes to an
 * account. `comment` is free text: it never resolves an item on its own (#32).
 */
export const RESOLUTION_SOURCES = ["label", "issue-close", "comment"] as const;
export type ResolutionSource = (typeof RESOLUTION_SOURCES)[number];
export type AcceptedSource = Exclude<ResolutionSource, "comment">;
const ACCEPTED_SOURCES: readonly ResolutionSource[] = ["label", "issue-close"] satisfies AcceptedSource[];

/** A human's decision on a blocked item. Arrives as untrusted input; checked by rule. */
export interface HumanResolution {
  by: Actor;
  via: ResolutionSource;
  /** Why: shown in history and the provenance record. */
  reason: string;
}

/**
 * Record of a resolved block, kept on the item for the provenance record
 * (who, when, why). Matches `resolutions[]` in provenance.schema.json.
 */
export interface ResolutionRecord {
  action: "resume" | "abandon";
  at: string;
  by: string;
  via: AcceptedSource;
  reason: string;
  /** Why the item had been blocked. */
  blocked_reason: BlockReason;
  to: ResumeTarget | "abandoned";
  /** Resume only: what happened to the fix-round counter. */
  fix_rounds?: "reset" | "keep";
}

export type BlockReason =
  | "no-acceptance-criteria"
  | "fix-round-cap"
  | "repeat-fingerprint"
  | "data-guard"
  | "ambiguous-result"
  | "cost-cap"
  | "high-risk"
  | "manual"
  | "wrong-work-item"
  | "unresolved-finding"
  | "unreported-change";

export type EventType = WorkEvent["type"];

/** Inputs to the orchestrator. Payloads from agents/checks are `unknown` until validated. */
export type WorkEvent =
  | { type: "intake_checked"; has_acceptance_criteria: boolean }
  | { type: "plan_ready"; risk?: unknown; human_approved?: boolean }
  /** `revision`: the commit the build pushed. Checks must be for this revision (#74). */
  | { type: "build_done"; revision: string }
  | { type: "checks_done"; results: unknown }
  /**
   * `risk`: `computeRisk()` on the change being reviewed, at the current revision,
   * with `files` listing every file in it. Computed by the orchestrator, never the
   * reviewer. Required: the tier can't drop below it and the review must cover it (#70, #74).
   */
  | { type: "review_done"; findings: unknown; risk: unknown }
  /**
   * `brief`: the fix brief the fixer was given. `changed_files`: what the fix commit
   * really changed, from `gitChangedFiles(<revision before the round>, result.revision)`
   * (empty if nothing was pushed). Both come from the orchestrator, not the fixer (#68, #79).
   */
  | { type: "fix_done"; result: unknown; brief: FixBrief; changed_files: string[] }
  | { type: "merged" }
  | { type: "guard_tripped"; guard: "data-guard" | "cost-cap"; detail: string }
  | { type: "escalate"; detail: string }
  | { type: "resume"; to: ResumeTarget; fix_rounds: "reset" | "keep"; resolution: HumanResolution }
  | { type: "abandon"; resolution: HumanResolution }
  /** Out of tokens, not failed (#138). From limits.ts or budget.ts, never from an agent. */
  | { type: "pause"; cause: PauseCause; resume_at?: string; estimated?: boolean; run?: number; pr?: number }
  /** `within_budget`: the orchestrator's own check that the monthly budget has room. Needed to leave a budget pause. */
  | { type: "unpause"; via: "schedule"; within_budget?: boolean }
  | { type: "unpause"; via: "label"; resolution: HumanResolution; within_budget?: boolean };

/** Which state each event may arrive in. Guards and escalations may arrive in any open state, or while paused. */
const EVENT_FROM: Readonly<Record<EventType, readonly WorkState[] | "any-open" | "open-or-paused">> = {
  intake_checked: ["intake"],
  plan_ready: ["planned"],
  build_done: ["building"],
  checks_done: ["checks"],
  review_done: ["review"],
  fix_done: ["fixing"],
  merged: ["ready"],
  guard_tripped: "open-or-paused",
  escalate: "open-or-paused",
  resume: ["blocked"],
  abandon: ["blocked"],
  pause: "any-open",
  unpause: ["paused"],
};

export interface HistoryEntry {
  at: string;
  event: EventType;
  from: WorkState;
  to: WorkState;
  note?: string;
}

export interface WorkItem {
  id: WorkItemId;
  state: WorkState;
  risk_tier?: RiskTier;
  /** Fix rounds started so far. */
  fix_rounds: number;
  /** Fingerprint keys of blocking findings from earlier review rounds. */
  seen_fingerprints: string[];
  /**
   * Files the next review must cover (#11, #78, #79): every file the fix rounds since
   * the last review really changed (from git), plus the files of open blocking findings.
   * Absent or empty: review the whole change.
   */
  rereview_files?: string[];
  /** The revision checks must be for: from `build_done`, then each fix round's push (#74). */
  revision?: string;
  /** Blocking findings from the last review. They stay open until a later review (#78). */
  open_findings?: Finding[];
  /** Ids of open findings a fix round since the last review says it fixed. */
  fixed_findings?: string[];
  blocked?: BlockedInfo;
  /** Human resolutions of earlier blocks, oldest first (#32). For the provenance record. */
  resolutions?: ResolutionRecord[];
  /** Set while `paused` (#138). */
  paused?: PausedInfo;
  /** Earlier pauses, oldest first. */
  pauses?: PauseRecord[];
  history: HistoryEntry[];
}

/**
 * Why an item stopped. Escalation settings only decide `notify` (whether a
 * `factory:blocked` issue is raised); they never decide whether the gate stops.
 */
export interface BlockedInfo {
  reason: BlockReason;
  detail: string;
  from: WorkState;
  /** Raise a `factory:blocked` issue. False = blocked and logged only. */
  notify: boolean;
  /** Possible mix-up or injection attempt; always notifies. */
  security?: true;
}

export type TransitionResult =
  | { ok: true; item: WorkItem }
  | { ok: false; error: string };

export function newWorkItem(id: WorkItemId): WorkItem {
  return { id, state: "intake", fix_rounds: 0, seen_fingerprints: [], history: [] };
}

export function isTerminal(state: WorkState): boolean {
  return TRANSITIONS[state].length === 0;
}

/** Work can still move on its own: not terminal, not waiting on a human and not paused. */
export function isOpen(state: WorkState): boolean {
  return !isTerminal(state) && state !== "blocked" && state !== "paused";
}

export function canTransition(from: WorkState, to: WorkState): boolean {
  return TRANSITIONS[from].includes(to);
}

export const DATA_GUARD_WARNING =
  "escalation.on_data_guard: false ignored; the live-data guard cannot be turned off";

const TIER_RANK: Record<RiskTier, number> = { low: 0, medium: 1, high: 2 };
function maxTier(...tiers: (RiskTier | undefined)[]): RiskTier | undefined {
  return tiers.reduce<RiskTier | undefined>(
    (a, b) => (b === undefined ? a : a === undefined || TIER_RANK[b] > TIER_RANK[a] ? b : a),
    undefined,
  );
}

const SHA = /^[0-9a-f]{7,40}$/;

/** Same commit, allowing a short SHA to match a full one. */
function sameRevision(a: string, b: string): boolean {
  return a === b || (SHA.test(a) && SHA.test(b) && (a.startsWith(b) || b.startsWith(a)));
}

const sortedUnique = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

export function fingerprintKey(f: Finding): string {
  const fp = f.fingerprint_candidate;
  return `${fp.category}|${fp.area}|${fp.detail}`;
}

/** Internal decision: where to go next, before the transition table is enforced. */
type Decision =
  | { to: WorkState; note?: string; patch?: Partial<WorkItem> }
  | { block: BlockReason; detail: string; notify: boolean; security?: true; warning?: string; patch?: Partial<WorkItem> }
  | { reject: string };

type Parsed<N extends ContractName> =
  | { value: ContractTypes[N] }
  | { ambiguous: string }
  | { wrongItem: string };

function parse<N extends ContractName>(name: N, data: unknown, item: WorkItem): Parsed<N> {
  const r = validate(name, data);
  if (!r.ok) return { ambiguous: `${name} failed validation: ${r.errors.join("; ")}` };
  const v = r.value as ContractTypes[N] & { work_item?: string };
  if (v.work_item !== undefined && v.work_item !== item.id) {
    return { wrongItem: `${name} is for ${v.work_item}, not ${item.id}` };
  }
  return { value: r.value };
}

/**
 * Output for another work item: always rejected as a security event, whatever the
 * config says. It can never count as a pass or as mere ambiguity.
 */
function wrongItem(detail: string): Decision {
  return { block: "wrong-work-item", detail: `security: ${detail}`, notify: true, security: true };
}

/** Results needed a fix: start a fix round, or escalate if the cap is spent (§7). */
function needFix(item: WorkItem, config: FactoryConfig, why: string, patch: Partial<WorkItem> = {}): Decision {
  const cap = config.escalation.max_fix_rounds;
  if (item.fix_rounds >= cap) {
    return { block: "fix-round-cap", detail: `${cap} fix rounds without green; last: ${why}`, notify: true, patch };
  }
  return { to: "fixing", note: why, patch: { ...patch, fix_rounds: item.fix_rounds + 1 } };
}

/** Unclear input: escalate if configured, otherwise treat as a failure. */
function ambiguous(item: WorkItem, config: FactoryConfig, detail: string, otherwise: () => Decision): Decision {
  return config.escalation.on_ambiguous_result ? { block: "ambiguous-result", detail, notify: true } : otherwise();
}

function decide(item: WorkItem, event: WorkEvent, config: FactoryConfig, now: Date): Decision {
  const esc = config.escalation;
  switch (event.type) {
    case "intake_checked":
      return event.has_acceptance_criteria
        ? { to: "planned" }
        : { block: "no-acceptance-criteria", detail: "ticket has no acceptance criteria; returned, not built", notify: true };

    case "plan_ready": {
      let tier = item.risk_tier;
      if (event.risk !== undefined) {
        const p = parse("risk-result", event.risk, item);
        if ("wrongItem" in p) return wrongItem(p.wrongItem);
        if ("ambiguous" in p) return ambiguous(item, config, p.ambiguous, () => ({ reject: p.ambiguous }));
        tier = maxTier(tier, p.value.tier);
      }
      if (tier === "high" && event.human_approved !== true) {
        return { reject: "high-risk plan needs human approval before build" };
      }
      return { to: "building", patch: tier ? { risk_tier: tier } : {} };
    }

    case "build_done":
      if (typeof event.revision !== "string" || !SHA.test(event.revision)) {
        return { reject: "build_done needs the built revision (a commit SHA)" };
      }
      return { to: "checks", patch: { revision: event.revision } };

    case "checks_done": {
      const p = parse("check-results", event.results, item);
      if ("wrongItem" in p) return wrongItem(p.wrongItem);
      if ("ambiguous" in p) return ambiguous(item, config, p.ambiguous, () => needFix(item, config, p.ambiguous));
      // Results for any other revision (stale or replayed) never count (#74).
      // No expected revision (after a human resume): the first results set it.
      const rev = p.value.revision;
      if (item.revision !== undefined && !sameRevision(item.revision, rev)) {
        const detail = `check results are for ${rev}, expected ${item.revision}`;
        return ambiguous(item, config, detail, () => ({ reject: detail }));
      }
      const patch: Partial<WorkItem> = item.revision === undefined ? { revision: rev } : {};
      const errored = p.value.checks.filter((c) => c.status === "error").map((c) => c.name);
      const failed = p.value.checks.filter((c) => c.status === "fail").map((c) => c.name);
      if (errored.length) {
        const detail = `check(s) errored: ${errored.join(", ")}`;
        return ambiguous(item, config, detail, () => needFix(item, config, detail, patch));
      }
      // Required checks fail closed: skipped or missing is never green (#69).
      const missing = missingRequiredChecks(p.value, config);
      if (missing.length) {
        const detail = `required check(s) skipped or missing: ${missing.join(", ")}`;
        return ambiguous(item, config, detail, () => needFix(item, config, detail, patch));
      }
      if (failed.length) return needFix(item, config, `check(s) failed: ${failed.join(", ")}`, patch);
      return { to: "review", patch };
    }

    case "review_done": {
      // The computed tier for the built change is the floor; the reviewer can only raise it (#70, ADR 0005).
      if (event.risk === undefined) {
        return { reject: "review_done needs the computed risk result for the change under review" };
      }
      const rp = parse("risk-result", event.risk, item);
      if ("wrongItem" in rp) return wrongItem(rp.wrongItem);
      if ("ambiguous" in rp) return { reject: `computed risk result is invalid: ${rp.ambiguous}` };
      const changed = rp.value.files;
      if (!changed?.length) return { reject: "computed risk result must list the change's files" };

      const p = parse("reviewer-findings", event.findings, item);
      if ("wrongItem" in p) return wrongItem(p.wrongItem);
      if ("ambiguous" in p) return ambiguous(item, config, p.ambiguous, () => needFix(item, config, p.ambiguous));
      const r = p.value;
      const tier = maxTier(item.risk_tier, rp.value.tier, r.risk_tier, r.suggest_raise_tier);
      const tierPatch: Partial<WorkItem> = tier ? { risk_tier: tier } : {};

      // The review must cover the change (or the re-review scope) and stay inside it (#68, #74).
      // A review that doesn't is never a pass: it always stops; config only decides the issue.
      // A re-review file no longer in the change (reverted to base) can't be reviewed, so it isn't required.
      const rereview = (item.rereview_files ?? []).filter((f) => changed.includes(f));
      const required = rereview.length ? rereview : changed;
      const scope = reviewScopeErrors(r, { work_item: item.id, files: changed, required });
      if (scope.length) {
        return {
          block: "ambiguous-result",
          detail: `review rejected: ${scope.join("; ")}`,
          notify: esc.on_ambiguous_result,
          patch: tierPatch,
        };
      }

      const blocking = r.findings.filter((f) => f.severity === "blocking");
      const keys = [...new Set(blocking.map(fingerprintKey))];
      const patch: Partial<WorkItem> = {
        ...tierPatch,
        seen_fingerprints: [...new Set([...item.seen_fingerprints, ...keys])],
        // This review supersedes the last: its blocking findings are the open ones,
        // and the re-review scope it consumed starts again empty.
        open_findings: blocking,
        fixed_findings: [],
        rereview_files: [],
      };
      const repeats = keys.filter((k) => item.seen_fingerprints.includes(k));
      if (repeats.length) {
        return { block: "repeat-fingerprint", detail: `recurring: ${repeats.join(", ")}`, notify: esc.on_repeat_fingerprint, patch };
      }
      // Lite: a high-risk change is reviewed once, then goes to the human owner (§5.6, §7).
      if (tier === "high" && config.edition === "lite") {
        return { block: "high-risk", detail: "high-risk change reviewed; needs human owner", notify: esc.high_risk_to_human, patch };
      }
      if (blocking.length) {
        return needFix(item, config, `${blocking.length} blocking finding(s): ${blocking.map((f) => f.id).join(", ")}`, patch);
      }
      return { to: "ready", patch };
    }

    case "fix_done": {
      // Always back through checks, even when a known fix was used (#11).
      // An unclear result clears the re-review scope and the expected revision,
      // so the next checks and review cover everything.
      const full: Partial<WorkItem> = { rereview_files: undefined, revision: undefined };
      const brief = event.brief;
      if (typeof brief !== "object" || brief === null || !Array.isArray(brief.items)) {
        return { reject: "fix_done needs the fix brief the fixer was given" };
      }
      if (brief.work_item !== item.id || brief.round !== item.fix_rounds) {
        return { reject: `fix brief is for ${brief.work_item} round ${brief.round}, not ${item.id} round ${item.fix_rounds}` };
      }
      const actual = event.changed_files;
      if (!Array.isArray(actual) || actual.some((f) => typeof f !== "string")) {
        return { reject: "fix_done needs changed_files from git for the pushed revision" };
      }
      const p = parse("fixer-result", event.result, item);
      if ("wrongItem" in p) return wrongItem(p.wrongItem);
      if ("ambiguous" in p) {
        return ambiguous(item, config, p.ambiguous, () => ({ to: "checks", note: p.ambiguous, patch: full }));
      }
      const r = p.value;
      // Brief-level checks run here, not only in the skill (#68). A rejected
      // result always stops: it is never a pass and never recorded as a known fix.
      const bad = fixerBriefErrors(r, brief);
      if (bad.length) {
        return { block: "ambiguous-result", detail: `fixer result rejected: ${bad.join("; ")}`, notify: esc.on_ambiguous_result, patch: full };
      }

      // What was really pushed decides the re-review, not the fixer's list (#79).
      const real = sortedUnique(actual);
      const reported = sortedUnique(r.changed_files);
      const unreported = real.filter((f) => !reported.includes(f));
      const untouched = reported.filter((f) => !real.includes(f));
      if (unreported.length || untouched.length) {
        const parts = [
          unreported.length ? `changed but not reported: ${unreported.join(", ")}` : "",
          untouched.length ? `reported but not changed: ${untouched.join(", ")}` : "",
        ].filter(Boolean);
        return {
          block: "unreported-change",
          detail: `security: fix commit ${r.revision ?? "(none)"} does not match the fixer's changed_files; ${parts.join("; ")}`,
          notify: true,
          security: true,
          patch: full,
        };
      }

      // Every open blocking finding must be fixed; anything else goes to a human (#78).
      const open = item.open_findings ?? [];
      const fixedBefore = item.fixed_findings ?? [];
      const pending = open.filter((f) => !fixedBefore.includes(f.id));
      const briefIds = new Set(brief.items.map((i) => i.finding.id));
      const left = pending.filter((f) => !briefIds.has(f.id)).map((f) => f.id);
      if (left.length) {
        const detail = `open blocking finding(s) not in the fix brief: ${left.join(", ")}`;
        return { block: "ambiguous-result", detail, notify: esc.on_ambiguous_result, patch: full };
      }
      const openIds = new Set(open.map((f) => f.id));
      const unresolved = r.outcomes.filter((o) => openIds.has(o.finding_id) && o.status !== "fixed");
      if (unresolved.length) {
        return {
          block: "unresolved-finding",
          detail: `blocking finding(s) not fixed: ${unresolved.map((o) => `${o.finding_id} ${o.status}`).join(", ")}`,
          notify: true,
          patch: full,
        };
      }

      const fixedNow = r.outcomes.filter((o) => openIds.has(o.finding_id)).map((o) => o.finding_id);
      const patch: Partial<WorkItem> = {
        revision: r.revision ?? item.revision,
        fixed_findings: sortedUnique([...fixedBefore, ...fixedNow]),
        // Absent scope means a full review is already due; keep it that way.
        rereview_files:
          item.rereview_files === undefined
            ? undefined
            : sortedUnique([...item.rereview_files, ...real, ...open.map((f) => f.file)]),
      };
      const known = r.outcomes.filter((o) => o.known_fix_ref !== undefined);
      const note = known.length
        ? `known fix(es): ${known.map((o) => `${o.finding_id}=${o.known_fix_ref} (${o.known_fix_match})`).join(", ")}`
        : undefined;
      return { to: "checks", ...(note ? { note } : {}), patch };
    }

    case "merged":
      return { to: "merged" };

    case "guard_tripped": {
      // A tripped guard always stops the item. The data guard is a Core safety
      // rule: it always notifies, and on_data_guard: false is ignored.
      if (event.guard === "cost-cap") {
        return { block: "cost-cap", detail: event.detail, notify: esc.on_cost_cap };
      }
      return {
        block: "data-guard",
        detail: event.detail,
        notify: true,
        ...(esc.on_data_guard ? {} : { warning: DATA_GUARD_WARNING }),
      };
    }

    case "escalate":
      return { block: "manual", detail: event.detail, notify: true };

    case "resume":
    case "abandon":
      return resolve(item, event, now);

    case "pause":
      return pause(item, event, now);
    case "unpause":
      return unpause(item, event, now);
  }
}

/** Stop where we are and wait (#138). Nothing else on the item changes, so it carries on from the same step. */
function pause(item: WorkItem, event: Extract<WorkEvent, { type: "pause" }>, now: Date): Decision {
  const { cause, resume_at, run, pr } = event;
  if (!(PAUSE_CAUSES as readonly unknown[]).includes(cause)) return { reject: `pause cause not recognised: ${String(cause)}` };
  let until: string | undefined;
  if (cause !== "credit") {
    const wait = Date.parse(resume_at ?? "") - now.getTime();
    if (!(wait > 0 && wait <= LONGEST_PAUSE_MS)) return { reject: `a ${cause} pause needs a resume_at in the next month` };
    until = new Date(resume_at!).toISOString();
  }
  const id = (n: number | undefined) => (Number.isSafeInteger(n) && n! > 0 ? n : undefined);
  const paused: PausedInfo = {
    cause, from: item.state, at: now.toISOString(),
    ...(until ? { resume_at: until } : {}),
    ...(until && event.estimated ? { estimated: true as const } : {}),
    ...(id(run) ? { run: run! } : {}),
    ...(id(pr) ? { pr: pr! } : {}),
  };
  return { to: "paused", note: `${cause}: ${until ? `carries on after ${until}` : "waits for a person"}`, patch: { paused } };
}

/** Close the current pause: no longer paused, and one more record of it. */
function endPause(item: WorkItem, by: string, via: PauseRecord["via"], now: Date): Partial<WorkItem> {
  const p = item.paused;
  if (!p) return {};
  const record: PauseRecord = {
    cause: p.cause, from: p.from, paused_at: p.at, ended_at: now.toISOString(), ended_by: by, via,
    ...(p.run ? { run: p.run } : {}), ...(p.pr ? { pr: p.pr } : {}),
  };
  return { paused: undefined, pauses: [...(item.pauses ?? []), record] };
}

/** Carry on after a pause (#138): by the schedule once it is due, or by a person at any time. */
function unpause(item: WorkItem, event: Extract<WorkEvent, { type: "unpause" }>, now: Date): Decision {
  const p = item.paused;
  if (!p) return { reject: "paused item has no pause record" };
  let by = "factory";
  if (event.via === "label") {
    const bad = checkResolution(event.resolution);
    if (bad) return { reject: bad };
    by = oneLine(event.resolution.by.login);
  }
  // Only a merged config change makes room in the budget, never a label (#138).
  if (p.cause === "budget" && event.within_budget !== true) {
    return { reject: "the monthly budget is still spent; raise budget.monthly_tokens in a reviewed PR, or wait for next month" };
  }
  if (event.via === "schedule" && p.cause !== "budget") {
    if (!p.resume_at) return { reject: `a ${p.cause} pause needs a person to resume it` };
    if (now.getTime() < Date.parse(p.resume_at)) return { reject: `not before ${p.resume_at}` };
  }
  return { to: p.from, note: `resumed by ${event.via === "label" ? by : "the schedule"} after ${p.cause}`, patch: endPause(item, by, event.via, now) };
}

const MAX_RESOLUTION_TEXT = 500;

/** Check a resolution came from a human through a structured action. Returns an error, or undefined. */
function checkResolution(r: unknown): string | undefined {
  if (typeof r !== "object" || r === null) return "resolution missing";
  const o = r as Partial<HumanResolution>;
  const by = o.by as Partial<Actor> | undefined;
  if (typeof by !== "object" || by === null || typeof by.login !== "string" || !by.login.trim()) {
    return "resolution has no actor";
  }
  if (by.kind !== "human") return `only a human can resolve a blocked item (actor ${by.login} is ${String(by.kind)})`;
  if (!(RESOLUTION_SOURCES as readonly unknown[]).includes(o.via)) return "resolution source not recognised";
  if (!ACCEPTED_SOURCES.includes(o.via as ResolutionSource)) {
    return `comment text alone cannot resolve a blocked item; ${by.login} must use a label or close the issue`;
  }
  if (typeof o.reason !== "string" || !o.reason.trim()) return "resolution needs a reason";
  return undefined;
}

function oneLine(s: string): string {
  const flat = s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > MAX_RESOLUTION_TEXT ? `${flat.slice(0, MAX_RESOLUTION_TEXT - 1)}…` : flat;
}

/** A human resumes or abandons a blocked item (#32). Anything else is rejected, item unchanged. */
function resolve(
  item: WorkItem,
  event: Extract<WorkEvent, { type: "resume" | "abandon" }>,
  now: Date,
): Decision {
  const bad = checkResolution(event.resolution);
  if (bad) return { reject: bad };
  if (!item.blocked) return { reject: "blocked item has no block record" };

  const res = event.resolution;
  const login = oneLine(res.by.login);
  const reason = oneLine(res.reason);
  const base = { at: now.toISOString(), by: login, via: res.via as AcceptedSource, reason, blocked_reason: item.blocked.reason };

  if (event.type === "abandon") {
    const record: ResolutionRecord = { action: "abandon", ...base, to: "abandoned" };
    return {
      to: "abandoned",
      note: `abandoned by ${login}: ${reason}`,
      patch: { resolutions: [...(item.resolutions ?? []), record] },
    };
  }

  if (!(RESUME_TARGETS as readonly unknown[]).includes(event.to)) {
    return { reject: `cannot resume to ${String(event.to)}; allowed: ${RESUME_TARGETS.join(", ")}` };
  }
  if (event.fix_rounds !== "reset" && event.fix_rounds !== "keep") {
    return { reject: "resume must say whether to reset or keep the fix-round counter" };
  }
  const record: ResolutionRecord = { action: "resume", ...base, to: event.to, fix_rounds: event.fix_rounds };
  const reset = event.fix_rounds === "reset";
  const kept = reset ? 0 : item.fix_rounds;
  // Entering `fixing` starts a fix round, as it does from checks or review.
  const rounds = event.to === "fixing" ? kept + 1 : kept;
  // Reset also restarts repeat-fingerprint detection (#59): only occurrences after
  // the resume count. The cleared list stays in history for the record.
  const cleared = item.seen_fingerprints.length ? `, cleared: ${item.seen_fingerprints.join(", ")}` : "";
  const fingerprints = reset ? `repeat fingerprints reset${cleared}` : "repeat fingerprints kept";
  return {
    to: event.to,
    note: `resumed by ${login} (fix rounds ${event.fix_rounds}; ${fingerprints}): ${reason}`,
    patch: {
      blocked: undefined,
      // A person may have changed code by hand: the next review covers the whole change,
      // and the next check results set the expected revision.
      rereview_files: undefined,
      revision: undefined,
      fix_rounds: rounds,
      ...(reset ? { seen_fingerprints: [] } : {}),
      resolutions: [...(item.resolutions ?? []), record],
    },
  };
}

/** What history records for a data-guard block in place of the guard's detail (#73). */
export const DATA_GUARD_HISTORY_NOTE = "detail withheld (see .factory/data-guard.log)";

/**
 * Apply one event to a work item. Pure: returns a new item, never mutates.
 * Rejected events leave the item unchanged and explain why.
 */
export function transition(
  item: WorkItem,
  event: WorkEvent,
  config: FactoryConfig,
  now: Date = new Date(),
): TransitionResult {
  const allowedFrom = EVENT_FROM[event.type];
  const accepted =
    allowedFrom === "any-open" ? isOpen(item.state)
    : allowedFrom === "open-or-paused" ? isOpen(item.state) || item.state === "paused"
    : allowedFrom.includes(item.state);
  if (!accepted) return { ok: false, error: `event ${event.type} not allowed in state ${item.state}` };

  const d = decide(item, event, config, now);
  if ("reject" in d) return { ok: false, error: d.reject };

  const to: WorkState = "block" in d ? "blocked" : d.to;
  if (to !== item.state && !canTransition(item.state, to)) {
    return { ok: false, error: `transition ${item.state} → ${to} not allowed` };
  }

  // The data guard's detail can hold a matched value, so history (which escalation issues and the
  // digest show) keeps only a value-free note. The detail stays on `blocked` while the item is blocked (#73).
  const note = "block" in d
    ? [`${d.block}: ${d.block === "data-guard" ? DATA_GUARD_HISTORY_NOTE : d.detail}`, d.notify ? undefined : "no issue raised (escalation off)", d.warning && `warning: ${d.warning}`]
        .filter(Boolean).join("; ")
    : d.note;
  const entry: HistoryEntry = { at: now.toISOString(), event: event.type, from: item.state, to, ...(note ? { note } : {}) };
  const next: WorkItem = {
    ...item,
    ...d.patch,
    state: to,
    history: [...item.history, entry],
  };
  if ("block" in d) {
    Object.assign(next, endPause(item, "factory", "blocked", now));
    next.blocked = {
      reason: d.block,
      detail: d.detail,
      from: item.paused?.from ?? item.state,
      notify: d.notify,
      ...(d.security ? { security: true as const } : {}),
    };
  }
  return { ok: true, item: next };
}

/**
 * `transition`, then record the gated tier for hooks (ADR 0011) when the event
 * succeeded. The orchestrator calls this, not `transition`, when it has a repo:
 * the tier file always holds the tier the gate decided, computed tier included (#70).
 */
export async function transitionAndRecord(
  repoRoot: string,
  item: WorkItem,
  event: WorkEvent,
  config: FactoryConfig,
  now: Date = new Date(),
): Promise<TransitionResult> {
  const r = transition(item, event, config, now);
  if (r.ok && r.item.risk_tier !== undefined) await writeWorkItemTier(repoRoot, r.item.risk_tier, r.item.id);
  return r;
}
