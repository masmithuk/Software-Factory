// Weekly digest (#17, design §10.7): reports/weekly-YYYY-WW.md.
// Built only from orchestrator records (work-item state, usage log, fingerprint and
// prevention stores, provenance data). No model calls and no reading of code.
// Reports only; changes no work-item state.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FactoryConfig } from "./config.js";
import {
  validate,
  type Fingerprint,
  type PreventionRecord,
  type Provenance,
  type UsageEntry,
  type WorkItemId,
} from "./contracts.js";
import { FINGERPRINTS_PATH } from "./fingerprints.js";
import { PREVENTION_PATH, analyseRecurrence, groupKey, readFingerprintStore, readPreventionStore, type RecurrenceAction } from "./recurrence.js";
import { PAUSE_CAUSES, type HistoryEntry, type PauseCause, type WorkItem } from "./state.js";
import { STATE_DIR, loadWorkItem } from "./store.js";
import { isPauseEvent } from "./usage-store.js";
import { cappedTokens, readUsage } from "./usage.js";
import { usageLogFile, usageRoot } from "./usage-log.js";

/** Where the orchestrator keeps the provenance data it rendered into each PR body: <n>.json. */
export const PROVENANCE_DIR = ".factory/provenance";
export const REPORTS_DIR = "reports";

// ---- ISO weeks ----

export interface IsoWeek {
  year: number;
  week: number;
  /** Monday 00:00 UTC. */
  start: Date;
  /** Following Monday 00:00 UTC (exclusive). */
  end: Date;
}

const DAY = 86_400_000;

export function isoWeek(year: number, week: number): IsoWeek {
  const jan4 = Date.UTC(year, 0, 4);
  const week1 = jan4 - (((new Date(jan4).getUTCDay() + 6) % 7) * DAY);
  const start = new Date(week1 + (week - 1) * 7 * DAY);
  return { year, week, start, end: new Date(start.getTime() + 7 * DAY) };
}

export function isoWeekOf(date: Date): IsoWeek {
  const d = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const thursday = d + (3 - ((new Date(d).getUTCDay() + 6) % 7)) * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY)) + 1;
  return isoWeek(year, week);
}

