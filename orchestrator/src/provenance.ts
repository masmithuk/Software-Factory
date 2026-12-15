// Provenance record and PR body (#15, design §10, ADR 0009).
// Pure: everything here is built from orchestrator data. Nothing reads code, and the
// renderer spends no tokens. The plain-English summary comes from a cheap model given
// only `summaryPrompt(...)`, which carries orchestrator data and never the diff.
import { validate, type Provenance } from "./contracts.js";
import { matchesGlob } from "./glob.js";

// ---- named owner ----

export interface CodeownersRule {
  pattern: string;
  owners: string[];
}

/** Parse CODEOWNERS text. Blank lines and comments are skipped; rules keep file order. */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (line === "" || line.startsWith("#")) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    rules.push({ pattern: pattern!, owners });
  }
  return rules;
}

/** GitHub CODEOWNERS pattern → glob over repo-relative paths. */
function toGlob(pattern: string): string {
  let p = pattern;
  const anchored = p.startsWith("/") || p.slice(0, -1).includes("/");
  p = p.replace(/^\/+/, "");
  if (p.endsWith("/")) p = `${p}**`;
  else if (!p.includes("*")) p = `${p}/**`; // a bare name matches the file or everything under the folder
  return anchored ? p : `**/${p}`;
}

/** Owners of one path: the last matching rule wins, as on GitHub. `[]` if none match or the rule clears owners. */
export function ownersFor(path: string, rules: readonly CodeownersRule[]): string[] {
  for (let i = rules.length - 1; i >= 0; i--) {
    if (matchesGlob(path, toGlob(rules[i]!.pattern))) return rules[i]!.owners;
  }
  return [];
}

export interface OwnerResolution {
  /** Named human owner(s), comma-separated, for `Provenance.owner`. */
  owner: string;
  /** Where the name came from. */
  source: "codeowners" | "rota" | "codeowners+rota";
}

/**
 * The named owner for a change (design §10.1): CODEOWNERS owners of the changed paths,
 * then the rota for any path CODEOWNERS leaves unowned. Throws if nobody is named:
 * "Claude did it" is never the answer.
 */
export function resolveOwner(
  changedPaths: readonly string[],
  codeowners: readonly CodeownersRule[],
  rota: readonly string[] = [],
): OwnerResolution {
  const named = new Set<string>();
  let unowned = changedPaths.length === 0;
  for (const p of changedPaths) {
    const owners = ownersFor(p, codeowners);
    if (owners.length === 0) unowned = true;
    owners.forEach((o) => named.add(o));
  }
  const fromCodeowners = named.size > 0;
  const onRota = rota.find((r) => r.trim() !== "");
  if (unowned && onRota) named.add(onRota.trim());
  if (named.size === 0) {
    throw new Error("no named owner: no CODEOWNERS rule matches and the rota is empty");
  }
  const usedRota = unowned && onRota !== undefined;
  return {
    owner: [...named].sort().join(", "),
    source: fromCodeowners && usedRota ? "codeowners+rota" : usedRota ? "rota" : "codeowners",
  };
}

// ---- plain-English summary (cheap model) ----

/**
 * Prompt for the cheap-model summary step. Orchestrator data only: no diff, no code.
 * The answer goes into `Provenance.summary`, which the contract caps at 600 characters.
 */
export function summaryPrompt(data: Omit<Provenance, "summary">, whatChanged: readonly string[]): string {
  const facts = {
    ticket: data.work_item,
    requirement: data.requirement ?? null,
    risk: data.risk,
    what_changed: whatChanged,
    checks: data.checks,
    deferred: data.deferred ?? [],
  };
  return [
    "Write a plain-English summary of this change for non-technical stakeholders.",
    "3 to 4 short lines, under 600 characters, no jargon, no code, no names of people.",
    "Say what changed for users or the team and why. Use only the facts below.",
    "",
    JSON.stringify(facts, null, 2),
  ].join("\n");
}

// ---- PR body ----

export interface PrBodyInput {
  provenance: Provenance;
  /** Bullet points for "What changed", from the plan or orchestrator records. */
  whatChanged: readonly string[];
  /** Extra evidence lines (links to logs, eval runs). Check results are always listed. */
  evidence?: readonly string[];
}

const NONE = "_none recorded_";

/** Keep a value on one table row: escape pipes, fold newlines. */
function cell(v: string): string {
  return v.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

function list(items: readonly string[] | undefined): string[] {
  return items && items.length ? items.map((i) => `- ${i}`) : [`- ${NONE}`];
}

/** Render the PR body. Validates the provenance against its contract first. */
export function renderPrBody(input: PrBodyInput): string {
  const checked = validate("provenance", input.provenance);
  if (!checked.ok) throw new Error(`invalid provenance: ${checked.errors.join("; ")}`);
  const p = checked.value;
  if (input.whatChanged.length === 0) throw new Error("whatChanged must list at least one change");

  const checks = p.checks.length
    ? p.checks.map((c) => `- ${c.name}: **${c.status}**`)
    : ["- _no checks ran_"];
  const plan = p.plan
    ? `${p.plan.ref} (approved by ${p.plan.approver ?? NONE})`
    : NONE;

  return [
    `Closes ${p.work_item}`,
    "",
    "## Summary",
    p.summary.trim(),
    "",
    "## What changed",
    ...input.whatChanged.map((w) => `- ${w}`),
    "",
    "## Evidence",
    ...checks,
    ...(input.evidence ?? []).map((e) => `- ${e}`),
    "",
    "## Provenance",
    "| Field | Value |",
    "|---|---|",
    `| Ticket | ${p.work_item} |`,
    `| Requirement | ${cell(p.requirement ?? NONE)} |`,
    `| Named owner | ${cell(p.owner)} |`,
    `| Plan | ${cell(plan)} |`,
    `| Risk tier | ${p.risk.tier} |`,
    `| Risk reasons | ${cell(p.risk.reasons.join("; "))} |`,
    `| Agents / models | ${cell(p.agents.map((a) => `${a.role}: ${a.model}`).join("; "))} |`,
    `| Factory version | ${p.factory_version} |`,
    `| Merge approver | ${p.merge_approver ?? "_pending: a human merges (ADR 0010)_"} |`,
    ...(p.pauses?.length
      ? [`| Pauses | ${cell(p.pauses.map((x) => `${x.cause}, ${x.paused_at} to ${x.ended_at}, resumed by ${x.ended_by}`).join("; "))} |`]
      : []),
    `| ADRs | ${cell(p.adrs?.length ? p.adrs.join(", ") : NONE)} |`,
    "",
    "### Deferred items / tech debt",
    ...list(p.deferred),
    "",
  ].join("\n");
}

// ---- CLI input ----

/** What the orchestrator hands the provenance step. `owner` may be left out and resolved. */
export interface ProvenanceInput {
  provenance: Omit<Provenance, "owner"> & { owner?: string };
  whatChanged: string[];
  evidence?: string[];
  /** Repo-relative paths the change touches, for owner resolution. */
  changedPaths?: string[];
}

/** Fill in the owner (if absent) from CODEOWNERS and the rota, then render the PR body. */
export function buildPrBody(input: ProvenanceInput, codeowners: string, rota: readonly string[] = []): string {
  const owner = input.provenance.owner
    ?? resolveOwner(input.changedPaths ?? [], parseCodeowners(codeowners), rota).owner;
  return renderPrBody({
    provenance: { ...input.provenance, owner },
    whatChanged: input.whatChanged,
    evidence: input.evidence,
  });
}
