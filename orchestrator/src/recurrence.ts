// Recurrence thresholds and prevention suggestions (#13, design §9, ADR 0008).
//
// An on-demand job (Lite) that reads knowledge/fingerprints.jsonl, groups
// fingerprints by category + area, weights each occurrence, and says what to do
// about each group: log, write a knowledge note, or raise a prevention ticket on
// the next rung of the prevention ladder. Landed prevention is recorded in
// knowledge/prevention.jsonl; a group that recurs after its prevention landed is
// reopened one rung higher.
//
// Pure and deterministic: it suggests, it never changes work-item state.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, type FactoryConfig } from "./config.js";
import {
  validateFingerprint,
  validatePreventionRecord,
  type Category,
  type Fingerprint,
  type PreventionRecord,
  type ValidationResult,
  type WorkItemId,
} from "./contracts.js";
import { FINGERPRINTS_PATH } from "./fingerprints.js";
import { matchesGlob } from "./glob.js";

export const PREVENTION_PATH = "knowledge/prevention.jsonl";

/** Weighted-count thresholds (design §9): 1 log, 2 knowledge note, 3+ prevention ticket. */
export const THRESHOLDS = { note: 2, prevention: 3 } as const;

export type Rung = PreventionRecord["rung"];

/** The prevention ladder (design §9). Each recurrence moves one rung up. */
export const LADDER: Record<Rung, string> = {
  1: "Knowledge note",
  2: "Skill or checklist update",
  3: "Automated check (lint rule, type, test)",
  4: "Hook or gate",
  5: "Design change (shared component or library that removes the cause)",
};

/**
 * - `log`: below the note threshold; the fingerprint is the record.
 * - `note`: write a knowledge note (rung 1).
 * - `prevention`: raise a prevention ticket for `suggested_rung`.
 * - `reopen`: prevention landed but the issue came back; reopen `ticket` one rung up.
 * - `watching`: prevention landed and nothing has recurred since.
 */
export type RecurrenceAction = "reopen" | "prevention" | "note" | "log" | "watching";

export interface RecurrenceGroup {
  key: string;
  category: Category;
  area: string;
  occurrences: number;
  /** Weighted count compared against THRESHOLDS. */
  score: number;
  first_seen: string;
  last_seen: string;
  paths: string[];
  fix_refs: string[];
  action: RecurrenceAction;
  suggested_rung?: Rung;
  suggested_step?: string;
  /** Ticket of the landed prevention, for `reopen` and `watching`. */
  ticket?: WorkItemId;
  /** Occurrences after the latest prevention landed. */
  since_prevention?: number;
  reason: string;
}

export interface RecurrenceReport {
  groups: RecurrenceGroup[];
}

type WeightConfig = Pick<FactoryConfig, "recurrence"> & { risk: { paths: { high: string[] } } };

function normaliseArea(area: string): string {
  return area.trim().replace(/\s+/g, " ").replace(/\/+$/, "").toLowerCase();
}

/** Grouping key: same category in the same area is "the same issue". */
export function groupKey(category: Category, area: string): string {
  return `${category}:${normaliseArea(area)}`;
}

/** How much one occurrence counts: 1, or the security or high-path weight if larger. */
export function occurrenceWeight(fp: Fingerprint, config: WeightConfig): number {
  const { weights, security_categories } = config.recurrence;
  let weight = 1;
  if (security_categories.includes(fp.category)) weight = Math.max(weight, weights.security);
  if (fp.paths.some((p) => config.risk.paths.high.some((g) => matchesGlob(p, g)))) {
    weight = Math.max(weight, weights.high_path);
  }
  return weight;
}

const ACTION_ORDER: Record<RecurrenceAction, number> = { reopen: 0, prevention: 1, note: 2, log: 3, watching: 4 };

