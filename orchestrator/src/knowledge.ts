// Knowledge curator (#14, design §9, ADR 0008).
//
// Turns recurrence fingerprints into proposed changes to knowledge/ notes:
// add a note on the 2nd occurrence, confirm an existing note when it recurs,
// retire notes whose fingerprints have been quiet, and report prevention
// candidates (weighted 3+) for the orchestrator. Deterministic, no model calls.
// Everything is a proposal: a human approves the knowledge PR, and only the
// orchestrator raises tickets or changes work-item state.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  CATEGORIES,
  validate,
  validateFingerprint,
  type Category,
  type CuratorResult,
  type Fingerprint,
  type NoteProposal,
  type PreventionCandidate,
  type RetireProposal,
  type RiskTier,
  type WorkItemId,
} from "./contracts.js";
import { DEFAULT_CONFIG, type FactoryConfig } from "./config.js";
import { FINGERPRINTS_PATH } from "./fingerprints.js";

export const KNOWLEDGE_DIR = "knowledge";
/** Notes whose fingerprints are quiet for longer than this are retired (~3 months). */
export const QUIET_DAYS = 90;
const NOTE_AT = 2;
const PREVENTION_AT = 3;

export interface EntryMeta {
  category: Category;
  /** Absent on hand-written notes that cover a category everywhere. */
  area?: string;
  applies_to: string[];
  sources: string[];
  /** YYYY-MM-DD */
  last_confirmed: string;
}

export interface KnowledgeEntry {
  /** Repo-relative, e.g. knowledge/null-handling--demo-app.md */
  path: string;
  meta: EntryMeta;
  body: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const sortedUnique = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function entryPath(category: Category, area: string): string {
  return `${KNOWLEDGE_DIR}/${category}--${slug(area)}.md`;
}

// ---- entries ----

function stringList(v: unknown, field: string, path: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.length > 0)) {
    throw new Error(`${path}: ${field} must be a list of strings`);
  }
  return sortedUnique(v as string[]);
}

/** Parse a knowledge note. Throws if the frontmatter is missing or invalid. */
export function parseEntry(path: string, text: string): KnowledgeEntry {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${path}: missing frontmatter`);
  const raw: unknown = parseYaml(m[1]!);
  if (typeof raw !== "object" || raw === null) throw new Error(`${path}: frontmatter must be a mapping`);
  const o = raw as Record<string, unknown>;
  if (typeof o.category !== "string" || !(CATEGORIES as readonly string[]).includes(o.category)) {
    throw new Error(`${path}: category must be one of the fixed categories`);
  }
  if (o.area !== undefined && (typeof o.area !== "string" || o.area.length === 0)) {
    throw new Error(`${path}: area must be a non-empty string`);
  }
  if (typeof o.last_confirmed !== "string" || !DATE.test(o.last_confirmed)) {
    throw new Error(`${path}: last_confirmed must be YYYY-MM-DD`);
  }
  const meta: EntryMeta = {
    category: o.category as Category,
    ...(o.area !== undefined ? { area: o.area as string } : {}),
    applies_to: stringList(o.applies_to, "applies_to", path),
    sources: stringList(o.sources, "sources", path),
    last_confirmed: o.last_confirmed,
  };
  return { path, meta, body: m[2]! };
}

/** Markdown with frontmatter in a fixed key order. */
export function serialiseEntry(entry: KnowledgeEntry): string {
  const { meta } = entry;
  const front = stringifyYaml({
    category: meta.category,
    ...(meta.area !== undefined ? { area: meta.area } : {}),
    applies_to: sortedUnique(meta.applies_to),
    sources: sortedUnique(meta.sources),
    last_confirmed: meta.last_confirmed,
  });
  return `---\n${front}---\n${entry.body}`;
}

/** Load every *.md note in `dir`, as knowledge/<name>.md, sorted by path. */
export function loadEntries(dir: string): KnowledgeEntry[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => parseEntry(`${KNOWLEDGE_DIR}/${name}`, readFileSync(join(dir, name), "utf8")));
}

/** Parse knowledge/fingerprints.jsonl. Throws naming the first bad lines. */
export function readFingerprints(text: string): Fingerprint[] {
  const out: Fingerprint[] = [];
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
    const v = validateFingerprint(parsed);
    if (v.ok) out.push(v.value);
    else errors.push(...v.errors.map((e) => `line ${i + 1}: ${e}`));
  });
  if (errors.length) throw new Error(`invalid fingerprints: ${errors.join("; ")}`);
  return out;
}

// ---- curate ----

export interface CurateInput {
  work_item: WorkItemId;
  /** YYYY-MM-DD, set by the orchestrator so output is reproducible. */
  today: string;
  fingerprints: readonly Fingerprint[];
  entries: readonly KnowledgeEntry[];
  /** From config `knowledge.weights`; defaults to DEFAULT_CONFIG. */
  weights?: FactoryConfig["knowledge"]["weights"];
}

/** A fingerprint counts as the larger of its category and source weight (never the product). */
export function fingerprintWeight(fp: Fingerprint, weights: FactoryConfig["knowledge"]["weights"]): number {
  return Math.max(weights.categories[fp.category] ?? 1, weights.sources[fp.source] ?? 1);
}

interface Group {
  category: Category;
  area: string;
  fingerprints: Fingerprint[];
  first: string;
  last: string;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

function groupFingerprints(fps: readonly Fingerprint[]): Group[] {
  const groups = new Map<string, Group>();
  for (const fp of fps) {
    const key = `${fp.category}\u0000${fp.area}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { category: fp.category, area: fp.area, fingerprints: [fp], first: fp.date, last: fp.date });
    else {
      g.fingerprints.push(fp);
      if (fp.date < g.first) g.first = fp.date;
      if (fp.date > g.last) g.last = fp.date;
    }
  }
  return [...groups.values()];
}