/** Accepts `2026-W50` or `2026-50`. */
export function parseWeek(text: string): IsoWeek | undefined {
  const m = /^(\d{4})-W?(\d{1,2})$/i.exec(text.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (week < 1 || week > 53) return undefined;
  const w = isoWeek(year, week);
  return isoWeekOf(w.start).year === year ? w : undefined;
}

export function weekLabel(w: IsoWeek): string {
  return `${w.year}-W${String(w.week).padStart(2, "0")}`;
}

export function digestPath(w: IsoWeek): string {
  return `${REPORTS_DIR}/weekly-${w.year}-${String(w.week).padStart(2, "0")}.md`;
}

const inWeek = (iso: string, w: IsoWeek): boolean => {
  const t = Date.parse(iso);
  return t >= w.start.getTime() && t < w.end.getTime();
};
const day = (iso: string): string => iso.slice(0, 10);

// ---- sources ----

export interface DigestSources {
  workItems: WorkItem[];
  usage: UsageEntry[];
  fingerprints: Fingerprint[];
  prevention: PreventionRecord[];
  provenance: Provenance[];
}

export interface DigestPaths {
  stateDir: string;
  usageLog: string;
  fingerprints: string;
  prevention: string;
  provenanceDir: string;
}

export function repoDigestPaths(root: string): DigestPaths {
  return {
    stateDir: join(root, STATE_DIR),
    usageLog: usageLogFile(usageRoot(root)),
    fingerprints: join(root, FINGERPRINTS_PATH),
    prevention: join(root, PREVENTION_PATH),
    provenanceDir: join(root, PROVENANCE_DIR),
  };
}

async function jsonFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => /^[0-9]+\.json$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** Load every source. Missing files or folders count as empty; bad records throw. */
export async function loadDigestSources(p: DigestPaths): Promise<DigestSources> {
  const workItems: WorkItem[] = [];
  for (const f of await jsonFiles(p.stateDir)) {
    const item = await loadWorkItem(p.stateDir, `#${parseInt(f)}` as WorkItemId);
    if (item) workItems.push(item);
  }
  const provenance: Provenance[] = [];
  for (const f of await jsonFiles(p.provenanceDir)) {
    const r = validate("provenance", JSON.parse(await readFile(join(p.provenanceDir, f), "utf8")));
    if (!r.ok) throw new Error(`${join(p.provenanceDir, f)}: ${r.errors.join("; ")}`);
    provenance.push(r.value);
  }
  const [usage, fingerprints, prevention] = await Promise.all([
    readUsage(p.usageLog),
    readFingerprintStore(p.fingerprints),
    readPreventionStore(p.prevention),
  ]);
  return { workItems, usage, fingerprints, prevention, provenance };
}

// ---- digest ----

export interface ShippedItem {
  work_item: WorkItemId;
  merged_at: string;
  tier?: string;
  owner?: string;
  merge_approver?: string;
  summary?: string;
}

export interface HumanAction {
  at: string;
  work_item: WorkItemId;
  action: string;
}

export interface EscalationLine {
  at: string;
  work_item: WorkItemId;
  reason: string;
  detail: string;
  outcome: string;
}

export interface RecurrenceLine {
  category: string;
  area: string;
  this_week: number;
  total: number;
  action: RecurrenceAction;
  next_step?: string;
}

export interface CostLine {
  work_item: WorkItemId;
  runs: number;
  tokens: number;
  cost_usd: number;
  /** Runs that recorded a cost. */
  costed_runs: number;
  not_ok: string[];
}

/** Time spent waiting on one kind of limit this week (#138). */
export interface PausedLine {
  cause: PauseCause;
  times: number;
  /** Hours inside the week, added up over all items, to one decimal place. */
  hours: number;
  work_items: WorkItemId[];
  still_paused: WorkItemId[];
}

export interface Digest {
  week: IsoWeek;
  shipped: ShippedItem[];
  agentRuns: { total: number; byStage: Record<string, number> };
  orchestratorTransitions: number;
  humanActions: HumanAction[];
  escalations: EscalationLine[];
  paused: PausedLine[];
  recurrences: RecurrenceLine[];
  cost: {
    runs: number;
    tokens: number;
    cost_usd: number;
    runsWithoutCost: number;
    capHits: number;
    byWorkItem: CostLine[];
    byModel: Record<string, number>;
  };
  risks: string[];
}

/** Events a human makes (ADR 0010: humans merge in v1; #32: only humans resolve blocks). */
const HUMAN_EVENTS = new Set<HistoryEntry["event"]>(["merged", "resume", "abandon"]);

const byId = (a: { work_item: WorkItemId }, b: { work_item: WorkItemId }): number =>
  Number(a.work_item.slice(1)) - Number(b.work_item.slice(1));

function blockReason(note: string | undefined): { reason: string; detail: string } {
  const i = note?.indexOf(": ") ?? -1;
  return note && i > 0 ? { reason: note.slice(0, i), detail: note.slice(i + 2) } : { reason: "unknown", detail: note ?? "" };
}

function pausedTime(items: readonly WorkItem[], week: IsoWeek, now: Date): PausedLine[] {
  const spans = items.flatMap((i) => [
    ...(i.pauses ?? []).map((p) => ({ id: i.id, cause: p.cause, from: Date.parse(p.paused_at), to: Date.parse(p.ended_at), open: false })),
    ...(i.paused ? [{ id: i.id, cause: i.paused.cause, from: Date.parse(i.paused.at), to: now.getTime(), open: true }] : []),
  ]).filter((s) => s.from < week.end.getTime() && (s.open || s.to > week.start.getTime()));
  return PAUSE_CAUSES.flatMap((cause): PausedLine[] => {
    const mine = spans.filter((s) => s.cause === cause);
    if (!mine.length) return [];
    const ms = mine.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, week.end.getTime()) - Math.max(s.from, week.start.getTime())), 0);
    return [{
      cause, times: mine.length, hours: Math.round(ms / 360_000) / 10,
      work_items: [...new Set(mine.map((s) => s.id))], still_paused: mine.filter((s) => s.open).map((s) => s.id),
    }];
  });
}

type RecurrenceConfig = Parameters<typeof analyseRecurrence>[2];

