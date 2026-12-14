// Escalation issues (#12, design §7, ADR 0007).
// Turns a blocked work item into a `factory:blocked` GitHub issue: what was
// attempted, evidence, what is needed, options. Escalating never throws and
// never changes work-item state, so the factory moves on whatever happens.
//
// Data-guard rule: an issue may say what kind of data matched, where (path and
// line), how many matches and when. It never includes a matched value, nor any
// free text that could hold one (the guard's detail, history notes). Details
// stay in the local, uncommitted `.factory/data-guard.log`.
import type { BlockReason, HistoryEntry, WorkItem } from "./state.js";
import type { StateStore } from "./store.js";

export const BLOCKED_LABEL = "factory:blocked";
export const DATA_GUARD_LOG = ".factory/data-guard.log";

/** Most recent history entries shown in an issue (cost and readability, §11). */
export const MAX_HISTORY_ROWS = 10;
const MAX_TEXT = 300;

/** One data-guard finding, as the hook logs it. Never carries the matched value. */
export interface DataGuardFinding {
  type: string;
  /** 1-based line; 0 = whole file. */
  line: number;
}

/** Value-free evidence from a data-guard log entry (see the data-guard hook's `LogEntry`). */
export interface DataGuardEvidence {
  ts: string;
  path?: string;
  findings: DataGuardFinding[];
}

export interface EscalationOptions {
  /** Data-guard only: structured, value-free evidence from the guard's log entry. */
  dataGuard?: DataGuardEvidence;
  /**
   * Also save the blocked item here first, so a CI resume can find it (#98). Local runs pass the
   * issue-comment store; the outcome is reported in `state`, and a failure never stops the escalation.
   */
  pushState?: StateStore;
}

export interface EscalationIssue {
  title: string;
  body: string;
  labels: string[];
  /** Hidden marker in the body, so callers can spot an issue already raised. */
  marker: string;
}

export interface IssueTracker {
  createIssue(issue: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }>;
}

/** Whether the blocked item's state was pushed to `pushState` (absent when none was given). */
export type StatePushResult = { status: "saved"; store: string } | { status: "failed"; error: string };

export type EscalateResult = (
  | { status: "created"; number: number; url: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string }
) & { state?: StatePushResult };

interface Guide {
  summary: (item: WorkItem) => string;
  needed: string;
  options: string[];
}

const GUIDES: Readonly<Record<BlockReason, Guide>> = {
  "fix-round-cap": {
    summary: (i) => `${i.fix_rounds} fix rounds without green`,
    needed: "A person to look at why the fixes are not converging and decide how to proceed.",
    options: [
      "Fix it by hand on the branch, then restart the item.",
      "Split or clarify the ticket so the change is smaller, then restart.",
      "Raise `escalation.max_fix_rounds` for this repo if the cap is too tight.",
      "Close the PR and the ticket if the change is no longer wanted.",
    ],
  },
  "repeat-fingerprint": {
    summary: () => "same problem came back in this PR",
    needed: "A person to confirm the root cause; the fixer keeps reintroducing the same issue.",
    options: [
      "Fix the root cause by hand, then restart the item.",
      "Add or update a knowledge entry so future fixes avoid this pattern.",
      "If the finding is a false positive, record that and restart the item.",
    ],
  },
  "data-guard": {
    summary: () => "live-data guard tripped",
    needed:
      `A person to check the flagged location locally (see \`${DATA_GUARD_LOG}\`, never committed) ` +
      "and confirm whether the data is real.",
    options: [
      "Replace the data with synthetic values (or move it into a `.synthetic` folder), then restart.",
      "If the data is synthetic but looks real, clear it via a reviewed PR to `.factory/data-clearance.yml`.",
      "If real data was exposed, treat it as a data incident and follow your organisation's process.",
    ],
  },
  "ambiguous-result": {
    summary: () => "ambiguous check or agent result",
    needed: "A person to decide what the result means; the orchestrator will not guess.",
    options: [
      "Re-run the check or agent and restart the item if the result is now clear.",
      "Fix the check or agent output so it matches its contract.",
      "Set `escalation.on_ambiguous_result: false` to treat these as failures instead.",
    ],
  },
  "cost-cap": {
    summary: () => "cost cap hit",
    needed: "A person to decide whether the work is worth more spend.",
    options: [
      "Split the ticket into smaller pieces, then restart.",
      "Raise `caps.max_tokens_per_task` for this repo.",
      "Finish the work by hand.",
    ],
  },
  "high-risk": {
    summary: () => "high-risk change needs a human owner",
    needed: "A named human owner to review and take responsibility for this high-risk change (Lite, §5.6).",
    options: [
      "Review the PR yourself and merge if satisfied.",
      "Request changes on the PR and restart the item.",
      "Reassign to someone who owns this area.",
    ],
  },
  "no-acceptance-criteria": {
    summary: () => "ticket has no acceptance criteria",
    needed: "Acceptance criteria (a **Done when:** line) on the ticket.",
    options: ["Add acceptance criteria to the ticket, then restart.", "Close the ticket if it is not ready."],
  },
  "wrong-work-item": {
    summary: () => "result for the wrong work item",
    needed: "A person to check for a mix-up or an injection attempt before anything else runs on this item.",
    options: [
      "Investigate where the mismatched result came from.",
      "Restart the item once the cause is understood.",
    ],
  },
  "unresolved-finding": {
    summary: () => "fixer did not fix a blocking finding",
    needed:
      "A person to decide on a blocking review finding the fixer disputed, deferred or skipped. " +
      "The fixer can't overrule the reviewer.",
    options: [
      "If the finding is right, fix it by hand or resume the item to `fixing`.",
      "If the finding is wrong, record why on this issue and resume the item to `checks` for a fresh review.",
      "Split the deferred work into its own ticket, then resume.",
    ],
  },
  "unreported-change": {
    summary: () => "fix commit changed files the fixer did not report",
    needed:
      "A person to check the fix commit: it changed files the fixer did not list, so they would have escaped " +
      "re-review. Treat it as a possible injection until understood.",
    options: [
      "Inspect the commit's full diff, especially the unreported files.",
      "Revert the unexpected changes, then resume the item to `checks`.",
      "If the changes are fine, resume the item to `checks`; the next review covers the whole change.",
    ],
  },
  manual: {
    summary: () => "escalated by an agent",
    needed: "A person to read the agent's note and decide.",
    options: ["Answer the question on this issue, then restart the item.", "Close the ticket if it is not wanted."],
  },
};

