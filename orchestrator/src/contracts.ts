// Agent and check result contracts (#4).
// JSON Schemas in ../schemas are the source of truth; the types below mirror them
// and are kept in step by the fixtures in test/contracts.test.ts.
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import common from "../schemas/common.schema.json" with { type: "json" };
import reviewerFindings from "../schemas/reviewer-findings.schema.json" with { type: "json" };
import fixerResult from "../schemas/fixer-result.schema.json" with { type: "json" };
import checkResults from "../schemas/check-results.schema.json" with { type: "json" };
import riskResult from "../schemas/risk-result.schema.json" with { type: "json" };
import provenance from "../schemas/provenance.schema.json" with { type: "json" };
import usageEntry from "../schemas/usage-entry.schema.json" with { type: "json" };
import classifierResult from "../schemas/classifier-result.schema.json" with { type: "json" };
import curatorResult from "../schemas/curator-result.schema.json" with { type: "json" };

// ---- shared ----

export const CATEGORIES = [
  "null-handling", "a11y-label", "a11y-contrast", "flaky-timing", "type-any",
  "missing-test", "weak-test", "secret-like", "live-data-like", "injection",
  "dep-risk", "error-handling", "perf-regression", "api-contract", "style-rule",
] as const;
export type Category = (typeof CATEGORIES)[number];
export type Severity = "blocking" | "major" | "minor" | "info";
export type RiskTier = "low" | "medium" | "high";
export type WorkItemId = `#${number}`;
export type CheckStatus = "pass" | "fail" | "error" | "skipped";

export interface Fingerprint {
  category: Category;
  detail: string;
  area: string;
  paths: string[];
  fix_ref?: string;
  source: "review" | "check" | "escalation" | "waste";
  /** YYYY-MM-DD */
  date: string;
}

/** A landed prevention change for a fingerprint group (design §9, #13). */
export interface PreventionRecord {
  category: Category;
  area: string;
  /** Ladder rung 1–5: note, skill/checklist, automated check, hook/gate, design change. */
  rung: 1 | 2 | 3 | 4 | 5;
  /** YYYY-MM-DD the prevention merged. */
  landed: string;
  ticket?: WorkItemId;
}

// ---- reviewer findings ----

export interface Finding {
  id: string;
  severity: Severity;
  file: string;
  line?: number;
  end_line?: number;
  category: Category;
  message: string;
  suggestion?: string;
  fingerprint_candidate: Fingerprint;
}

export interface ReviewerFindings {
  work_item: WorkItemId;
  reviewer: string;
  model: string;
  risk_tier: RiskTier;
  suggest_raise_tier?: "medium" | "high";
  files_reviewed: string[];
  findings: Finding[];
}

// ---- fixer result ----

export interface FixOutcome {
  finding_id: string;
  status: "fixed" | "skipped" | "deferred" | "disputed";
  /** fix_ref from the fingerprint store when a known fix was used. Always paired with `known_fix_match`. */
  known_fix_ref?: string;
  /** exact = same category and area; hint = same category, another area (#11). */
  known_fix_match?: "exact" | "hint";
  note?: string;
}

export interface FixerResult {
  work_item: WorkItemId;
  model: string;
  round: number;
  revision?: string;
  outcomes: FixOutcome[];
  changed_files: string[];
}

// ---- check results ----

export type CheckKind =
  | "lint" | "types" | "unit-tests" | "build" | "sast"
  | "secret-scan" | "dependency-audit" | "a11y" | "other";

export interface CheckIssue {
  file?: string;
  line?: number;
  rule?: string;
  message: string;
  category?: Category;
}

export interface CheckResult {
  name: string;
  kind: CheckKind;
  status: CheckStatus;
  summary?: string;
  duration_ms?: number;
  issues?: CheckIssue[];
}

export interface CheckResults {
  work_item: WorkItemId;
  revision: string;
  checks: CheckResult[];
}

// ---- risk result ----