export function buildDigest(src: DigestSources, week: IsoWeek, config: FactoryConfig | RecurrenceConfig, now: Date = new Date()): Digest {
  const prov = new Map(src.provenance.map((p) => [p.work_item, p]));
  const items = [...src.workItems].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));

  // Shipped, human actions, escalations: from history entries inside the week.
  const shipped: ShippedItem[] = [];
  const humanActions: HumanAction[] = [];
  const escalations: EscalationLine[] = [];
  let orchestratorTransitions = 0;
  for (const item of items) {
    const p = prov.get(item.id);
    for (const [i, h] of item.history.entries()) {
      if (!inWeek(h.at, week)) continue;
      if (h.event === "plan_ready" && p?.plan?.approver) {
        humanActions.push({ at: h.at, work_item: item.id, action: `plan approved by ${p.plan.approver}` });
      }
      if (HUMAN_EVENTS.has(h.event)) {
        const action = h.event === "merged" ? `merged by ${p?.merge_approver ?? "a human (approver not recorded)"}` : (h.note ?? h.event);
        humanActions.push({ at: h.at, work_item: item.id, action });
      } else {
        orchestratorTransitions++;
      }
      if (h.event === "merged") {
        shipped.push({
          work_item: item.id,
          merged_at: h.at,
          tier: p?.risk.tier ?? item.risk_tier,
          owner: p?.owner,
          merge_approver: p?.merge_approver,
          summary: p?.summary,
        });
      }
      if (h.to === "blocked") {
        const { reason, detail } = blockReason(h.note);
        const later = item.history.slice(i + 1).find((x) => x.from === "blocked");
        const outcome = later
          ? `${later.event === "resume" ? "resumed" : "abandoned"} ${day(later.at)}`
          : item.state === "blocked" ? "still blocked" : "left blocked";
        escalations.push({ at: h.at, work_item: item.id, reason, detail, outcome });
      }
    }
  }
  humanActions.sort((a, b) => a.at.localeCompare(b.at));

  // Recurrences: groups as they stood at the end of the week, with occurrences this week.
  const until = src.fingerprints.filter((f) => Date.parse(f.date) < week.end.getTime());
  const report = analyseRecurrence(until, src.prevention.filter((r) => Date.parse(r.landed) < week.end.getTime()), config);
  const recurrences: RecurrenceLine[] = [];
  for (const g of report.groups) {
    const thisWeek = until.filter(
      (f) => groupKey(f.category, f.area) === g.key && inWeek(`${f.date}T00:00:00Z`, week),
    ).length;
    if (thisWeek === 0) continue;
    recurrences.push({
      category: g.category,
      area: g.area,
      this_week: thisWeek,
      total: g.occurrences,
      action: g.action,
      ...(g.suggested_step ? { next_step: g.suggested_step } : {}),
    });
  }
  recurrences.sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));

  // Cost: usage entries inside the week.
  const runs = src.usage.filter((u) => inWeek(u.timestamp, week) && !isPauseEvent(u));
  const byStage: Record<string, number> = {};
  const byModel: Record<string, number> = {};
  const perItem = new Map<WorkItemId, CostLine>();
  let tokens = 0, cost = 0, runsWithoutCost = 0, capHits = 0;
  for (const u of runs) {
    const t = cappedTokens(u.tokens);
    tokens += t;
    cost += u.cost_usd ?? 0;
    if (u.cost_usd === undefined) runsWithoutCost++;
    if (u.outcome === "cap-hit") capHits++;
    byStage[u.stage] = (byStage[u.stage] ?? 0) + 1;
    byModel[u.model] = (byModel[u.model] ?? 0) + t;
    const line = perItem.get(u.work_item) ?? { work_item: u.work_item, runs: 0, tokens: 0, cost_usd: 0, costed_runs: 0, not_ok: [] };
    line.runs++;
    line.tokens += t;
    line.cost_usd += u.cost_usd ?? 0;
    if (u.cost_usd !== undefined) line.costed_runs++;
    if (u.outcome !== "ok") line.not_ok.push(u.outcome);
    perItem.set(u.work_item, line);
  }

  // Open risks: current state, plus what this week's records flag.
  const risks: string[] = [];
  for (const item of items) {
    if (item.state === "blocked" && item.blocked) {
      risks.push(`${item.id} is blocked (${item.blocked.reason}): ${item.blocked.detail}`);
    } else if (item.paused) {
      const p = item.paused;
      risks.push(`${item.id} is paused (${p.cause}) and ${p.resume_at ? `carries on after ${p.resume_at}` : "needs a person to resume it"}`);
    } else if (item.risk_tier === "high" && item.state !== "merged" && item.state !== "abandoned") {
      risks.push(`${item.id} is high risk and still open (${item.state}); the owner restates the summary before merge`);
    }
  }
  for (const r of recurrences) {
    if (r.action === "prevention" || r.action === "reopen") {
      risks.push(`${r.category} in ${r.area} keeps recurring (${r.total} times): ${r.next_step ?? r.action}`);
    }
  }
  for (const s of shipped) {
    for (const d of prov.get(s.work_item)?.deferred ?? []) risks.push(`${s.work_item} deferred: ${d}`);
  }

  return {
    week,
    shipped,
    agentRuns: { total: runs.length, byStage },
    orchestratorTransitions,
    humanActions,
    escalations,
    paused: pausedTime(items, week, now),
    recurrences,
    cost: {
      runs: runs.length,
      tokens,
      cost_usd: Math.round(cost * 100) / 100,
      runsWithoutCost,
      capHits,
      byWorkItem: [...perItem.values()].sort(byId).map((l) => ({ ...l, cost_usd: Math.round(l.cost_usd * 100) / 100 })),
      byModel,
    },
    risks,
  };
}

