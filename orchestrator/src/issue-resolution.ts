// Turn a human action on a `factory:blocked` issue into resume or abandon (#58).
// Design §4, §7; ADR 0002, ADR 0007. Builds on #32 (state.ts) and #12 (escalation.ts).
//
// The GitHub `issues` event payload is untrusted input. This module decides, by rule:
//   - ignore:  not an action we act on (another label, closed as completed, not a factory issue)
//   - reject:  an action we act on, but by someone who may not (bot, factory token, no write access)
//              or in a shape we won't guess at (two resume labels, no work-item marker)
//   - resume / abandon: a work-item event for the orchestrator to apply
// Only humans with write (or admin) access may resolve. Rejections are explained so the workflow can
// log them and comment on the issue. Applying the event is still `transition` in state.ts.
import type { FactoryConfig } from "./config.js";
import type { WorkItemId } from "./contracts.js";
import { BLOCKED_LABEL } from "./escalation.js";
import { transition, type ResumeTarget, type WorkEvent, type WorkItem } from "./state.js";
import { fileStateStore, type StateStore } from "./store.js";

export const RESUME_LABELS: Readonly<Record<string, ResumeTarget>> = {
  "factory:resume-building": "building",
  "factory:resume-fixing": "fixing",
  "factory:resume-checks": "checks",
};
export const RESET_COUNTERS_LABEL = "factory:reset-counters";

/** Repo permission levels (GitHub `permission` field) allowed to resolve a blocked item. */
export const RESOLVER_PERMISSIONS = ["admin", "write"] as const;

/** The parts of a GitHub `issues` event we read. Everything is optional: it is untrusted. */
export interface IssuesEvent {
  action?: string;
  label?: { name?: string };
  sender?: { login?: string; type?: string };
  issue?: {
    number?: number;
    body?: string | null;
    state_reason?: string | null;
    labels?: ({ name?: string } | string)[];
    pull_request?: unknown;
  };
}

export interface ResolveOptions {
  /** Logins the factory itself acts as (e.g. its bot or token account). Always rejected. */
  factoryLogins?: readonly string[];
}

/** Who may act: from `GET /repos/{owner}/{repo}/collaborators/{login}/permission`. */
export type PermissionLookup = (login: string) => Promise<string>;

export type IssueAction =
  | { kind: "resume"; to: ResumeTarget; fix_rounds: "reset" | "keep"; label: string }
  | { kind: "abandon" };

/** What the event asks for, before the actor's permission is checked. */
export type Intent =
  | { outcome: "ignore"; why: string }
  | { outcome: "reject"; why: string; issue?: number; actor?: string }
  | { outcome: "act"; issue: number; work_item: WorkItemId; actor: string; action: IssueAction };

export type Decision =
  | { outcome: "ignore"; why: string }
  | { outcome: "reject"; why: string; issue?: number; actor?: string }
  | { outcome: "resolve"; issue: number; work_item: WorkItemId; actor: string; event: Extract<WorkEvent, { type: "resume" | "abandon" }> };