/** Latest landed record per group; on the same date the higher rung wins. */
export function latestPrevention(records: readonly PreventionRecord[]): Map<string, PreventionRecord> {
  const latest = new Map<string, PreventionRecord>();
  for (const r of records) {
    const key = groupKey(r.category, r.area);
    const cur = latest.get(key);
    if (!cur || r.landed > cur.landed || (r.landed === cur.landed && r.rung > cur.rung)) latest.set(key, r);
  }
  return latest;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Group fingerprints, apply thresholds and suggest the next prevention rung. */
export function analyseRecurrence(
  fingerprints: readonly Fingerprint[],
  prevention: readonly PreventionRecord[],
  config: WeightConfig,
): RecurrenceReport {
  const byKey = new Map<string, Fingerprint[]>();
  for (const fp of fingerprints) {
    const key = groupKey(fp.category, fp.area);
    byKey.set(key, [...(byKey.get(key) ?? []), fp]);
  }
  const landed = latestPrevention(prevention);

  const groups = [...byKey].map(([key, fps]): RecurrenceGroup => {
    const dates = fps.map((f) => f.date).sort();
    const score = fps.reduce((sum, f) => sum + occurrenceWeight(f, config), 0);
    const base = {
      key,
      category: fps[0]!.category,
      area: normaliseArea(fps[0]!.area),
      occurrences: fps.length,
      score,
      first_seen: dates[0]!,
      last_seen: dates[dates.length - 1]!,
      paths: [...new Set(fps.flatMap((f) => f.paths))].sort(),
      fix_refs: [...new Set(fps.flatMap((f) => (f.fix_ref ? [f.fix_ref] : [])))].sort(),
    };
    const weighted = score === fps.length ? "" : ` (weighted ${score})`;

    const record = landed.get(key);
    if (record) {
      const since = fps.filter((f) => f.date > record.landed).length;
      const ticket = record.ticket ? { ticket: record.ticket } : {};
      if (since === 0) {
        return {
          ...base,
          ...ticket,
          action: "watching",
          since_prevention: 0,
          reason: `Rung ${record.rung} (${LADDER[record.rung]}) landed ${record.landed}; no recurrence since.`,
        };
      }
      const next = Math.min(5, record.rung + 1) as Rung;
      const top = record.rung === 5 ? " Already at the top rung: needs a human design decision." : "";
      return {
        ...base,
        ...ticket,
        action: "reopen",
        since_prevention: since,
        suggested_rung: next,
        suggested_step: LADDER[next],
        reason: `Recurred ${plural(since, "time")} after rung ${record.rung} (${LADDER[record.rung]}) landed ${record.landed}.${top}`,
      };
    }

    const seen = `Seen ${plural(fps.length, "time")}${weighted}`;
    if (score >= THRESHOLDS.prevention) {
      return {
        ...base,
        action: "prevention",
        suggested_rung: 2,
        suggested_step: LADDER[2],
        reason: `${seen}: at or above the prevention threshold (${THRESHOLDS.prevention}).`,
      };
    }
    if (score >= THRESHOLDS.note) {
      return {
        ...base,
        action: "note",
        suggested_rung: 1,
        suggested_step: LADDER[1],
        reason: `${seen}: at the knowledge-note threshold (${THRESHOLDS.note}).`,
      };
    }
    return { ...base, action: "log", reason: `${seen}: logged only.` };
  });

  groups.sort(
    (a, b) => ACTION_ORDER[a.action] - ACTION_ORDER[b.action] || b.score - a.score || a.key.localeCompare(b.key),
  );
  return { groups };
}

async function readJsonl<T>(file: string, check: (v: unknown) => ValidationResult<T>): Promise<T[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const values: T[] = [];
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
    const r = check(parsed);
    if (r.ok) values.push(r.value);
    else errors.push(...r.errors.map((e) => `line ${i + 1}: ${e}`));
  });
  if (errors.length) throw new Error(`Invalid ${file}:\n  - ${errors.join("\n  - ")}`);
  return values;
}

/** Read and validate a fingerprint store. A missing file is an empty store. */
export function readFingerprintStore(file: string): Promise<Fingerprint[]> {
  return readJsonl(file, validateFingerprint);
}

/** Read and validate the prevention record. A missing file means nothing has landed. */
export function readPreventionStore(file: string): Promise<PreventionRecord[]> {
  return readJsonl(file, validatePreventionRecord);
}

/** The on-demand job: load config and stores from a repo and report. */
export async function runRecurrenceJob(repoRoot: string, config?: FactoryConfig): Promise<RecurrenceReport> {
  const cfg = config ?? (await loadConfig(repoRoot));
  const [fingerprints, prevention] = await Promise.all([
    readFingerprintStore(join(repoRoot, FINGERPRINTS_PATH)),
    readPreventionStore(join(repoRoot, PREVENTION_PATH)),
  ]);
  return analyseRecurrence(fingerprints, prevention, cfg);
}