function findEntry(entries: readonly KnowledgeEntry[], category: Category, area: string): KnowledgeEntry | undefined {
  return entries.find((e) => e.meta.category === category && e.meta.area === area);
}

function fixRefs(fps: readonly Fingerprint[]): string[] {
  return sortedUnique(fps.flatMap((f) => (f.fix_ref ? [f.fix_ref] : [])));
}

function needsConfirm(entry: KnowledgeEntry, g: Group): boolean {
  const has = (list: string[], xs: string[]) => xs.every((x) => list.includes(x));
  return (
    entry.meta.last_confirmed < g.last ||
    !has(entry.meta.applies_to, g.fingerprints.flatMap((f) => f.paths)) ||
    !has(entry.meta.sources, fixRefs(g.fingerprints))
  );
}

/** Work out what should change in knowledge/. Pure and order-independent. */
export function curate(input: CurateInput): CuratorResult {
  const { today, entries } = input;
  const weights = input.weights ?? DEFAULT_CONFIG.knowledge.weights;
  const notes: NoteProposal[] = [];
  const prevention: PreventionCandidate[] = [];

  for (const g of groupFingerprints(input.fingerprints)) {
    if (daysBetween(g.last, today) > QUIET_DAYS) continue;
    const occurrences = g.fingerprints.length;
    const existing = findEntry(entries, g.category, g.area);
    const path = existing?.path ?? entryPath(g.category, g.area);
    if (occurrences >= NOTE_AT && (!existing || needsConfirm(existing, g))) {
      notes.push({
        action: existing ? "confirm" : "add",
        path,
        category: g.category,
        area: g.area,
        occurrences,
        first_seen: g.first,
        last_seen: g.last,
      });
    }
    const weighted = g.fingerprints.reduce((sum, f) => sum + fingerprintWeight(f, weights), 0);
    if (weighted >= PREVENTION_AT) {
      prevention.push({ category: g.category, area: g.area, occurrences, weighted, last_seen: g.last, note_path: path });
    }
  }

  const retire: RetireProposal[] = [];
  for (const e of entries) {
    const dates = input.fingerprints
      .filter((f) => f.category === e.meta.category && (e.meta.area === undefined || f.area === e.meta.area))
      .map((f) => f.date);
    const lastSeen = [e.meta.last_confirmed, ...dates].sort().at(-1)!;
    if (daysBetween(lastSeen, today) > QUIET_DAYS) {
      retire.push({
        path: e.path,
        category: e.meta.category,
        ...(e.meta.area !== undefined ? { area: e.meta.area } : {}),
        last_seen: lastSeen,
        reason: `no matching fingerprint for more than ${QUIET_DAYS} days`,
      });
    }
  }

  const byPath = <T extends { path: string }>(a: T, b: T) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {
    work_item: input.work_item,
    date: today,
    notes: notes.sort(byPath),
    retire: retire.sort(byPath),
    prevention: prevention.sort((a, b) => (a.note_path < b.note_path ? -1 : a.note_path > b.note_path ? 1 : 0)),
  };
}

// ---- knowledge PR ----

export interface KnowledgeFileChange {
  action: "add" | "update" | "delete";
  path: string;
  /** Absent for deletes. */
  content?: string;
}

export interface KnowledgePrPlan {
  branch: string;
  title: string;
  body: string;
  files: KnowledgeFileChange[];
}

export interface PlanContext {
  fingerprints: readonly Fingerprint[];
  entries: readonly KnowledgeEntry[];
  /** Named human owner (design §10). */
  owner: string;
  /** Model running the curator skill. */
  model: string;
  risk: { tier: RiskTier; reasons: string[] };
}

