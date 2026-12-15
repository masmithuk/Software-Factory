export const FACTORY_VERSION = "0.1.0";

export type Edition = "lite" | "enterprise";

export function describe(edition: Edition): string {
  return `software-factory ${FACTORY_VERSION} (${edition})`;
}
export * from "./config.js";
export * from "./contracts.js";
export * from "./fingerprints.js";
export * from "./state.js";
export * from "./store.js";
export * from "./issue-state.js";
export * from "./risk.js";
export * from "./rule-match.js";
export * from "./diff-parse.js";
export * from "./pr-diff.js";
export * from "./knowledge.js";
export * from "./review.js";
export * from "./ci-review.js";
export * from "./fix.js";
export * from "./recurrence.js";
export * from "./checks.js";
export * from "./escalation.js";
export * from "./issue-resolution.js";
export * from "./github-issues.js";
export * from "./pause.js";
export * from "./budget.js";
export * from "./limits.js";
export * from "./usage.js";
export * from "./usage-log.js";
export * from "./usage-store.js";
export * from "./usage-args.js";
export * from "./provenance.js";
export * from "./digest.js";
export * from "./pr-link.js";
export * from "./marketplace-pin.js";
