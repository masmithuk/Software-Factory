// CI review (#20). Design §3 (Lite: agents in CI only for high-tier PRs (#148) or on `factory:review`), §5 step 6, §11.
// Pure helpers behind `bin/review.ts`: turn a PR into the author-blind reviewer prompt, and turn the
// reviewer's reply into a findings summary for the PR. Spends no tokens and changes no work-item state;
// the workflow calls the model, and the gate in state.ts still owns what happens next.
import type { FactoryConfig } from "./config.js";
import type { ReviewerFindings, RiskResult, RiskTier, Severity, WorkItemId } from "./contracts.js";
import { buildReviewBrief, checkReviewerOutput, CHECKLISTS, renderReviewPrompt, type ReviewBrief } from "./review.js";
import { checkRepair, countFindings } from "./review-repair.js";
import { computeRisk, SCAN_SUPPRESSION, type ChangedFile, type ScanSuppression } from "./risk.js";
import { transition, type BlockReason, type WorkState } from "./state.js";
import type { StateStore } from "./store.js";

/** The label that asks for one agent review of a PR in Lite CI. */
export const REVIEW_LABEL = "factory:review";

/** Max validation errors shown on the PR. */
const MAX_ERRORS = 10;

/** Parses `git diff --numstat` output. Binary files (`-\t-`) count as 0 lines. Renames use the new path. */
export function parseNumstat(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line.trimEnd());
    if (!m) continue;
    const lines = (m[1] === "-" ? 0 : Number(m[1])) + (m[2] === "-" ? 0 : Number(m[2]));
    files.push({ path: renamedTo(m[3]!), changed_lines: lines });
  }
  return files;
}

/** Scanner suppression comments on lines a unified diff adds, by file (ADR 0015). */
export function addedScanSuppressions(diff: string): ScanSuppression[] {
  const found: ScanSuppression[] = [];
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    const header = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (header) {
      file = header[1] === "/dev/null" ? undefined : header[1];
      continue;
    }
    if (!file || !line.startsWith("+")) continue;
    const m = SCAN_SUPPRESSION.exec(line);
    if (m) found.push({ path: file, marker: m[1]! });
  }
  return found;
}

