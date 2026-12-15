// The factory's own monthly token budget (#138, design §11): `budget.monthly_tokens`, across every work item.
// Reaching it pauses work until the next month, or until the budget is raised in a reviewed config PR.
// It is separate from the per-task cap, which blocks (runaway protection). Pure: changes no state.
import type { FactoryConfig } from "./config.js";
import type { UsageEntry } from "./contracts.js";

export interface BudgetPeriod {
  /** `YYYY-MM`. */
  label: string;
  start: Date;
  /** Start of the next month (exclusive). */
  end: Date;
}

/** The calendar month (UTC) `now` is in. */
export function budgetPeriod(now: Date): BudgetPeriod {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1));
  return { label: start.toISOString().slice(0, 7), start, end: new Date(Date.UTC(y, m + 1, 1)) };
}

export interface BudgetCheck {
  period: string;
  spent: number;
  budget: number;
  /** Nothing more may start this period. */
  over: boolean;
  /** At or past `budget.warn_at_percent`. */
  warn: boolean;
  /** When the next period starts. */
  resume_at: string;
}

/** Tokens that count: input, output and cache writes, as for the per-task cap (see usage.ts). */
const counted = (t: UsageEntry["tokens"]): number => t.input + t.output + (t.cache_write ?? 0);

/** Where this month's spend stands. Undefined when no budget is set. */
export function checkBudget(entries: readonly UsageEntry[], config: FactoryConfig, now: Date): BudgetCheck | undefined {
  const { monthly_tokens: budget, warn_at_percent } = config.budget;
  if (budget === null) return undefined;
  const p = budgetPeriod(now);
  const spent = entries
    .filter((e) => Date.parse(e.timestamp) >= p.start.getTime() && Date.parse(e.timestamp) < p.end.getTime())
    .reduce((sum, e) => sum + counted(e.tokens), 0);
  return {
    period: p.label, spent, budget,
    over: spent >= budget,
    warn: spent * 100 >= budget * warn_at_percent,
    resume_at: p.end.toISOString(),
  };
}
