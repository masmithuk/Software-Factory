// Argument parsing for `usage record` (#16). Kept apart from the bin so it can be tested.
import { parseArgs } from "node:util";
import type { UsageEntry, WorkItemId } from "./contracts.js";

export const USAGE_RECORD_HELP =
  "usage: usage record --task '#<n>' --stage <stage> --model <model> --input <n> --output <n> " +
  "--outcome <outcome> [--name <text>] [--cache-read <n>] [--cache-write <n>] [--context <a,b>] " +
  "[--cost-usd <x>] [repoRoot]";

export const USAGE_CHECK_HELP = "usage: usage check --task '#<n>' [--config <file>] [repoRoot]";

export type ParsedCheck =
  | { ok: true; work_item: WorkItemId; repoRoot?: string; config?: string }
  | { ok: false; error: string };

/** Parse `check` arguments (without the subcommand): the work item to check before a call (#71). */
export function parseCheckArgs(argv: readonly string[]): ParsedCheck {
  let values: Record<string, string | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { task: { type: "string" }, config: { type: "string" } } }));
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  if (!values.task || !/^#[0-9]+$/.test(values.task)) return { ok: false, error: "--task must be a work-item id like '#71'" };
  if (positionals.length > 1) return { ok: false, error: "at most one repoRoot" };
  return {
    ok: true,
    work_item: values.task as WorkItemId,
    ...(positionals[0] ? { repoRoot: positionals[0] } : {}),
    ...(values.config ? { config: values.config } : {}),
  };
}

export type ParsedRecord =
  | { ok: true; entry: UsageEntry; repoRoot?: string }
  | { ok: false; error: string };

const REQUIRED = ["task", "stage", "model", "input", "output", "outcome"] as const;

/**
 * Parse `record` arguments (without the subcommand) into a usage entry.
 * `--task` is the work-item id the cap counts against; `--name` fills the entry's
 * `task` id (a short slug; the contract rejects free text, #75) and defaults to the stage. The result is not yet checked
 * against the contract: `recordUsage` does that, so the CLI and library share one check.
 */
export function parseRecordArgs(argv: readonly string[], now: Date = new Date()): ParsedRecord {
  let values: Record<string, string | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        task: { type: "string" },
        name: { type: "string" },
        stage: { type: "string" },
        model: { type: "string" },
        input: { type: "string" },
        output: { type: "string" },
        outcome: { type: "string" },
        "cache-read": { type: "string" },
        "cache-write": { type: "string" },
        context: { type: "string" },
        "cost-usd": { type: "string" },
      },
    }));
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }

  const missing = REQUIRED.filter((k) => values[k] === undefined);
  if (missing.length) return { ok: false, error: `missing ${missing.map((k) => `--${k}`).join(", ")}` };
  if (positionals.length > 1) return { ok: false, error: "at most one repoRoot" };

  const ints: Record<string, number | undefined> = {};
  for (const k of ["input", "output", "cache-read", "cache-write"]) {
    const raw = values[k];
    if (raw === undefined) continue;
    if (!/^[0-9]+$/.test(raw)) return { ok: false, error: `--${k} must be a whole number` };
    ints[k] = Number(raw);
  }
  let cost: number | undefined;
  if (values["cost-usd"] !== undefined) {
    cost = Number(values["cost-usd"]);
    if (!Number.isFinite(cost)) return { ok: false, error: "--cost-usd must be a number" };
  }

  const entry = {
    timestamp: now.toISOString(),
    work_item: values.task,
    stage: values.stage,
    task: values.name ?? values.stage,
    model: values.model,
    tokens: {
      input: ints.input,
      output: ints.output,
      ...(ints["cache-read"] !== undefined ? { cache_read: ints["cache-read"] } : {}),
      ...(ints["cache-write"] !== undefined ? { cache_write: ints["cache-write"] } : {}),
    },
    ...(values.context
      ? { context_loaded: values.context.split(",").map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(cost !== undefined ? { cost_usd: cost } : {}),
    outcome: values.outcome,
  } as UsageEntry;

  return { ok: true, entry, ...(positionals[0] ? { repoRoot: positionals[0] } : {}) };
}