/** Marker line placed at the top of every escalation issue body. */
export function escalationMarker(item: WorkItem): string {
  return `<!-- factory:escalation work-item=${item.id} reason=${item.blocked?.reason ?? "none"} -->`;
}

/** One line of plain text: no newlines or control characters, capped length. */
function text(s: string, max = MAX_TEXT): string {
  const flat = s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Safe inside a Markdown table cell. */
function cell(s: string): string {
  return text(s).replace(/\|/g, "\\|");
}

/** Safe inside inline code. */
function code(s: string): string {
  return `\`${text(s).replace(/`/g, "'")}\``;
}

/** Detector type names are short slugs; anything else could be a smuggled value. */
function findingType(t: string): string {
  return /^[a-z][a-z0-9-]{0,39}$/.test(t) ? t : "unrecognised-type";
}

function isoTime(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toISOString();
}

function isDataGuardNote(note: string): boolean {
  return note.startsWith("data-guard:");
}

function historyTable(entries: HistoryEntry[], withNotes: boolean): string[] {
  if (!entries.length) return ["_No history recorded._"];
  const shown = entries.slice(-MAX_HISTORY_ROWS);
  const lines = [
    ...(shown.length < entries.length ? [`_Last ${shown.length} of ${entries.length} steps._`, ""] : []),
    withNotes ? "| When | Event | Move | Note |" : "| When | Event | Move |",
    withNotes ? "|---|---|---|---|" : "|---|---|---|",
  ];
  for (const e of shown) {
    const row = [cell(e.at), cell(e.event), cell(`${e.from} → ${e.to}`)];
    // Items saved before #73 may still hold a data-guard detail in the note: never show it.
    if (withNotes) row.push(!e.note ? "" : isDataGuardNote(e.note) ? "_withheld (data guard)_" : cell(e.note));
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines;
}

function dataGuardEvidence(ev: DataGuardEvidence | undefined): string[] {
  const out: string[] = [];
  if (ev) {
    const where = ev.path ? code(ev.path) : "tool input or output";
    out.push(`- Where: ${where}`);
    out.push(`- When: ${isoTime(ev.ts)}`);
    out.push(`- Matches: ${ev.findings.length}`);
    for (const f of ev.findings) {
      const line = Number.isInteger(f.line) && f.line > 0 ? `line ${f.line}` : "whole file";
      out.push(`  - ${findingType(f.type)} (${line})`);
    }
  } else {
    out.push("- Structured evidence not supplied.");
  }
  out.push(
    `- Matched values are never included here. Details: \`${DATA_GUARD_LOG}\` on the machine that ran the agent ` +
      "(local only, never committed).",
  );
  return out;
}

/**
 * Build the issue for a blocked work item, or `undefined` when no issue is due
 * (item not blocked, or escalation turned off for this trigger).
 */
export function buildEscalationIssue(item: WorkItem, opts: EscalationOptions = {}): EscalationIssue | undefined {
  const b = item.blocked;
  if (item.state !== "blocked" || !b || !b.notify) return undefined;

  const guide = GUIDES[b.reason];
  const isDataGuard = b.reason === "data-guard";
  const summary = guide.summary(item);
  const marker = escalationMarker(item);

  const attempted = [
    `- Stopped in \`${b.from}\` after ${item.fix_rounds} fix round(s).`,
    ...(item.risk_tier ? [`- Risk tier: ${item.risk_tier}`] : []),
    "",
    ...historyTable(item.history, !isDataGuard),
    ...(isDataGuard ? ["", "_History notes withheld for data-guard escalations._"] : []),
  ];

  const evidence = [
    `- Reason: \`${b.reason}\``,
    ...(b.security ? ["- **Security:** possible mix-up or injection attempt. Treat as a security event."] : []),
    ...(isDataGuard
      ? dataGuardEvidence(opts.dataGuard)
      : [
          `- Detail: ${text(b.detail)}`,
          ...(b.reason === "repeat-fingerprint" && item.seen_fingerprints.length
            ? [`- Fingerprints seen in this PR: ${item.seen_fingerprints.map((k) => code(k)).join(", ")}`]
            : []),
        ]),
  ];

  const body = [
    marker,
    `Work item ${item.id} is blocked: ${summary}. The factory has moved on to other work.`,
    "",
    "## What was attempted",
    ...attempted,
    "",
    "## Evidence",
    ...evidence,
    "",
    "## What is needed",
    guide.needed,
    "",
    "## Options",
    ...guide.options.map((o, i) => `${i + 1}. ${o}`),
    "",
  ].join("\n");

  return { title: `${item.id} blocked: ${summary}`, body, labels: [BLOCKED_LABEL], marker };
}

/** Raise the escalation issue if one is due. Never throws: the factory moves on. */
export async function escalate(
  item: WorkItem,
  tracker: IssueTracker,
  opts: EscalationOptions = {},
): Promise<EscalateResult> {
  // Push state before raising the issue, so it is there by the time a person acts on it (#98).
  let state: StatePushResult | undefined;
  if (opts.pushState && item.state === "blocked") {
    try {
      await opts.pushState.save(item);
      state = { status: "saved", store: opts.pushState.kind };
    } catch (e) {
      state = { status: "failed", error: (e as Error).message };
    }
  }
  const withState = <T extends object>(r: T): T & { state?: StatePushResult } => (state ? { ...r, state } : r);

  let issue: EscalationIssue | undefined;
  try {
    issue = buildEscalationIssue(item, opts);
  } catch (e) {
    return withState({ status: "failed", error: `could not build issue: ${(e as Error).message}` });
  }
  if (!issue) {
    const reason = item.state !== "blocked" ? "item not blocked" : "escalation off for this trigger";
    return withState({ status: "skipped", reason });
  }
  try {
    const { number, url } = await tracker.createIssue({ title: issue.title, body: issue.body, labels: issue.labels });
    return withState({ status: "created", number, url });
  } catch (e) {
    return withState({ status: "failed", error: (e as Error).message });
  }
}

export interface GitHubTrackerOptions {
  owner: string;
  repo: string;
  /** Supplied at runtime (e.g. from the Actions token). Never stored or logged. */
  token: string;
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
}

/** `IssueTracker` backed by the GitHub REST API (`POST /repos/{owner}/{repo}/issues`). */
export function githubIssueTracker(o: GitHubTrackerOptions): IssueTracker {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = (o.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
  const url = `${base}/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.repo)}/issues`;
  return {
    async createIssue(issue) {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${o.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(issue),
      });
      if (!res.ok) throw new Error(`GitHub issue create failed: HTTP ${res.status}`);
      const data = (await res.json()) as { number?: unknown; html_url?: unknown };
      if (typeof data.number !== "number" || typeof data.html_url !== "string") {
        throw new Error("GitHub issue create: unexpected response");
      }
      return { number: data.number, url: data.html_url };
    },
  };
}
