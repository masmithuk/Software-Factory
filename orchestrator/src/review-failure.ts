// Saying why a review failed or was stopped (#164). The PR comment and the usage record are public, and neither an
// error's text nor the model's reply is trusted, so everything here is built from a fixed list of reasons, a status
// code, token counts and ids.
import { FAILURE_REASONS, type FailureReason, type UsageEntry, type WorkItemId } from "./contracts.js";
import type { Failure } from "./limits.js";

/** The reason in a failure file. Anything missing, unreadable or not on the list is `unknown`; nothing else is kept. */
export function readFailure(text: string | undefined): Failure {
  let data: unknown;
  try {
    data = JSON.parse(text ?? "");
  } catch {
    return { reason: "unknown" };
  }
  const { reason, http_status: status } = (typeof data === "object" && data !== null ? data : {}) as { reason?: unknown; http_status?: unknown };
  return {
    reason: (FAILURE_REASONS as readonly unknown[]).includes(reason) ? (reason as FailureReason) : "unknown",
    ...(Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599 ? { http_status: status as number } : {}),
  };
}

const AGAIN = "Then add the `factory:review` label to try again.";
const REASONS: Readonly<Record<FailureReason, { why: string; next: string }>> = {
  "cap-hit": { why: "Cost cap reached for this ticket (`caps.max_tokens_per_task`)", next: "A person needs to decide what happens next: split the ticket, or raise the cap in a reviewed PR." },
  "usage-unreadable": { why: "The ticket's usage records could not be read, so its cap could not be checked", next: `Look for an edited or damaged factory comment; the workflow log names it. ${AGAIN}` },
  "too-large": { why: "The diff is too large to review", next: "Split the PR." },
  "token-missing": { why: "The `CLAUDE_CODE_OAUTH_TOKEN` secret is not set", next: `Run \`claude setup-token\` and add the result as a repo secret. ${AGAIN}` },
  "token-rejected": { why: "The Claude token was rejected", next: `It may have expired or been revoked. Run \`claude setup-token\` and replace the \`CLAUDE_CODE_OAUTH_TOKEN\` secret. ${AGAIN}` },
  "usage-limit": { why: "The Claude plan's usage limit was reached", next: `Wait for it to reset. ${AGAIN}` },
  credit: { why: "API credit, or a spend limit, has run out", next: `Add credit or raise the limit. ${AGAIN}` },
  "api-busy": { why: "The Claude API was busy", next: `Wait a while. ${AGAIN}` },
  "timed-out": { why: "The review took too long and was stopped", next: `Splitting the PR may help. ${AGAIN}` },
  "reply-unreadable": { why: "The reviewer's reply didn't match the contract", next: "Add the `factory:review` label to try again." },
  unknown: { why: "The error is not one the factory recognises", next: `Look at the workflow log. ${AGAIN}` },
};

/** The reason in one line, e.g. "The Claude token was rejected (HTTP 401)". */
export function describeFailure(f: Failure): string {
  return `${REASONS[f.reason].why}${f.http_status === undefined ? "" : ` (HTTP ${f.http_status})`}`;
}

export interface FailureReport {
  failure: Failure;
  work_item: WorkItemId;
  /** Why the one repair of its reply didn't finish, if that was tried and failed. */
  repair?: Failure;
  /** Whether a model was called at all. */
  called: boolean;
  /** Tokens this run used that count towards the cap. Unset if its reply didn't say. */
  run?: number;
  /** The ticket's total, this run included. Unset if its records can't be read. */
  total?: number;
  /** Unset if the config can't be read. */
  cap?: number;
}

const n = (x: number): string => x.toLocaleString("en-GB");

/** The reason, what to do and the numbers. */
export function renderFailure(r: FailureReport): string {
  return [
    `- **Why:** ${describeFailure(r.failure)}.`,
    // A repair that was rejected is already explained by its errors.
    ...(r.repair && r.repair.reason !== "reply-unreadable" ? [`- **Repair:** the one repair did not finish. ${describeFailure(r.repair)}.`] : []),
    `- **This run:** ${r.run === undefined ? "its token count is not known" : `${n(r.run)} tokens`}.`,
    `- **${r.work_item} so far:** ${r.total === undefined ? "its total could not be read" : `${n(r.total)} tokens`}. Its cap ${r.cap === undefined ? "could not be read" : `is ${n(r.cap)}`}.`,
    `- **What to do:** ${REASONS[r.failure.reason].next}`,
    "",
    "Treat this PR as unreviewed.",
    "",
  ].join("\n");
}

/** The whole PR comment, for a failure nothing has been written about yet. */
export function failureComment(r: FailureReport): string {
  return [`## Factory review: ${r.called ? "failed" : "not run"}`, "", renderFailure(r)].join("\n");
}

/** The record of a review that was asked for and refused before any model call. Adds 0 to the cap. */
export function stoppedEntry(work_item: WorkItemId, stage: UsageEntry["stage"], f: Failure, now: Date): UsageEntry {
  return { timestamp: now.toISOString(), work_item, stage, task: stage, model: "none", tokens: { input: 0, output: 0 }, outcome: "stopped", ...f };
}
