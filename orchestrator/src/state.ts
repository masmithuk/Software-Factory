// Work-item state machine and gate (#3). Design §4, §5, §7; ADR 0002.
// Only the orchestrator calls `transition`. Agents and checks hand over JSON;
// this module validates it against the #4 contracts and decides by rule.
import type { FactoryConfig } from "./config.js";
import {
  validate,
  type ContractName,
  type ContractTypes,
  type Finding,
  type RiskTier,
  type WorkItemId,
} from "./contracts.js";

export const STATES = [
  "intake", "planned", "building", "checks", "review", "fixing", "ready", "merged", "blocked",
] as const;
export type WorkState = (typeof STATES)[number];

/** Allowed moves (design §4). Every non-terminal state may also go to `blocked`. */
export const TRANSITIONS: Readonly<Record<WorkState, readonly WorkState[]>> = {
  intake: ["planned", "blocked"],
  planned: ["building", "blocked"],
  building: ["checks", "blocked"],
  checks: ["review", "fixing", "blocked"],
  review: ["ready", "fixing", "blocked"],
  fixing: ["checks", "blocked"],
  ready: ["merged", "blocked"],
  merged: [],
  blocked: [],
};

export type BlockReason =
  | "no-acceptance-criteria"
  | "fix-round-cap"
  | "repeat-fingerprint"
  | "data-guard"
  | "ambiguous-result"
  | "cost-cap"
  | "high-risk"
  | "manual"
  | "wrong-work-item";

export type EventType = WorkEvent["type"];

/** Inputs to the orchestrator. Payloads from agents/checks are `unknown` until validated. */
export type WorkEvent =
  | { type: "intake_checked"; has_acceptance_criteria: boolean }
  | { type: "plan_ready"; risk?: unknown; human_approved?: boolean }
  | { type: "build_done" }
  | { type: "checks_done"; results: unknown }
  | { type: "review_done"; findings: unknown }
  | { type: "fix_done"; result: unknown }
  | { type: "merged" }
  | { type: "guard_tripped"; guard: "data-guard" | "cost-cap"; detail: string }
  | { type: "escalate"; detail: string };

/** Which state each event may arrive in. Guards and escalations may arrive in any non-terminal state. */
const EVENT_FROM: Readonly<Record<EventType, readonly WorkState[] | "any-open">> = {
  intake_checked: ["intake"],
  plan_ready: ["planned"],
  build_done: ["building"],
  checks_done: ["checks"],
  review_done: ["review"],
  fix_done: ["fixing"],
  merged: ["ready"],
  guard_tripped: "any-open",
  escalate: "any-open",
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
   * Files the last fix round changed (#11). The next review covers only these.
   * Absent: review the whole change.
   */
  rereview_files?: string[];
  blocked?: BlockedInfo;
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

function decide(item: WorkItem, event: WorkEvent, config: FactoryConfig): Decision {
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
      return { to: "checks" };

    case "checks_done": {
      const p = parse("check-results", event.results, item);
      if ("wrongItem" in p) return wrongItem(p.wrongItem);
      if ("ambiguous" in p) return ambiguous(item, config, p.ambiguous, () => needFix(item, config, p.ambiguous));
      const errored = p.value.checks.filter((c) => c.status === "error").map((c) => c.name);
      const failed = p.value.checks.filter((c) => c.status === "fail").map((c) => c.name);
      if (errored.length) {
        const detail = `check(s) errored: ${errored.join(", ")}`;
        return ambiguous(item, config, detail, () => needFix(item, config, detail));
      }
      if (failed.length) return needFix(item, config, `check(s) failed: ${failed.join(", ")}`);
      return { to: "review" };
    }

    case "review_done": {
      const p = parse("reviewer-findings", event.findings, item);
      if ("wrongItem" in p) return wrongItem(p.wrongItem);
      if ("ambiguous" in p) return ambiguous(item, config, p.ambiguous, () => needFix(item, config, p.ambiguous));
      const r = p.value;
      const tier = maxTier(item.risk_tier, r.risk_tier, r.suggest_raise_tier);
      const blocking = r.findings.filter((f) => f.severity === "blocking");
      const keys = [...new Set(blocking.map(fingerprintKey))];
      const patch: Partial<WorkItem> = {
        ...(tier ? { risk_tier: tier } : {}),
        seen_fingerprints: [...new Set([...item.seen_fingerprints, ...keys])],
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
      // An unclear result clears the re-review scope, so the next review is full.
      const full: Partial<WorkItem> = { rereview_files: undefined };
      const p = parse("fixer-result", event.result, item);
      if ("wrongItem" in p) return wrongItem(p.wrongItem);
      if ("ambiguous" in p) {
        return ambiguous(item, config, p.ambiguous, () => ({ to: "checks", note: p.ambiguous, patch: full }));
      }
      if (p.value.round !== item.fix_rounds) {
        const detail = `fixer reported round ${p.value.round}, expected ${item.fix_rounds}`;
        return ambiguous(item, config, detail, () => ({ to: "checks", note: detail, patch: full }));
      }
      const files = [...new Set(p.value.changed_files)].sort();
      const known = p.value.outcomes.filter((o) => o.known_fix_ref !== undefined);
      const note = known.length
        ? `known fix(es): ${known.map((o) => `${o.finding_id}=${o.known_fix_ref} (${o.known_fix_match})`).join(", ")}`
        : undefined;
      return { to: "checks", ...(note ? { note } : {}), patch: files.length ? { rereview_files: files } : full };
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
  }
}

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
  const accepted = allowedFrom === "any-open" ? !isTerminal(item.state) : allowedFrom.includes(item.state);
  if (!accepted) return { ok: false, error: `event ${event.type} not allowed in state ${item.state}` };

  const d = decide(item, event, config);
  if ("reject" in d) return { ok: false, error: d.reject };

  const to: WorkState = "block" in d ? "blocked" : d.to;
  if (to !== item.state && !canTransition(item.state, to)) {
    return { ok: false, error: `transition ${item.state} → ${to} not allowed` };
  }

  const note = "block" in d
    ? [`${d.block}: ${d.detail}`, d.notify ? undefined : "no issue raised (escalation off)", d.warning && `warning: ${d.warning}`]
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
    next.blocked = {
      reason: d.block,
      detail: d.detail,
      from: item.state,
      notify: d.notify,
      ...(d.security ? { security: true as const } : {}),
    };
  }
  return { ok: true, item: next };
}