export type RiskReasonKind =
  | "path-rule" | "unknown-path-default" | "large-change" | "multiple-high-risk-paths"
  | "adds-dependency" | "contains-migration" | "security-sensitive-api" | "llm-raise"
  | "gate-config" | "scan-suppression";

export interface RiskReason {
  kind: RiskReasonKind;
  detail: string;
  paths?: string[];
}

export interface RiskResult {
  work_item: WorkItemId;
  tier: RiskTier;
  base_tier: RiskTier;
  reasons: RiskReason[];
  /** All changed lines in the change. */
  changed_lines?: number;
  /** Changed lines that count towards the size bump (excludes `risk.bump.size_exclude`). */
  counted_lines?: number;
  /**
   * Every file in the change, sorted. The gate needs it at review to check the
   * reviewer covered the change and only reported on files in it (#70, #74).
   */
  files?: string[];
}

// ---- provenance ----

export interface Provenance {
  work_item: WorkItemId;
  requirement?: string;
  owner: string;
  summary: string;
  plan?: { ref: string; approver?: string };
  risk: { tier: RiskTier; reasons: string[] };
  agents: { role: string; model: string }[];
  factory_version: string;
  checks: { name: string; status: CheckStatus }[];
  merge_approver?: string;
  deferred?: string[];
  adrs?: string[];
  /** Human resolutions of blocked escalations (#32). Copy from `WorkItem.resolutions`. */
  resolutions?: {
    action: "resume" | "abandon";
    at: string;
    by: string;
    via: "label" | "issue-close";
    reason: string;
    blocked_reason: string;
    to: "building" | "checks" | "fixing" | "abandoned";
    fix_rounds?: "reset" | "keep";
  }[];
  /** Times the item waited on a limit (#138). Copy from `WorkItem.pauses`. */
  pauses?: {
    cause: PauseCauseName;
    from: string;
    paused_at: string;
    ended_at: string;
    ended_by: string;
    via: "schedule" | "label" | "blocked";
    run?: number;
    pr?: number;
  }[];
}

/** Mirrors PAUSE_CAUSES in state.ts. */
type PauseCauseName = "rate-limit" | "usage-limit" | "budget" | "credit";

// ---- usage ----

