// Usage logging and cost caps (#16, design §11).
// Each run appends one line to `.factory/usage.jsonl` (the usage-entry contract).
// The cap is per work item: tokens across all of its runs count against
// `caps.max_tokens_per_task`. Hitting the cap gives a `guard_tripped` cost-cap
// event for the orchestrator, which blocks and escalates the item (§7).
// This module never changes work-item state itself.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FactoryConfig } from "./config.js";
import { validate, validateJsonl, type UsageEntry, type WorkItemId } from "./contracts.js";
import type { WorkEvent } from "./state.js";

export const USAGE_LOG = ".factory/usage.jsonl";

/**
 * Tokens that count against the cap: input + output + cache writes.
 * Cache reads are left out on purpose. Stable prompt prefixes (§11) make them
 * large but cheap, and counting them would punish the caching the design asks for.
 */
export function cappedTokens(tokens: UsageEntry["tokens"]): number {
  return tokens.input + tokens.output + (tokens.cache_write ?? 0);
}

/** Read and validate the usage log. A missing file is an empty log. Throws on a bad line. */
export async function readUsage(file: string): Promise<UsageEntry[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const r = validateJsonl("usage-entry", text);
  if (!r.ok) throw new Error(`${file}: ${r.errors.join("; ")}`);
  return r.value;
}

/** Validate one entry and append it as a single line. */
export async function appendUsage(file: string, entry: UsageEntry): Promise<void> {
  const r = validate("usage-entry", entry);
  if (!r.ok) throw new Error(`invalid usage entry: ${r.errors.join("; ")}`);
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(entry)}\n`, "utf8");
}

/** Capped tokens spent so far on one work item. */
export function workItemTokens(entries: readonly UsageEntry[], id: WorkItemId): number {
  return entries.filter((e) => e.work_item === id).reduce((sum, e) => sum + cappedTokens(e.tokens), 0);
}

/** A cost-cap event once `total` reaches the cap, otherwise `undefined`. */
export function checkCap(id: WorkItemId, total: number, config: FactoryConfig): WorkEvent | undefined {
  const cap = config.caps.max_tokens_per_task;
  if (total < cap) return undefined;
  return {
    type: "guard_tripped",
    guard: "cost-cap",
    detail: `${id} used ${total} tokens; cap is ${cap} (caps.max_tokens_per_task)`,
  };
}

export interface RecordResult {
  /** The line written. Its outcome is `cap-hit` if this run reached the cap and would otherwise be `ok`. */
  entry: UsageEntry;
  total_tokens: number;
  cap: number;
  /** Present when the cap is hit: send it to the orchestrator. */
  event?: WorkEvent;
}

/** Append one run and check the work item's total against its cap. */
export async function recordUsage(file: string, entry: UsageEntry, config: FactoryConfig): Promise<RecordResult> {
  const before = workItemTokens(await readUsage(file), entry.work_item);
  const total = before + cappedTokens(entry.tokens);
  const event = checkCap(entry.work_item, total, config);
  const written: UsageEntry = event && entry.outcome === "ok" ? { ...entry, outcome: "cap-hit" } : entry;
  await appendUsage(file, written);
  return {
    entry: written,
    total_tokens: total,
    cap: config.caps.max_tokens_per_task,
    ...(event ? { event } : {}),
  };
}

export interface UsageSummary {
  runs: number;
  /** Capped tokens across all runs (see `cappedTokens`). */
  tokens: number;
  by_outcome: Partial<Record<UsageEntry["outcome"], number>>;
  /** Runs recorded without readable token usage (#52). Their tokens are unknown, so `tokens` is a lower bound when this is above 0. */
  usage_unknown: number;
}

/** Totals for reports such as the weekly digest (design §10–11). Runs with unknown usage are counted, not dropped. */
export function summariseUsage(entries: readonly UsageEntry[]): UsageSummary {
  const by_outcome: UsageSummary["by_outcome"] = {};
  let tokens = 0;
  for (const e of entries) {
    by_outcome[e.outcome] = (by_outcome[e.outcome] ?? 0) + 1;
    tokens += cappedTokens(e.tokens);
  }
  return { runs: entries.length, tokens, by_outcome, usage_unknown: by_outcome.usage_unknown ?? 0 };
}
