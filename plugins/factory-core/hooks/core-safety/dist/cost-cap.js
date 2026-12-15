// Cost cap before every tool that starts or resumes a model run (#116, #144, design §11, #71).
// PreToolUse. Counts the work item's capped tokens in the usage log, which the usage-recorder hook
// writes outside the project (usage-log.ts), and blocks the call at or over
// `caps.max_tokens_per_task` as merged on origin's default branch (trusted-file.ts): agents can
// write neither (#142, ADR 0016). The work item comes from the orchestrator's state file, never the
// branch name; work with no ticket shares one total under the same cap (#160, ADR 0018). The block message carries the same `guard_tripped` cost-cap event
// as `usage check`, for the agent to hand to the orchestrator.
// A safety hook: it fails closed (ADR 0012). A log, config or work item it can't read blocks the call (#143).
// Then the monthly budget, if one is set there (#138): once every ticket's spend this month reaches
// `budget.monthly_tokens` the call is blocked with a `pause` event instead.
// Mirrors cappedTokens / checkCap in orchestrator/src/usage.ts; tests guard against drift.
import { checkTool, toolsOfKind } from "./tools.js";
import { readTrusted } from "./trusted-file.js";
import { allow, block, str } from "./types.js";
import { usageLogFile, usageRoot } from "./usage-log.js";
import { activeWorkItem, NO_TICKET, realFs } from "./work-item.js";
const HOOK = "cost-cap";
/** Tools that start or resume a model run. */
export const DISPATCH_TOOLS = toolsOfKind("dispatch");
export const CONFIG_FILE = ".factory/config.yml";
/** Mirrors DEFAULT_CONFIG.caps.max_tokens_per_task in orchestrator/src/config.ts. */
export const DEFAULT_MAX_TOKENS_PER_TASK = 200_000;
const indentOf = (line) => line.length - line.trimStart().length;
const stripComment = (s) => s.replace(/(^|\s)#.*$/, "").trimEnd();
const unquote = (s) => s.trim().replace(/^["']|["']$/g, "");
function positiveWhole(raw, name) {
    const value = unquote(raw);
    if (!/^[0-9]+$/.test(value) || Number(value) <= 0) {
        throw new Error(`${name} must be a whole number above 0, got "${value}"`);
    }
    return Number(value);
}
/**
 * Reads `<section>.<key>` from .factory/config.yml without a YAML dependency (ADR 0012), as raw text.
 * Understands plain and quoted keys, in block style or `{ }`. Undefined when the setting
 * is absent (the caller uses the default). Throws when it may be there in a form this can't read,
 * so the hook refuses rather than guesses (#143).
 */
function readSetting(yaml, section, key) {
    if (!yaml)
        return undefined;
    const sectionKey = new RegExp(`^(["']?)${section}\\1\\s*:(?=\\s|$)`);
    const blockKey = new RegExp(`^\\s*(["']?)${key}\\1\\s*:(?=\\s|$)`);
    const inlineKey = new RegExp(`(?:^\\{|,)\\s*(["']?)${key}\\1\\s*:\\s*([^,}]+)`);
    const raw = yaml.split(/\r?\n/);
    const lines = raw.map(stripComment);
    const found = [];
    const sections = lines.flatMap((l, i) => (sectionKey.test(l) ? [i] : []));
    for (const at of sections) {
        const rest = lines[at].replace(sectionKey, "").trim();
        const inline = rest.startsWith("{") ? inlineKey.exec(rest) : null;
        if (inline)
            found.push(inline[2]);
        let childIndent = -1;
        for (const line of lines.slice(at + 1)) {
            if (!line.trim())
                continue;
            const ind = indentOf(line);
            if (ind === 0)
                break; // left the section
            if (childIndent < 0)
                childIndent = ind;
            if (ind === childIndent && blockKey.test(line))
                found.push(line.replace(blockKey, ""));
        }
    }
    // Every mention must be one this understood: an alias or a repeated key isn't.
    // A double-quoted key with an escape can spell the setting without mentioning it.
    // A # after a quote may not be a comment, so what follows it counts too.
    const mentions = lines.map((l, i) => (/["']/.test(l) ? raw[i] : l)).join("\n").split(key).length - 1;
    const escapedKey = lines.some((l) => /"[^"]*\\[^"]*"\s*:/.test(l));
    if (found.length > 1 || mentions !== found.length || sections.length > 1 || escapedKey) {
        throw new Error(`${section}.${key} in ${CONFIG_FILE} is written in a way the hook can't read; put it once, on its own line under ${section}:`);
    }
    return found[0];
}
/** `caps.max_tokens_per_task`. Throws unless it is absent or a positive whole number. */
export function parseMaxTokensPerTask(yaml) {
    const raw = readSetting(yaml, "caps", "max_tokens_per_task");
    return raw === undefined ? undefined : positiveWhole(raw, "caps.max_tokens_per_task");
}
/** `budget.monthly_tokens` (#138). Undefined when absent or null: no budget. Throws on anything else but a positive whole number. */
export function parseMonthlyTokens(yaml) {
    const raw = readSetting(yaml, "budget", "monthly_tokens");
    return raw === undefined || raw.trim() === "null" ? undefined : positiveWhole(raw, "budget.monthly_tokens");
}
const isCount = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;
function readRows(log) {
    const rows = [];
    log.split(/\r?\n/).forEach((line, i) => {
        if (!line.trim())
            return;
        let row;
        try {
            row = JSON.parse(line);
        }
        catch {
            throw new Error(`the usage log, line ${i + 1} is not JSON`);
        }
        const r = row;
        const t = r?.tokens;
        if (typeof r !== "object" || r === null || Array.isArray(r) || typeof r.work_item !== "string" ||
            typeof t !== "object" || t === null || !isCount(t.input) || !isCount(t.output) ||
            (t.cache_write !== undefined && !isCount(t.cache_write))) {
            throw new Error(`the usage log, line ${i + 1} is not a usage row`);
        }
        rows.push({ work_item: r.work_item, timestamp: r.timestamp, capped: t.input + t.output + (t.cache_write ?? 0) });
    });
    return rows;
}
/** Capped tokens for one work item. */
export function workItemTokens(log, id) {
    return readRows(log).filter((r) => r.work_item === id).reduce((sum, r) => sum + r.capped, 0);
}
/** Capped tokens for every work item this calendar month (UTC). Mirrors checkBudget in orchestrator/src/budget.ts. */
export function monthTokens(log, now) {
    const month = now.toISOString().slice(0, 7);
    return readRows(log).reduce((sum, r) => {
        const t = typeof r.timestamp === "string" ? new Date(r.timestamp) : undefined;
        if (!t || Number.isNaN(t.getTime()))
            throw new Error("the usage log has a row with no time");
        return t.toISOString().startsWith(month) ? sum + r.capped : sum;
    }, 0);
}
const fsDeps = {
    ...realFs,
    // `cwd` follows `cd` (#90), so it only counts when Claude Code doesn't name the project.
    projectDir: (cwd) => usageRoot(process.env.CLAUDE_PROJECT_DIR || cwd),
    usageLogFile,
    trustedConfig: (root) => readTrusted(root, CONFIG_FILE),
};
function refuse(tool, detail, event = { type: "guard_tripped", guard: "cost-cap", detail }) {
    const json = JSON.stringify(event);
    return block(HOOK, `Blocked ${tool}: ${detail}. Do not dispatch any more model work for this item. ` +
        `Send this event to the orchestrator and stop: ${json}`);
}
export function costCap(input, deps = fsDeps) {
    const call = checkTool(input.tool_name, input.tool_input);
    if (!call.ok)
        return block(HOOK, call.reason);
    if (call.kind !== "dispatch")
        return allow;
    const { tool } = call;
    let id;
    let cap;
    let total;
    let budget;
    let month = 0;
    const now = (deps.now ?? (() => new Date()))();
    try {
        const root = deps.projectDir(input.cwd ?? process.cwd());
        id = activeWorkItem(root, deps);
        const config = deps.trustedConfig(root);
        const log = deps.readFile(deps.usageLogFile(root)) ?? "";
        cap = parseMaxTokensPerTask(config) ?? DEFAULT_MAX_TOKENS_PER_TASK;
        total = workItemTokens(log, id);
        budget = parseMonthlyTokens(config);
        if (budget !== undefined)
            month = monthTokens(log, now);
    }
    catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        return refuse(tool, `could not check ${id ?? "the work item"} against its cap, so the call was refused: ${why}`);
    }
    const subagent = str(call.input.subagent_type);
    const what = subagent ? `${tool} (${subagent})` : tool;
    if (total < cap) {
        if (budget === undefined || month < budget)
            return allow;
        const resume_at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
        const detail = `${month} tokens used this month on this machine; the budget is ${budget} (budget.monthly_tokens)`;
        return refuse(what, detail, { type: "pause", cause: "budget", resume_at });
    }
    const who = id === NO_TICKET ? "work with no ticket" : id;
    return refuse(what, `${who} used ${total} tokens; cap is ${cap} (caps.max_tokens_per_task)`);
}
