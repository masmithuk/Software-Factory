// Cost cap before every subagent dispatch (#116, design §11, #71).
// PreToolUse on the dispatch tools (Task / Agent). Counts the work item's capped tokens in
// .factory/usage.jsonl, including the rows the usage-recorder hook writes, and blocks the
// dispatch at or over `caps.max_tokens_per_task`. The block message carries the same
// `guard_tripped` cost-cap event as `usage check`, for the agent to hand to the orchestrator.
// A safety hook: it fails closed (ADR 0012). A log or config it can't read blocks the call.
// Mirrors cappedTokens / checkCap in orchestrator/src/usage.ts; tests guard against drift.
import { join } from "node:path";
import { defaultProjectRoot } from "./protected-paths.js";
import { allow, block, str, type HookInput, type HookResult } from "./types.js";
import { activeWorkItem, realFs, type WorkItemFs, type WorkItemId } from "./work-item.js";

const HOOK = "cost-cap";

/** Tools that start a model run. Claude Code has called the subagent tool both names. */
export const DISPATCH_TOOLS = ["Task", "Agent"] as const;

export const CONFIG_FILE = ".factory/config.yml";
/** Mirrors USAGE_LOG in orchestrator/src/usage.ts and usage-recorder's record.ts. */
export const USAGE_LOG = ".factory/usage.jsonl";
/** Mirrors DEFAULT_CONFIG.caps.max_tokens_per_task in orchestrator/src/config.ts. */
export const DEFAULT_MAX_TOKENS_PER_TASK = 200_000;

const indentOf = (line: string) => line.length - line.trimStart().length;
const isBlank = (line: string) => /^\s*(#.*)?$/.test(line);
const stripComment = (s: string) => s.replace(/\s+#.*$/, "").trim();
const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "");

function toCap(raw: string): number {
  const value = unquote(raw);
  if (!/^[0-9]+$/.test(value) || Number(value) <= 0) {
    throw new Error(`caps.max_tokens_per_task must be a whole number above 0, got "${value}"`);
  }
  return Number(value);
}

/**
 * Reads `caps.max_tokens_per_task` from .factory/config.yml without a YAML dependency (ADR 0012).
 * Undefined when the setting is absent (the caller uses the default). Throws when it is present
 * but not a positive whole number, so the hook can refuse rather than guess.
 */
export function parseMaxTokensPerTask(yaml: string | undefined): number | undefined {
  if (!yaml) return undefined;
  const lines = yaml.split(/\r?\n/);
  const caps = lines.findIndex((l) => /^caps:(\s|$)/.test(l));
  if (caps < 0) return undefined;
  const rest = stripComment(lines[caps]!.replace(/^caps:/, ""));
  if (rest.startsWith("{")) {
    const m = /(?:^\{|,)\s*max_tokens_per_task\s*:\s*([^,}]+)/.exec(rest);
    return m ? toCap(m[1]!) : undefined;
  }
  let childIndent = -1;
  for (let i = caps + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isBlank(line)) continue;
    const ind = indentOf(line);
    if (ind === 0) break; // left the caps section
    if (childIndent < 0) childIndent = ind;
    if (ind !== childIndent) continue;
    const m = /^\s*max_tokens_per_task:(.*)$/.exec(line);
    if (m) return toCap(stripComment(m[1]!));
  }
  return undefined;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** Capped tokens for one work item: input + output + cache writes; cache reads are left out (§11). */
export function workItemTokens(log: string, id: WorkItemId): number {
  let total = 0;
  log.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`${USAGE_LOG} line ${i + 1} is not JSON`);
    }
    const r = row as { work_item?: unknown; tokens?: { input?: unknown; output?: unknown; cache_write?: unknown } } | null;
    const t = r?.tokens;
    if (
      typeof r !== "object" || r === null || Array.isArray(r) || typeof r.work_item !== "string" ||
      typeof t !== "object" || t === null || !isCount(t.input) || !isCount(t.output) ||
      (t.cache_write !== undefined && !isCount(t.cache_write))
    ) {
      throw new Error(`${USAGE_LOG} line ${i + 1} is not a usage row`);
    }
    if (r.work_item === id) total += t.input + t.output + ((t.cache_write as number | undefined) ?? 0);
  });
  return total;
}

export interface CostCapDeps extends WorkItemFs {
  projectRoot?: (cwd: string) => string | undefined;
}

const fsDeps: CostCapDeps = { ...realFs, projectRoot: defaultProjectRoot };

function refuse(tool: string, event: { detail: string }): HookResult {
  const json = JSON.stringify({ type: "guard_tripped", guard: "cost-cap", detail: event.detail });
  return block(
    HOOK,
    `Blocked ${tool}: ${event.detail}. Do not dispatch any more model work for this item. ` +
      `Send this event to the orchestrator and stop: ${json}`,
  );
}

export function costCap(input: HookInput, deps: CostCapDeps = fsDeps): HookResult {
  const tool = input.tool_name ?? "";
  if (!(DISPATCH_TOOLS as readonly string[]).includes(tool)) return allow;
  const cwd = input.cwd ?? process.cwd();
  const root = (deps.projectRoot ?? defaultProjectRoot)(cwd);
  if (!root) {
    return block(HOOK, `Blocked ${tool}: could not find the project root from ${cwd}, so the cost cap can't be checked.`);
  }
  const id = activeWorkItem(root, deps);
  // No work item (e.g. a docs/<topic> branch outside the factory loop): the recorder writes no
  // rows either, so there is no per-item cap to count against.
  if (!id) return allow;

  let cap: number;
  let total: number;
  try {
    cap = parseMaxTokensPerTask(deps.readFile(join(root, CONFIG_FILE))) ?? DEFAULT_MAX_TOKENS_PER_TASK;
    total = workItemTokens(deps.readFile(join(root, USAGE_LOG)) ?? "", id);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return refuse(tool, { detail: `could not check ${id} against its cap, so the call was refused: ${why}` });
  }
  if (total < cap) return allow;
  const subagent = str(input.tool_input?.subagent_type);
  return refuse(subagent ? `${tool} (${subagent})` : tool, { detail: `${id} used ${total} tokens; cap is ${cap} (caps.max_tokens_per_task)` });
}