/** Why a run failed or was stopped (#164). A fixed list: the records are public, and an error's text isn't trusted. */
export const FAILURE_REASONS = [
  "cap-hit", "usage-unreadable", "too-large", "token-missing", "token-rejected", "usage-limit", "credit", "api-busy",
  "timed-out", "reply-unreadable", "unknown",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface UsageEntry {
  timestamp: string;
  work_item: WorkItemId;
  stage:
    | "intake" | "plan" | "build" | "checks" | "risk" | "review"
    | "fix" | "gate" | "provenance" | "digest" | "other";
  task: string;
  model: string;
  tokens: { input: number; output: number; cache_read?: number; cache_write?: number };
  context_loaded?: string[];
  cost_usd?: number;
  outcome: "ok" | "failed" | "cap-hit" | "escalated" | "aborted" | "usage_unknown" | "paused" | "resumed" | "stopped";
  /** Which limit, for `paused` and `resumed` (#138). */
  pause_cause?: PauseCauseName;
  /** Why it failed or was stopped (#164). */
  reason?: FailureReason;
  /** The API's status code, if a failed run gave one. */
  http_status?: number;
}

// ---- fingerprint classifier (#10) ----

export interface Classification {
  failure_id: string;
  category: Category;
  detail: string;
  area: string;
}

export interface CategoryProposal {
  failure_id: string;
  /** Suggested new category. Never added to CATEGORIES automatically. */
  proposed_category: string;
  rationale: string;
}

export interface ClassifierResult {
  work_item: WorkItemId;
  model: string;
  classifications: Classification[];
  unclassified: CategoryProposal[];
}

// ---- knowledge curator (#14) ----

export interface NoteProposal {
  action: "add" | "confirm";
  /** knowledge/<category>--<area>.md */
  path: string;
  category: Category;
  area: string;
  occurrences: number;
  /** YYYY-MM-DD */
  first_seen: string;
  /** YYYY-MM-DD */
  last_seen: string;
}

export interface RetireProposal {
  path: string;
  category: Category;
  area?: string;
  last_seen: string;
  reason: string;
}

export interface PreventionCandidate {
  category: Category;
  area: string;
  occurrences: number;
  /** Security categories count double (design §9). */
  weighted: number;
  note_path: string;
}

export interface CuratorResult {
  work_item: WorkItemId;
  /** YYYY-MM-DD the curator ran. */
  date: string;
  notes: NoteProposal[];
  retire: RetireProposal[];
  prevention: PreventionCandidate[];
}

// ---- validation ----

export interface ContractTypes {
  "reviewer-findings": ReviewerFindings;
  "fixer-result": FixerResult;
  "check-results": CheckResults;
  "risk-result": RiskResult;
  provenance: Provenance;
  "usage-entry": UsageEntry;
  "classifier-result": ClassifierResult;
  "curator-result": CuratorResult;
}
export type ContractName = keyof ContractTypes;

export const SCHEMAS: Record<ContractName, { $id: string }> = {
  "reviewer-findings": reviewerFindings,
  "fixer-result": fixerResult,
  "check-results": checkResults,
  "risk-result": riskResult,
  provenance,
  "usage-entry": usageEntry,
  "classifier-result": classifierResult,
  "curator-result": curatorResult,
};
export const CONTRACT_NAMES = Object.keys(SCHEMAS) as ContractName[];

// ajv-formats is CommonJS; under NodeNext the plugin sits on `.default`.
type FormatsPlugin = (ajv: Ajv) => Ajv;
const formatsModule = addFormatsModule as unknown as FormatsPlugin & { default?: FormatsPlugin };
const addFormats: FormatsPlugin = formatsModule.default ?? formatsModule;

const ajv = new Ajv({ allErrors: true, strict: true });
addFormats(ajv);
ajv.addSchema(common);
const validators = new Map<ContractName, ValidateFunction>(
  CONTRACT_NAMES.map((name) => [name, ajv.compile(SCHEMAS[name])]),
);

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

function formatError(e: ErrorObject): string {
  return `${e.instancePath || "/"} ${e.message ?? "is invalid"}`;
}

/** Validate untrusted agent/check output against a contract. */
export function validate<N extends ContractName>(
  name: N,
  data: unknown,
): ValidationResult<ContractTypes[N]> {
  const fn = validators.get(name);
  if (!fn) throw new Error(`Unknown contract: ${String(name)}`);
  if (fn(data)) return { ok: true, value: data as ContractTypes[N] };
  return { ok: false, errors: (fn.errors ?? []).map(formatError) };
}

const fingerprintValidator = ajv.compile({ $ref: `${common.$id}#/definitions/fingerprint` });

/** Validate a single recurrence fingerprint (design §9). */
export function validateFingerprint(data: unknown): ValidationResult<Fingerprint> {
  if (fingerprintValidator(data)) return { ok: true, value: data as Fingerprint };
  return { ok: false, errors: (fingerprintValidator.errors ?? []).map(formatError) };
}

const preventionValidator = ajv.compile({ $ref: `${common.$id}#/definitions/preventionRecord` });

/** Validate a single prevention record (design §9, #13). */
export function validatePreventionRecord(data: unknown): ValidationResult<PreventionRecord> {
  if (preventionValidator(data)) return { ok: true, value: data as PreventionRecord };
  return { ok: false, errors: (preventionValidator.errors ?? []).map(formatError) };
}

/** Validate each line of a JSONL file (e.g. the usage log). */
export function validateJsonl<N extends ContractName>(
  name: N,
  text: string,
): ValidationResult<ContractTypes[N][]> {
  const values: ContractTypes[N][] = [];
  const errors: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      errors.push(`line ${i + 1}: not valid JSON`);
      return;
    }
    const r = validate(name, parsed);
    if (r.ok) values.push(r.value);
    else errors.push(...r.errors.map((e) => `line ${i + 1}: ${e}`));
  });
  return errors.length ? { ok: false, errors } : { ok: true, value: values };
}