const MARKER = /^<!-- factory:escalation work-item=(#[0-9]{1,9}) /m;

function labelNames(issue: IssuesEvent["issue"]): string[] {
  return (issue?.labels ?? [])
    .map((l) => (typeof l === "string" ? l : l?.name))
    .filter((n): n is string => typeof n === "string");
}

/** Work item named by the escalation marker (#12) in the issue body. */
export function workItemFromIssueBody(body: string | null | undefined): WorkItemId | undefined {
  const m = typeof body === "string" ? MARKER.exec(body) : null;
  return m ? (m[1] as WorkItemId) : undefined;
}

/** A bot, `github-actions[bot]`, or the factory's own account. */
export function isAutomatedActor(sender: IssuesEvent["sender"], opts: ResolveOptions = {}): boolean {
  const login = sender?.login ?? "";
  if (sender?.type !== "User") return true;
  if (/\[bot\]$/i.test(login)) return true;
  return (opts.factoryLogins ?? []).some((f) => f.trim() && f.trim().toLowerCase() === login.toLowerCase());
}

/**
 * Why this account may not act on the factory's behalf, or undefined if it may: a person, not the factory,
 * with write access. A failed lookup refuses (fails closed). Shared by resume/abandon and `factory:resume` (#138).
 */
export async function refuseActor(sender: IssuesEvent["sender"], lookup: PermissionLookup, opts: ResolveOptions = {}, what = "resolve a blocked item"): Promise<string | undefined> {
  const actor = sender?.login ?? "";
  if (!actor) return "event has no sender";
  if (isAutomatedActor(sender, opts)) return `${actor} is a bot or the factory's own account; only a person can ${what}`;
  let permission: string;
  try {
    permission = await lookup(actor);
  } catch (err) {
    return `could not check ${actor}'s permission: ${(err as Error).message}`;
  }
  if (!(RESOLVER_PERMISSIONS as readonly string[]).includes(permission)) {
    return `${actor} has ${permission || "no"} access; write access is needed to ${what}`;
  }
  return undefined;
}

/** Read the event: what action, on which work item, by whom. No network. */
export function readIssueEvent(e: IssuesEvent, opts: ResolveOptions = {}): Intent {
  const issue = e.issue;
  if (!issue || typeof issue.number !== "number") return { outcome: "ignore", why: "no issue in event" };
  if (issue.pull_request !== undefined) return { outcome: "ignore", why: "event is for a pull request" };
  const labels = labelNames(issue);

  let action: IssueAction;
  if (e.action === "labeled") {
    const name = e.label?.name ?? "";
    const target = RESUME_LABELS[name];
    if (!target) return { outcome: "ignore", why: `label ${name || "(none)"} is not a resume label` };
    if (!labels.includes(BLOCKED_LABEL)) return { outcome: "ignore", why: `issue is not labelled ${BLOCKED_LABEL}` };
    action = { kind: "resume", to: target, fix_rounds: labels.includes(RESET_COUNTERS_LABEL) ? "reset" : "keep", label: name };
  } else if (e.action === "closed") {
    if (!labels.includes(BLOCKED_LABEL)) return { outcome: "ignore", why: `issue is not labelled ${BLOCKED_LABEL}` };
    if (issue.state_reason !== "not_planned") {
      return { outcome: "ignore", why: `closed as ${issue.state_reason ?? "unknown"}; only "not planned" abandons` };
    }
    action = { kind: "abandon" };
  } else {
    return { outcome: "ignore", why: `action ${e.action ?? "(none)"} is not handled` };
  }

  const actor = e.sender?.login ?? "";
  const base = { issue: issue.number, ...(actor ? { actor } : {}) };
  if (!actor) return { outcome: "reject", why: "event has no sender", ...base };
  if (isAutomatedActor(e.sender, opts)) {
    return { outcome: "reject", why: `${actor} is a bot or the factory's own account; only a person can resolve a blocked item`, ...base };
  }
  const workItem = workItemFromIssueBody(issue.body);
  if (!workItem) return { outcome: "reject", why: "issue has no factory escalation marker naming a work item", ...base };
  if (action.kind === "resume") {
    const present = labels.filter((l) => l in RESUME_LABELS);
    if (present.length > 1) {
      return { outcome: "reject", why: `more than one resume label (${present.join(", ")}); keep exactly one`, ...base };
    }
  }
  return { outcome: "act", issue: issue.number, work_item: workItem, actor, action };
}

/**
 * Decide what a GitHub `issues` event means for the factory. Checks the actor's repo
 * permission through `lookup` only when the event is otherwise actionable.
 * A failed lookup rejects (fails closed).
 */
export async function decideIssueEvent(e: IssuesEvent, lookup: PermissionLookup, opts: ResolveOptions = {}): Promise<Decision> {
  const intent = readIssueEvent(e, opts);
  if (intent.outcome !== "act") return intent;
  const { issue, work_item, actor, action } = intent;

  const refused = await refuseActor(e.sender, lookup, opts);
  if (refused) return { outcome: "reject", why: refused, issue, actor };

  const resolution = { by: { kind: "human" as const, login: actor } };
  const event: Extract<WorkEvent, { type: "resume" | "abandon" }> =
    action.kind === "abandon"
      ? { type: "abandon", resolution: { ...resolution, via: "issue-close", reason: `closed as not planned on issue #${issue}` } }
      : {
          type: "resume",
          to: action.to,
          fix_rounds: action.fix_rounds,
          resolution: { ...resolution, via: "label", reason: `label ${action.label} on issue #${issue}` },
        };
  return { outcome: "resolve", issue, work_item, actor, event };
}

export interface GitHubPermissionOptions {
  owner: string;
  repo: string;
  /** Supplied at runtime (the Actions token). Never stored or logged. */
  token: string;
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
}

/** `PermissionLookup` backed by the GitHub REST API. */
export function githubPermissionLookup(o: GitHubPermissionOptions): PermissionLookup {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = (o.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
  return async (login) => {
    const url = `${base}/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.repo)}/collaborators/${encodeURIComponent(login)}/permission`;
    const res = await doFetch(url, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${o.token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    // 404: not a collaborator at all.
    if (res.status === 404) return "none";
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { permission?: unknown };
    if (typeof data.permission !== "string") throw new Error("unexpected response");
    return data.permission;
  };
}

/** Comment posted on the issue for a rejected action. Plain text only; no payload text is echoed except the login. */
export function rejectionComment(d: Extract<Decision, { outcome: "reject" }>): string {
  return [
    "<!-- factory:resolution-rejected -->",
    "**Factory: action not applied.** The work item stays blocked.",
    "",
    `- Why: ${d.why.replace(/[\u0000-\u001f\u007f]+/g, " ")}`,
    "- To resume, a person with write access adds one of " +
      Object.keys(RESUME_LABELS).map((l) => `\`${l}\``).join(", ") +
      ` (add \`${RESET_COUNTERS_LABEL}\` first to reset the fix-round counter).`,
    "- To abandon, a person with write access closes this issue as **not planned**.",
    "",
  ].join("\n");
}

/** Comment posted on the issue once the orchestrator has applied the resolution. */
export function appliedComment(item: WorkItem, actor: string): string {
  const r = item.resolutions?.at(-1);
  const what = item.state === "abandoned" ? "abandoned" : `resumed to \`${item.state}\` (fix rounds ${r?.fix_rounds ?? "keep"})`;
  return [
    "<!-- factory:resolution-applied -->",
    `**Factory:** work item ${item.id} ${what} by @${actor} at ${r?.at ?? "unknown time"}.`,
    "Recorded in the item history and provenance record.",
    "",
  ].join("\n");
}

/** What the workflow should do on the issue after the orchestrator has run. */
export type ApplyResult =
  | { outcome: "ignored"; why: string }
  | { outcome: "rejected"; why: string; issue?: number; work_item?: WorkItemId; actor?: string; comment: string }
  | {
      outcome: "applied";
      issue: number;
      work_item: WorkItemId;
      actor: string;
      action: "resume" | "abandon";
      state: WorkItem["state"];
      comment: string;
      /** Labels to take off the issue (trigger labels, and `factory:blocked` once resumed). */
      remove_labels: string[];
      /** Resume only: close the issue as completed, since the item is no longer blocked. */
      close: boolean;
      dry_run: boolean;
    };

export interface ApplyDeps extends ResolveOptions {
  lookup: PermissionLookup;
  /** Where the work item lives: the issue-comment store in CI (#98). */
  store?: StateStore;
  /** Shorthand for a file store in this folder (local runs and tests). Ignored when `store` is given. */
  stateDir?: string;
  config: FactoryConfig;
  now?: Date;
  /** Decide and transition, but don't save. */
  dryRun?: boolean;
}

function rejected(d: { why: string; issue?: number; actor?: string }, workItem?: WorkItemId): ApplyResult {
  const r = { outcome: "reject" as const, why: d.why, ...(d.issue !== undefined ? { issue: d.issue } : {}), ...(d.actor ? { actor: d.actor } : {}) };
  return { ...r, outcome: "rejected", ...(workItem ? { work_item: workItem } : {}), comment: rejectionComment(r) };
}

/**
 * The orchestrator's handler for a `factory:blocked` issue event: decide, then apply the
 * resume or abandon to the stored work item through `transition` (the only state writer).
 */
export async function applyIssueEvent(e: IssuesEvent, deps: ApplyDeps): Promise<ApplyResult> {
  const d = await decideIssueEvent(e, deps.lookup, deps);
  if (d.outcome === "ignore") return { outcome: "ignored", why: d.why };
  if (d.outcome === "reject") return rejected(d);

  const store = deps.store ?? (deps.stateDir !== undefined ? fileStateStore(deps.stateDir) : undefined);
  if (!store) throw new Error("applyIssueEvent needs a state store");
  let item: WorkItem | undefined;
  try {
    item = await store.load(d.work_item);
  } catch (err) {
    // Untrusted or malformed state is never guessed at: the item stays as it is (#98).
    return rejected({ ...d, why: `stored state for work item ${d.work_item} can't be used: ${(err as Error).message}` }, d.work_item);
  }
  if (!item) return rejected({ ...d, why: `no stored state for work item ${d.work_item}` }, d.work_item);
  const r = transition(item, d.event, deps.config, deps.now ?? new Date());
  if (!r.ok) return rejected({ ...d, why: r.error }, d.work_item);
  if (!deps.dryRun) await store.save(r.item);

  const resumed = d.event.type === "resume";
  const remove = resumed
    ? [...Object.keys(RESUME_LABELS), RESET_COUNTERS_LABEL, BLOCKED_LABEL].filter((l) => labelNames(e.issue).includes(l))
    : [];
  return {
    outcome: "applied",
    issue: d.issue,
    work_item: d.work_item,
    actor: d.actor,
    action: d.event.type,
    state: r.item.state,
    comment: appliedComment(r.item, d.actor),
    remove_labels: remove,
    close: resumed,
    dry_run: deps.dryRun === true,
  };
}