// ---- render ----

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const n = (x: number): string => x.toLocaleString("en-GB");
const usd = (x: number): string => `$${x.toFixed(2)}`;
const counts = (r: Record<string, number>): string =>
  Object.entries(r).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(", ") || "none";

export function renderDigest(d: Digest): string {
  const last = new Date(d.week.end.getTime() - DAY).toISOString().slice(0, 10);
  const out: string[] = [
    `# Weekly digest ${weekLabel(d.week)}`,
    "",
    `${d.week.start.toISOString().slice(0, 10)} to ${last} (UTC). Generated from orchestrator records; no model calls.`,
    "",
    "> Human review (~5 min): read it, fix anything wrong, then sign off below.",
    "",
    "## Shipped",
    "",
  ];
  if (d.shipped.length === 0) out.push("Nothing merged this week.");
  else {
    out.push("| Work item | Merged | Tier | Owner | Summary |", "|---|---|---|---|---|");
    for (const s of d.shipped) {
      out.push(`| ${s.work_item} | ${day(s.merged_at)} | ${s.tier ?? "?"} | ${s.owner ?? "not recorded"} | ${cell(s.summary ?? "no provenance record")} |`);
    }
  }

  const humansByKind = d.humanActions.length;
  out.push(
    "",
    "## Agent vs human actions",
    "",
    "| Who | Count | Detail |",
    "|---|---|---|",
    `| Agents | ${d.agentRuns.total} runs | ${counts(d.agentRuns.byStage)} |`,
    `| Orchestrator | ${d.orchestratorTransitions} state changes | by rule, from agent and check results |`,
    `| Humans | ${humansByKind} actions | plan approvals, block resolutions, merges |`,
    "",
  );
  if (d.humanActions.length) {
    out.push("Human actions:", "");
    for (const h of d.humanActions) out.push(`- ${day(h.at)} ${h.work_item}: ${h.action}`);
  }

  out.push("", "## Escalations", "");
  if (d.escalations.length === 0) out.push("None this week.");
  else {
    out.push("| Work item | Date | Reason | Detail | Outcome |", "|---|---|---|---|---|");
    for (const e of d.escalations) out.push(`| ${e.work_item} | ${day(e.at)} | ${e.reason} | ${cell(e.detail)} | ${e.outcome} |`);
  }

  out.push("", "## Paused", "");
  if (d.paused.length === 0) out.push("Nothing waited on a limit this week.");
  else {
    out.push("| Cause | Times | Hours | Work items | Still paused |", "|---|---|---|---|---|");
    for (const p of d.paused) out.push(`| ${p.cause} | ${p.times} | ${p.hours} | ${p.work_items.join(", ")} | ${p.still_paused.join(", ") || "-"} |`);
  }

  out.push("", "## Recurrences", "");
  if (d.recurrences.length === 0) out.push("No fingerprints recorded this week.");
  else {
    out.push("| Category | Area | This week | Total | Action | Next step |", "|---|---|---|---|---|---|");
    for (const r of d.recurrences) {
      out.push(`| ${r.category} | ${r.area} | ${r.this_week} | ${r.total} | ${r.action} | ${cell(r.next_step ?? "-")} |`);
    }
  }

  const c = d.cost;
  out.push(
    "",
    "## Cost",
    "",
    `${c.runs} runs, ${n(c.tokens)} capped tokens, ${usd(c.cost_usd)} recorded` +
      (c.runsWithoutCost ? ` (${c.runsWithoutCost} run${c.runsWithoutCost === 1 ? "" : "s"} with no cost recorded)` : "") +
      `. Cap hits: ${c.capHits}. Tokens by model: ${Object.entries(c.byModel).sort(([a], [b]) => a.localeCompare(b)).map(([m, t]) => `${m} ${n(t)}`).join(", ") || "none"}.`,
  );
  if (c.byWorkItem.length) {
    out.push("", "| Work item | Runs | Tokens | Cost | Not ok |", "|---|---|---|---|---|");
    for (const l of c.byWorkItem) {
      out.push(`| ${l.work_item} | ${l.runs} | ${n(l.tokens)} | ${l.costed_runs ? usd(l.cost_usd) : "not recorded"} | ${l.not_ok.join(", ") || "-"} |`);
    }
  }

  out.push("", "## Open risks", "");
  if (d.risks.length === 0) out.push("None recorded.");
  else for (const r of d.risks) out.push(`- ${r}`);

  out.push("", "## Sign-off", "", "Reviewed by: ______  Date: ______", "");
  return out.join("\n");
}
