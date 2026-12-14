// Shared helpers for tests that drive the gate in state.ts. All data is synthetic.
import { CHECK_KINDS } from "../src/checks.js";
import type { CheckResult, CheckResults, Finding, FixerResult, RiskResult, WorkItemId } from "../src/contracts.js";
import { buildFixBrief } from "../src/fix.js";
import type { WorkEvent, WorkItem } from "../src/state.js";

export const REV = "abc1234";

/** Every required stage check passing (a11y off by default), then any extra checks. */
export function requiredChecks(work_item: WorkItemId, extra: CheckResult[] = [], revision = REV): CheckResults {
  return {
    work_item,
    revision,
    checks: [
      ...CHECK_KINDS.filter((k) => k !== "a11y").map((kind) => ({ name: kind, kind, status: "pass" as const })),
      ...extra,
    ],
  };
}

/** A computed risk result for a change touching `files` (#70). */
export function changeRisk(work_item: WorkItemId, files: string[], tier: RiskResult["tier"] = "low"): RiskResult {
  return {
    work_item,
    tier,
    base_tier: tier,
    reasons: [{ kind: "path-rule", detail: "synthetic path rule", paths: files }],
    files: [...files].sort(),
  };
}

/**
 * fix_done for `item`'s current round: the brief holds its open blocking findings
 * (or `findings`), and git agrees with the fixer's `changed_files`.
 */
export function fixDoneFor(item: WorkItem, result: FixerResult, findings: Finding[] = item.open_findings ?? []): WorkEvent {
  return {
    type: "fix_done",
    result,
    brief: buildFixBrief({ work_item: item.id, round: item.fix_rounds, findings }, { fingerprints: [] }),
    changed_files: result.changed_files,
  };
}
