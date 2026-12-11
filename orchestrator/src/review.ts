// Lite reviewer wiring (#9). Design §5 step 6, §6; ADR 0006.
// Builds the author-blind brief the reviewer sees, and checks what it returns.
// The reviewer only reports. The gate in state.ts decides tier and escalation (ADR 0002, 0005).
import {
  validate,
  type ReviewerFindings,
  type RiskTier,
  type ValidationResult,
  type WorkItemId,
} from "./contracts.js";

export const REVIEWER_NAME = "reviewer-lite";

/** Checklist files (in `plugins/factory-core/skills/review/checklists/`) per tier, in prompt order. */
export const CHECKLISTS: Readonly<Record<RiskTier, readonly string[]>> = {
  low: ["low.md"],
  medium: ["medium.md"],
  high: ["medium.md", "high.md"],
};

export interface ReviewInput {
  work_item: WorkItemId;
  risk_tier: RiskTier;
  /** Output of `git diff <base>...HEAD`. Anything before the first `diff --git` is dropped. */
  diff: string;
}

/** Everything the reviewer may see. There is deliberately no field for plans, tickets or reasoning. */
export interface ReviewBrief {
  readonly work_item: WorkItemId;
  readonly risk_tier: RiskTier;
  readonly files: readonly string[];
  readonly diff: string;
}

const DIFF_HEADER = /^diff --git a\/(.+?) b\/(.+)$/gm;

/** Builds the brief. Drops any preamble (commit message, author, notes) before the first file diff. */
export function buildReviewBrief(input: ReviewInput): ReviewBrief {
  const start = input.diff.search(/^diff --git /m);
  if (start < 0) throw new Error("diff has no file changes");
  const diff = input.diff.slice(start).replace(/\s+$/, "") + "\n";
  const files = [...new Set([...diff.matchAll(DIFF_HEADER)].map((m) => m[2]!))];
  return { work_item: input.work_item, risk_tier: input.risk_tier, files, diff };
}

/** The exact prompt for the reviewer subagent. `checklist` is the text of the tier's checklist file(s). */
export function renderReviewPrompt(brief: ReviewBrief, checklist: string): string {
  return [
    `work_item: ${brief.work_item}`,
    `risk_tier: ${brief.risk_tier}`,
    "",
    "## Checklist",
    checklist.trim(),
    "",
    "## Changed files",
    ...brief.files.map((f) => `- ${f}`),
    "",
    "## Diff",
    "```diff",
    brief.diff.trimEnd(),
    "```",
    "",
  ].join("\n");
}

/** Pulls one JSON object out of the reply. Tolerates a code fence; nothing else. */
function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return JSON.parse(fenced ? fenced[1]! : trimmed);
}

/**
 * Checks a reviewer reply against the contract and the brief.
 * Rejects: invalid JSON, contract errors, wrong work item, files outside the diff.
 * A lower `risk_tier` is not rejected here: the gate takes the higher tier anyway (ADR 0005).
 */
export function parseReviewerOutput(text: string, brief: ReviewBrief): ValidationResult<ReviewerFindings> {
  let data: unknown;
  try {
    data = extractJson(text);
  } catch (e) {
    return { ok: false, errors: [`reply is not JSON: ${(e as Error).message}`] };
  }
  const v = validate("reviewer-findings", data);
  if (!v.ok) return v;
  const r = v.value;
  const errors: string[] = [];
  if (r.work_item !== brief.work_item) errors.push(`work_item ${r.work_item} does not match ${brief.work_item}`);
  const inDiff = new Set(brief.files);
  for (const f of r.files_reviewed) if (!inDiff.has(f)) errors.push(`files_reviewed: ${f} is not in the diff`);
  for (const f of r.findings) {
    if (!inDiff.has(f.file)) errors.push(`finding ${f.id}: ${f.file} is not in the diff`);
    if (f.category !== f.fingerprint_candidate.category) {
      errors.push(`finding ${f.id}: fingerprint category ${f.fingerprint_candidate.category} differs from ${f.category}`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: r };
}
