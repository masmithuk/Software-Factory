// Cost cap before every tool that starts or resumes a model run (#116, #144, design §11, #71).
// PreToolUse. Counts the work item's capped tokens in the usage log, which the usage-recorder hook
// writes outside the project (usage-log.ts), and blocks the call at or over
// `caps.max_tokens_per_task` as merged on origin's default branch (trusted-file.ts): agents can
// write neither (#142, ADR 0016). The block message carries the same `guard_tripped` cost-cap event
// as `usage check`, for the agent to hand to the orchestrator.
// A safety hook: it fails closed (ADR 0012). A log, config or work item it can't read blocks the call (#143).
// Mirrors cappedTokens / checkCap in orchestrator/src/usage.ts; tests guard against drift.
import { checkTool, toolsOfKind } from "./tools.js";
import { readTrusted } from "./trusted-file.js";
import { allow, block, str, type HookInput, type HookResult } from "./types.js";
import { usageLogFile, usageRoot } from "./usage-log.js";
import { activeWorkItem, realFs, type WorkItemFs, type WorkItemId } from "./work-item.js";

const HOOK = "cost-cap";

/** Tools that start or resume a model run. */
export const DISPATCH_TOOLS = toolsOfKind("dispatch");

export const CONFIG_FILE = ".factory/config.yml";
/** Mirrors DEFAULT_CONFIG.caps.max_tokens_per_task in orchestrator/src/config.ts. */
export const DEFAULT_MAX_TOKENS_PER_TASK = 200_000;

const indentOf = (line: string) => line.length - line.trimStart().length;
const stripComment = (s: string) => s.replace(/(^|\s)#.*$/, "").trimEnd();
const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "");

function toCap(raw: string): number {
  const value = unquote(raw);
  if (!/^[0-9]+$/.test(value) || Number(value) <= 0) {
    throw new Error(`caps.max_tokens_per_task must be a whole number above 0, got "${value}"`);
  }
  return Number(value);
}

const CAPS_KEY = /^(["']?)caps\1\s*:(?=\s|$)/;
const CAP_KEY = /^\s*(["']?)max_tokens_per_task\1\s*:(?=\s|$)/;
const INLINE_CAP_KEY = /(?:^\{|,)\s*(["']?)max_tokens_per_task\1\s*:\s*([^,}]+)/;

/**
 * Reads `caps.max_tokens_per_task` from .factory/config.yml without a YAML dependency (ADR 0012).
 * Understands plain and quoted keys, in block style or `{ }`. Undefined when the setting
 * is absent (the caller uses the default). Throws when it may be there in a form this can't read,
 * or isn't a positive whole number, so the hook refuses rather than guesses (#143).
 */
export function parseMaxTokensPerTask(yaml: string | undefined): number | undefined {
  if (!yaml) return undefined;
  const raw = yaml.split(/\r?\n/);
  const lines = raw.map(stripComment);
  const found: number[] = [];
  const sections = lines.flatMap((l, i) => (CAPS_KEY.test(l) ? [i] : []));
  for (const at of sections) {
    const rest = lines[at]!.replace(CAPS_KEY, "").trim();
    const inline = rest.startsWith("{") ? INLINE_CAP_KEY.exec(rest) : null;
    if (inline) found.push(toCap(inline[2]!));
    let childIndent = -1;
    for (const line of lines.slice(at + 1)) {
      if (!line.trim()) continue;
      const ind = indentOf(line);
      if (ind === 0) break; // left the caps section
      if (childIndent < 0) childIndent = ind;
      if (ind === childIndent && CAP_KEY.test(line)) found.push(toCap(line.replace(CAP_KEY, "")));
    }
  }
  // Every mention must be one this understood: an alias or a repeated key isn't.
  // A double-quoted key with an escape can spell the setting without mentioning it.
  // A # after a quote may not be a comment, so what follows it counts too.
  const mentions = lines.map((l, i) => (/["']/.test(l) ? raw[i]! : l)).join("\n").split("max_tokens_per_task").length - 1;
  const escapedKey = lines.some((l) => /"[^"]*\\[^"]*"\s*:/.test(l));
  if (found.length > 1 || mentions !== found.length || sections.length > 1 || escapedKey) {
    throw new Error(`caps.max_tokens_per_task in ${CONFIG_FILE} is written in a way the hook can't read; put it once, on its own line under caps:`);
  }
  return found[0];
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
      throw new Error(`the usage log, line ${i + 1} is not JSON`);
    }
    const r = row as { work_item?: unknown; tokens?: { input?: unknown; output?: unknown; cache_write?: unknown } } | null;
    const t = r?.tokens;
    if (
      typeof r !== "object" || r === null || Array.isArray(r) || typeof r.work_item !== "string" ||
      typeof t !== "object" || t === null || !isCount(t.input) || !isCount(t.output) ||
      (t.cache_write !== undefined && !isCount(t.cache_write))
    ) {
      throw new Error(`the usage log, line ${i + 1} is not a usage row`);
    }
    if (r.work_item === id) total += t.input + t.output + ((t.cache_write as number | undefined) ?? 0);
  });
  return total;
}

export interface CostCapDeps extends WorkItemFs {
  /** The session's project folder; the repo is the nearest one at or above it. */
  projectDir: (cwd: string) => string;
  usageLogFile: (root: string) => string;
  /** `.factory/config.yml` as merged, or undefined if there is none. Throws if it can't tell. */
  trustedConfig: (root: string) => string | undefined;
}

const fsDeps: CostCapDeps = {
  ...realFs,
  // `cwd` follows `cd` (#90), so it only counts when Claude Code doesn't name the project.
  projectDir: (cwd) => usageRoot(process.env.CLAUDE_PROJECT_DIR || cwd),
  usageLogFile,
  trustedConfig: (root) => readTrusted(root, CONFIG_FILE),
};

function refuse(tool: string, detail: string): HookResult {
  const json = JSON.stringify({ type: "guard_tripped", guard: "cost-cap", detail });
  return block(
    HOOK,
    `Blocked ${tool}: ${detail}. Do not dispatch any more model work for this item. ` +
      `Send this event to the orchestrator and stop: ${json}`,
  );
}

export function costCap(input: HookInput, deps: CostCapDeps = fsDeps): HookResult {
  const call = checkTool(input.tool_name, input.tool_input);
  if (!call.ok) return block(HOOK, call.reason);
  if (call.kind !== "dispatch") return allow;
  const { tool } = call;

  let id: WorkItemId | undefined;
  let cap: number;
  let total: number;
  try {
    const root = deps.projectDir(input.cwd ?? process.cwd());
    id = activeWorkItem(root, deps);
    // No work item (e.g. a docs/<topic> branch outside the factory loop): the recorder writes no
    // rows either, so there is no per-item cap to count against.
    if (!id) return allow;
    cap = parseMaxTokensPerTask(deps.trustedConfig(root)) ?? DEFAULT_MAX_TOKENS_PER_TASK;
    total = workItemTokens(deps.readFile(deps.usageLogFile(root)) ?? "", id);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return refuse(tool, `could not check ${id ?? "the work item"} against its cap, so the call was refused: ${why}`);
  }
  if (total < cap) return allow;
  const subagent = str(call.input.subagent_type);
  return refuse(subagent ? `${tool} (${subagent})` : tool, `${id} used ${total} tokens; cap is ${cap} (caps.max_tokens_per_task)`);
}