/** `a/{x => y}/b` → `a/y/b`; `x => y` → `y`. */
function renamedTo(path: string): string {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(path);
  if (braced) return `${braced[1]}${braced[3]}${braced[4]}`.replace(/\/\//g, "/");
  const plain = / => (.+)$/.exec(path);
  return plain ? plain[1]! : path;
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

/** Package names in `after` that are not in `before` (either may be missing or unparsable → treated as empty). */
export function addedDependencies(before: string | undefined, after: string | undefined): string[] {
  const names = (text: string | undefined): Set<string> => {
    const out = new Set<string>();
    if (!text) return out;
    let pkg: unknown;
    try {
      pkg = JSON.parse(text);
    } catch {
      return out;
    }
    if (typeof pkg !== "object" || pkg === null) return out;
    for (const field of DEP_FIELDS) {
      const deps = (pkg as Record<string, unknown>)[field];
      if (deps && typeof deps === "object") for (const name of Object.keys(deps)) out.add(name);
    }
    return out;
  };
  const old = names(before);
  return [...names(after)].filter((n) => !old.has(n)).sort();
}

export interface PrepareInput {
  work_item: WorkItemId;
  /** `git diff --no-color <base>...HEAD` */
  diff: string;
  /** `git diff --numstat <base>...HEAD` */
  numstat: string;
  added_dependencies?: string[];
  config: FactoryConfig;
  /** Returns the text of one checklist file from the review skill's `checklists/` folder. */
  readChecklist: (file: string) => string;
}

export interface PreparedReview {
  risk: RiskResult;
  brief: ReviewBrief;
  /** User prompt for the reviewer: exactly `renderReviewPrompt` (no plan, ticket or commit messages). */
  prompt: string;
}

/** Computes the tier deterministically (§6), then builds the reviewer prompt with that tier's checklist. */
export function prepareCiReview(input: PrepareInput): PreparedReview {
  const suppressions = addedScanSuppressions(input.diff);
  const risk = computeRisk(
    {
      work_item: input.work_item,
      files: parseNumstat(input.numstat),
      ...(input.added_dependencies?.length ? { added_dependencies: input.added_dependencies } : {}),
      ...(suppressions.length ? { scan_suppressions: suppressions } : {}),
    },
    input.config,
  );
  const brief = buildReviewBrief({ work_item: input.work_item, risk_tier: risk.tier, diff: input.diff });
  const checklist = CHECKLISTS[risk.tier].map((f) => input.readChecklist(f)).join("\n\n");
  return { risk, brief, prompt: renderReviewPrompt(brief, checklist) };
}

/** Strips YAML frontmatter from the reviewer agent file, leaving its instructions (the system prompt). */
export function agentInstructions(markdown: string): string {
  return markdown.replace(/^---\n[\s\S]*?\n---\n/, "").trim() + "\n";
}

/**
 * The reviewer's reply text. Accepts Claude Code's `--output-format json` envelope (`{ result }`)
 * or the raw reply. An envelope marked `is_error` is an error, never a review.
 */
export function replyText(raw: string): string {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (data && typeof data === "object" && !Array.isArray(data) && "result" in data && "type" in data) {
    const env = data as { result?: unknown; is_error?: unknown; subtype?: unknown };
    if (env.is_error === true) throw new Error(`reviewer run failed (${String(env.subtype ?? "error")})`);
    if (typeof env.result !== "string") throw new Error("reviewer run returned no result text");
    return env.result;
  }
  return raw;
}

// Anthropic API keys and OAuth tokens, and GitHub tokens. The reviewer can read files; its reply is posted on the PR,
// or kept as a file of the run if it is rejected (#164), so a reply that contains a credential is neither (fails closed).
const CREDENTIAL = /sk-ant-[A-Za-z0-9_-]{8,}|gh[opsur]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}/;

export type ReviewOutcome =
  | { ok: true; findings: ReviewerFindings; tier: RiskTier; blocking: number; needsHuman: boolean; markdown: string }
  | {
      ok: false;
      /** Safe to publish: never quotes the reply, an error or the PR (#164). */
      errors: string[];
      markdown: string;
      /** The reply, when a finished review was rejected. Unset for a failed run, or a reply holding a credential. */
      rejected?: {
        reply: string;
        /** What to tell the reviewer, if a repair may be tried: only the format was wrong, and this wasn't the repair. */
        repair?: string[];
      };
    };

export interface SummariseOptions {
  /** Raw first reply, when `raw` is its one repair (#164). */
  repairOf?: string;
  /** Where the workflow keeps rejected replies, for the PR comment. */
  savedAt?: string;
}

const SEVERITY_ORDER: readonly Severity[] = ["blocking", "major", "minor", "info"];
const RANK: Record<RiskTier, number> = { low: 0, medium: 1, high: 2 };

/**
 * Checks the reply against the contract and the brief, and writes the PR comment.
 * The tier shown is the higher of the computed tier and any the reviewer reports or suggests (ADR 0005).
 * Lite, high tier: the review is done but a human owner must check it (design §3, §5 step 6).
 */
export function summariseReview(raw: string, brief: ReviewBrief, computedTier: RiskTier, o: SummariseOptions = {}): ReviewOutcome {
  const saved = o.savedAt ? [`The reviewer's full rejected reply is kept in ${o.savedAt}.`, ""] : [];
  const fail = (errors: string[], rejected?: { reply: string; repair?: string[] }, count?: number): ReviewOutcome => ({
    ok: false,
    errors,
    ...(rejected ? { rejected } : {}),
    markdown: [
      "## Factory review: could not be read",
      "",
      `Work item ${brief.work_item}. The reviewer's reply was rejected, so this PR has **no agent review**. ` +
        "Treat it as unreviewed; re-add the `factory:review` label to try again.",
      "",
      ...errors.slice(0, MAX_ERRORS).map((e) => `- ${e}`),
      ...(errors.length > MAX_ERRORS ? [`- and ${errors.length - MAX_ERRORS} more`] : []),
      "",
      ...(rejected
        ? [count === undefined ? "How many findings the reply contained can't be read." : `The reply contained ${count} finding${count === 1 ? "" : "s"}.`, "", ...saved]
        : []),
    ].join("\n"),
  });

  if (CREDENTIAL.test(raw)) return fail(["reply contains what looks like an API credential; not posted"]);
  let text: string;
  try {
    text = replyText(raw);
  } catch {
    return fail(["the reviewer run ended in an error, so there is no reply to read"]);
  }
  const parsed = checkReviewerOutput(text, brief);
  if (o.repairOf !== undefined) {
    // Already accepted as text when it was first read. The count on the PR is the first reply's: the review's own.
    const first = replyText(o.repairOf);
    const before = checkReviewerOutput(first, brief);
    const wrong = parsed.ok ? checkRepair(first, parsed.value) : parsed.public_errors;
    if (wrong.length) {
      const errors = [...(before.ok ? [] : before.public_errors), ...wrong.map((e) => `after one repair: ${e}`)];
      return fail(errors, { reply: text }, countFindings(first));
    }
  }
  if (!parsed.ok) {
    return fail(parsed.public_errors, { reply: text, ...(parsed.kind === "format" ? { repair: parsed.errors } : {}) }, countFindings(text));
  }

  const f = parsed.value;
  let tier = computedTier;
  for (const t of [f.risk_tier, f.suggest_raise_tier]) if (t && RANK[t] > RANK[tier]) tier = t;
  const sorted = [...f.findings].sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity),
  );
  const blocking = sorted.filter((x) => x.severity === "blocking").length;
  const needsHuman = tier === "high";
  const counts = SEVERITY_ORDER.map((s) => `${sorted.filter((x) => x.severity === s).length} ${s}`).join(", ");
  const verdict = blocking
    ? `**${blocking} blocking finding${blocking === 1 ? "" : "s"}**: fix before merge.`
    : "No blocking findings.";

  const lines = [
    "## Factory review (Lite)",
    "",
    `Work item ${brief.work_item} · risk tier **${tier}**${tier !== computedTier ? ` (computed ${computedTier}, raised by reviewer)` : ""} · ` +
      `reviewer \`${f.reviewer}\` (${f.model}) · ${f.files_reviewed.length} file(s) reviewed`,
    "",
    `${verdict} ${counts}.`,
  ];
  if (o.repairOf !== undefined) {
    lines.push("", "The reviewer's first reply didn't match the contract. This is the same review, corrected once by the reviewer.", ...(saved.length ? [saved[0]!] : []));
  }
  if (needsHuman) lines.push("", "**High risk:** the agent review is done; the human owner must review this PR before merge.");
  if (sorted.length) {
    lines.push("", "| Severity | Where | Category | Finding |", "|---|---|---|---|");
    for (const x of sorted) {
      const msg = x.suggestion ? `${x.message} _Suggestion:_ ${x.suggestion}` : x.message;
      lines.push(`| ${x.severity} | \`${x.file}${x.line ? `:${x.line}` : ""}\` | ${x.category} | ${cell(msg)} |`);
    }
  }
  lines.push("", "_Re-add the `factory:review` label to review again. Each review uses tokens._", "");
  return { ok: true, findings: f, tier, blocking, needsHuman, markdown: lines.join("\n") };
}

