// Argument parsing for `usage record` (#16). Kept apart from the bin so it can be tested.
import { parseArgs } from "node:util";
import type { UsageEntry, WorkItemId } from "./contracts.js";

export const USAGE_RECORD_HELP =
  "usage: usage record --task '#<n>' --stage <stage> --model <model> --input <n> --output <n> " +
  "--outcome <outcome> [--name <text>] [--cache-read <n>] [--cache-write <n>] [--context <a,b>] " +
  "[--cost-usd <x>] [repoRoot]";

const ISSUE_STORE_HELP = "--store issue --repo <owner/name> [--factory-logins a,b]";
export const USAGE_CHECK_HELP = `usage: usage check --task '#<n>' [--config <file>] [${ISSUE_STORE_HELP}] [repoRoot]`;
export const USAGE_RECORD_REPLY_HELP =
  `usage: usage record-reply --task '#<n>' --stage <stage> --model <model> --reply <reply.json> [--limit <limit.json>] [--failure <failure.json>] [--name <id>] ${ISSUE_STORE_HELP}`;

/** Where usage records live: `file` (default) is the repo's log, `issue` the work item's issue (#132). */
export interface UsageStoreArgs {
  store?: string;
  repo?: string;
  factoryLogins?: string[];
}

const STORE_OPTIONS = { store: { type: "string" }, repo: { type: "string" }, "factory-logins": { type: "string" } } as const;

function storeArgs(values: Record<string, string | undefined>): UsageStoreArgs {
  return {
    ...(values.store ? { store: values.store } : {}),
    ...(values.repo ? { repo: values.repo } : {}),
    ...(values["factory-logins"] ? { factoryLogins: values["factory-logins"].split(",").map((s) => s.trim()).filter(Boolean) } : {}),
  };
}

export type ParsedCheck =
  | ({ ok: true; work_item: WorkItemId; repoRoot?: string; config?: string } & UsageStoreArgs)
  | { ok: false; error: string };

/** Parse `check` arguments (without the subcommand): the work item to check before a call (#71). */
export function parseCheckArgs(argv: readonly string[]): ParsedCheck {
  let values: Record<string, string | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { task: { type: "string" }, config: { type: "string" }, ...STORE_OPTIONS } }));
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  if (!values.task || !/^#[0-9]+$/.test(values.task)) return { ok: false, error: "--task must be a work-item id like '#71'" };
  if (values.store && values.store !== "file" && values.store !== "issue") return { ok: false, error: "--store must be one of file, issue" };
  if (positionals.length > 1) return { ok: false, error: "at most one repoRoot" };
  return {
    ok: true,
    ...storeArgs(values),
    work_item: values.task as WorkItemId,
    ...(positionals[0] ? { repoRoot: positionals[0] } : {}),
    ...(values.config ? { config: values.config } : {}),
  };
}

export type ParsedRecordReply =
  | ({ ok: true; run: Pick<UsageEntry, "work_item" | "stage" | "task" | "model">; reply: string; /** What `pause run` wrote, if the run stopped on a limit (#138). */ limit?: string; /** Why it failed, if it did (#164). */ failure?: string } & UsageStoreArgs)
  | { ok: false; error: string };

/** Parse `record-reply` arguments: the run to record and the file holding the agent's JSON reply (#132). */
export function parseRecordReplyArgs(argv: readonly string[]): ParsedRecordReply {
  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: { task: { type: "string" }, stage: { type: "string" }, model: { type: "string" }, reply: { type: "string" }, limit: { type: "string" }, failure: { type: "string" }, name: { type: "string" }, ...STORE_OPTIONS },
    }));
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const { task, stage, model, reply } = values;
  if (!task || !/^#[0-9]+$/.test(task)) return { ok: false, error: "--task must be a work-item id like '#71'" };
  if (!stage || !model || !reply) return { ok: false, error: "record-reply needs --stage, --model and --reply" };
  if (values.store !== "issue") return { ok: false, error: "record-reply only writes to --store issue" };
  return { ok: true, run: { work_item: task as WorkItemId, stage: stage as UsageEntry["stage"], task: values.name ?? stage, model }, reply, ...(values.failure ? { failure: values.failure } : {}), ...(values.limit ? { limit: values.limit } : {}), ...storeArgs(values) };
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