function newEntryBody(n: NoteProposal, fps: readonly Fingerprint[]): string {
  const fixes = fixRefs(fps);
  return [
    `# ${n.category} in ${n.area}`,
    "",
    `Seen ${n.occurrences} times between ${n.first_seen} and ${n.last_seen}.`,
    "",
    "## What went wrong",
    ...sortedUnique(fps.map((f) => f.detail)).map((d) => `- ${d}`),
    "",
    "## How it was fixed",
    ...(fixes.length ? fixes.map((r) => `- ${r}`) : ["- No fix recorded yet."]),
    "",
  ].join("\n");
}

/**
 * The knowledge PR the curator would open, or null if nothing changes.
 * Pure: building the plan is the dry run. Opening it is the skill's job.
 */
export function planKnowledgePr(result: CuratorResult, ctx: PlanContext): KnowledgePrPlan | null {
  const checked = validate("curator-result", result);
  if (!checked.ok) throw new Error(`invalid curator result: ${checked.errors.join("; ")}`);
  if (result.notes.length === 0 && result.retire.length === 0) return null;

  const adds: KnowledgeFileChange[] = [];
  const updates: KnowledgeFileChange[] = [];
  const addLines: string[] = [];
  const confirmLines: string[] = [];
  const retireLines: string[] = [];

  for (const n of result.notes) {
    const fps = ctx.fingerprints.filter((f) => f.category === n.category && f.area === n.area);
    const paths = fps.flatMap((f) => f.paths);
    if (n.action === "add") {
      const meta: EntryMeta = {
        category: n.category,
        area: n.area,
        applies_to: sortedUnique(paths),
        sources: sortedUnique([...fixRefs(fps), FINGERPRINTS_PATH]),
        last_confirmed: n.last_seen,
      };
      adds.push({ action: "add", path: n.path, content: serialiseEntry({ path: n.path, meta, body: newEntryBody(n, fps) }) });
      addLines.push(`- Added \`${n.path}\` (${n.occurrences} occurrences, ${n.first_seen} to ${n.last_seen})`);
    } else {
      const existing = ctx.entries.find((e) => e.path === n.path);
      if (!existing) throw new Error(`${n.path}: confirm proposed for a note that does not exist`);
      const meta: EntryMeta = {
        ...existing.meta,
        applies_to: sortedUnique([...existing.meta.applies_to, ...paths]),
        sources: sortedUnique([...existing.meta.sources, ...fixRefs(fps)]),
        last_confirmed: [existing.meta.last_confirmed, n.last_seen].sort().at(-1)!,
      };
      updates.push({ action: "update", path: n.path, content: serialiseEntry({ ...existing, meta }) });
      confirmLines.push(`- Confirmed \`${n.path}\` (${n.occurrences} occurrences, last seen ${n.last_seen})`);
    }
  }
  const deletes: KnowledgeFileChange[] = result.retire.map((r) => {
    retireLines.push(`- Retired \`${r.path}\` (${r.reason}; last seen ${r.last_seen})`);
    return { action: "delete", path: r.path };
  });

  const body = [
    `Closes ${result.work_item}`,
    "",
    "## Summary",
    "The knowledge curator found repeated failures and proposes changes to knowledge notes. A human must approve this PR; nothing here changes code.",
    "",
    "## What changed",
    ...addLines,
    ...confirmLines,
    ...retireLines,
    "",
    "## Prevention candidates",
    `Weighted count of ${PREVENTION_AT} or more. The orchestrator raises prevention tickets; this PR does not.`,
    ...(result.prevention.length
      ? result.prevention.map((p) => `- ${p.category} in ${p.area}: ${p.occurrences} occurrences (weighted ${p.weighted})`)
      : ["- None."]),
    "",
    "## Evidence",
    `- ${ctx.fingerprints.length} fingerprints read from \`${FINGERPRINTS_PATH}\``,
    "- Curator result validated against `curator-result.schema.json`",
    "",
    "## Provenance",
    `- Risk tier: ${ctx.risk.tier} (${ctx.risk.reasons.join("; ")})`,
    `- Model: ${ctx.model}`,
    `- Owner: ${ctx.owner}`,
    "",
  ].join("\n");

  return {
    branch: `docs/knowledge-${result.date}`,
    title: `Knowledge: ${adds.length} added, ${updates.length} confirmed, ${deletes.length} retired (${result.date})`,
    body,
    files: [...adds, ...updates, ...deletes],
  };
}

/** Write a plan's file changes under `root`. Refuses anything outside knowledge/. */
export function applyKnowledgePlan(root: string, plan: KnowledgePrPlan): void {
  for (const f of plan.files) {
    const norm = posix.normalize(f.path);
    if (!norm.startsWith(`${KNOWLEDGE_DIR}/`) || norm.split("/").includes("..")) {
      throw new Error(`${f.path}: outside knowledge/`);
    }
  }
  for (const f of plan.files) {
    const target = join(root, posix.normalize(f.path));
    if (f.action === "delete") rmSync(target, { force: true });
    else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content ?? "", "utf8");
    }
  }
}