/** One markdown table cell: no pipes or line breaks. */
function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

// ---- recording the review on the work item (#98) ----

export type RecordReviewResult =
  | { outcome: "recorded"; work_item: WorkItemId; state: WorkState; blocked?: { reason: BlockReason; notify: boolean } }
  | { outcome: "skipped"; work_item: WorkItemId; why: string }
  | { outcome: "rejected"; work_item: WorkItemId; why: string };

export interface RecordReviewInput {
  store: StateStore;
  /** The orchestrator's computed risk for the change (from `review prompt`), naming the work item. */
  risk: RiskResult;
  /** The trusted reviewer-findings JSON from `review parse`. Untrusted until the gate validates it. */
  findings: unknown;
  config: FactoryConfig;
  now?: Date;
}

/**
 * Apply a finished CI review to the stored work item through `transition` (the only state writer).
 * A PR whose item has no stored state, or isn't waiting for review, is skipped: not every PR is a
 * factory work item. Stored state that can't be trusted throws.
 */
export async function recordCiReview(i: RecordReviewInput): Promise<RecordReviewResult> {
  const id = i.risk.work_item;
  const item = await i.store.load(id);
  if (!item) return { outcome: "skipped", work_item: id, why: `no stored state for work item ${id}` };
  if (item.state !== "review") return { outcome: "skipped", work_item: id, why: `work item ${id} is in ${item.state}, not review` };
  const r = transition(item, { type: "review_done", findings: i.findings, risk: i.risk }, i.config, i.now ?? new Date());
  if (!r.ok) return { outcome: "rejected", work_item: id, why: r.error };
  await i.store.save(r.item);
  const b = r.item.blocked;
  return { outcome: "recorded", work_item: id, state: r.item.state, ...(r.item.state === "blocked" && b ? { blocked: { reason: b.reason, notify: b.notify } } : {}) };
}
