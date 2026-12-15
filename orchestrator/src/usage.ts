// Usage logging and cost caps (#16, design §11).
// Each run appends one line to the clone's usage log (the usage-entry contract), which lives in the
// user's home folder, where agents can't write (usage-log.ts, #142, ADR 0016).
// The cap is per work item: tokens across all of its runs count against
// `caps.max_tokens_per_task`. Hitting the cap gives a `guard_tripped` cost-cap
// event for the orchestrator, which blocks and escalates the item (§7).
// `assertUnderCap` is the check before each call (#71); `recordUsage` also
// reports the cap after a run it records itself.
// This module never changes work-item state itself.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { checkBudget, type BudgetCheck } from "./budget.js";
import type { FactoryConfig } from "./config.js";
import { validate, validateJsonl, type UsageEntry, type WorkItemId } from "./contracts.js";
import type { WorkEvent } from "./state.js";
import { usageLogFile, usageRoot } from "./usage-log.js";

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

export type CapCheck =
  | { ok: true; total: number; cap: number; /** Set when `budget.monthly_tokens` is. */ budget?: BudgetCheck }
  | { ok: false; /** Unset when the log couldn't be read. */ total?: number; cap: number; budget?: BudgetCheck; event: WorkEvent };

/**
 * Pre-call cap check (#71, design §11): run before every agent dispatch.
 * Reads the usage log for the repo at `repoRoot`, including rows the usage-recorder hook
 * appended directly, and returns the cost-cap event when the work item is at or
 * over `caps.max_tokens_per_task`. Fails closed: if the log can't be read or a
 * line breaks the contract, the call is refused with a cost-cap event too.
 * Then the monthly budget (#138): once it is spent the call is refused with a `pause` event instead.
 */
export async function assertUnderCap(repoRoot: string, id: WorkItemId, config: FactoryConfig, now: Date = new Date()): Promise<CapCheck> {
  const read = async () => readUsage(usageLogFile(usageRoot(repoRoot)));
  return withinBudget(await checkSpend(read, "the usage log", id, config), read, "the usage log", id, config, now);
}

/**
 * `assertUnderCap` for usage read from anywhere, e.g. the work item's issue in CI (#132).
 * `source` names it in the refusal when `read` throws.
 */
export async function checkSpend(
  read: () => Promise<readonly UsageEntry[]>,
  source: string,
  id: WorkItemId,
  config: FactoryConfig,
): Promise<CapCheck> {
  const cap = config.caps.max_tokens_per_task;
  let entries: readonly UsageEntry[];
  try {
    entries = await read();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      cap,
      event: {
        type: "guard_tripped",
        guard: "cost-cap",
        detail: `could not read ${source} to check ${id} against its cap, so the call was refused: ${why}`,
      },
    };
  }
  const total = workItemTokens(entries, id);
  const event = checkCap(id, total, config);
  return event ? { ok: false, total, cap, event } : { ok: true, total, cap };
}

/**
 * Add the monthly budget (#138) to a cap check that passed. `readAll` gives every work item's usage this month.
 * A refused cap check stands: over its cap, an item blocks whatever the budget says.
 * Fails closed: spend that can't be read refuses the call, as for the cap.
 */
export async function withinBudget(
  cap: CapCheck,
  readAll: () => Promise<readonly UsageEntry[]>,
  source: string,
  id: WorkItemId,
  config: FactoryConfig,
  now: Date,
): Promise<CapCheck> {
  if (!cap.ok || config.budget.monthly_tokens === null) return cap;
  let budget: BudgetCheck | undefined;
  try {
    budget = checkBudget(await readAll(), config, now);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    const detail = `could not read ${source} to check the monthly budget before ${id}, so the call was refused: ${why}`;
    return { ...cap, ok: false, event: { type: "guard_tripped", guard: "cost-cap", detail } };
  }
  if (!budget) return cap;
  if (!budget.over) return { ...cap, budget };
  return { ...cap, ok: false, budget, event: { type: "pause", cause: "budget", resume_at: budget.resume_at } };
}

/** A pre-call cap check bound to one repo and config (#116). Pass it to code that calls a model. */
export type CapGuard = (id: WorkItemId) => Promise<CapCheck>;

/** `assertUnderCap` for `repoRoot` and `config`, as a `CapGuard`. */
export function capGuard(repoRoot: string, config: FactoryConfig): CapGuard {
  return (id) => assertUnderCap(repoRoot, id, config);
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
