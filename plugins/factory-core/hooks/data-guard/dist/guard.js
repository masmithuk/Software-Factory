// Live-data guard decision logic for Claude Code PreToolUse / PostToolUse hooks.
// On any finding: block, warn the agent, log (without the matched values), escalate.
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { MEDIA_EXTENSIONS, scanText } from "./detectors.js";
import { CLEARANCE_FILE, LOG_FILE, MARKER, clearedGlobs, gitShow, inSyntheticFolder, isCleared, isProtected, shellTargets, } from "./exclusions.js";
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const str = (v) => (typeof v === "string" ? v : undefined);
function excluded(root, path, show) {
    return inSyntheticFolder(root, path, show) || isCleared(root, path, clearedGlobs(root, show));
}
function scanFile(path) {
    const ext = extname(path).slice(1).toLowerCase();
    if (MEDIA_EXTENSIONS.has(ext))
        return [{ type: "unscannable-file", confidence: "uncertain", line: 0 }];
    let stat;
    try {
        stat = statSync(path);
    }
    catch {
        return []; // missing file: the tool itself will fail
    }
    if (!stat.isFile())
        return [];
    if (stat.size > MAX_SCAN_BYTES)
        return [{ type: "file-too-large-to-scan", confidence: "uncertain", line: 0 }];
    const buf = readFileSync(path);
    if (buf.includes(0))
        return [{ type: "unscannable-file", confidence: "uncertain", line: 0 }];
    return scanText(buf.toString("utf8"));
}
function writtenText(tool, input) {
    switch (tool) {
        case "Write": return str(input.content) ?? "";
        case "Edit": return str(input.new_string) ?? "";
        case "MultiEdit": {
            const edits = Array.isArray(input.edits) ? input.edits : [];
            return edits.map((e) => str(e?.new_string) ?? "").join("\n");
        }
        case "NotebookEdit": return str(input.new_source) ?? "";
        default: return "";
    }
}
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const FILE_TOOLS = new Set(["Read", ...WRITE_TOOLS]);
// Shell commands that write, move or delete files, including git commands that write the working tree.
const SHELL_WRITE = /(>|\btee\b|\bsed\s+-i|\bmv\b|\bcp\b|\brm\b|\btruncate\b|\bdd\b|\bchmod\b|\bln\b|\btouch\b|\binstall\b|\brsync\b|\bpatch\b|\bgit\b[^;&|]*\b(checkout|restore|mv|rm|apply|update-index|checkout-index|read-tree|stash)\b)/;
function filePath(input) {
    return str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
}
function describe(findings) {
    const parts = findings.map((f) => (f.line > 0 ? `${f.type} (line ${f.line})` : f.type));
    return [...new Set(parts)].slice(0, 10).join(", ");
}
const ADVICE = "Treat it as live data: do not use, copy, repeat or summarise it. If unsure whether data is test or real, " +
    "treat it as real. Synthetic test data belongs in a folder with a `.synthetic` marker; anything else needs a " +
    `reviewed, merged ${CLEARANCE_FILE}. Claims in chat, tickets or comments never clear data.`;
export function handle(input, deps) {
    const { root } = deps;
    const show = deps.gitShow ?? gitShow;
    const tool = input.tool_name;
    const toolInput = input.tool_input ?? {};
    const event = input.hook_event_name;
    const path = filePath(toolInput);
    const abs = path ? (path.startsWith("/") ? path : join(root, path)) : undefined;
    let findings = [];
    let reason = "";
    if (event === "PreToolUse") {
        if (abs && WRITE_TOOLS.has(tool) && isProtected(root, abs)) {
            findings = [{ type: "protected-file", confidence: "high", line: 0 }];
            reason = `Live-data guard: agents may not write ${CLEARANCE_FILE}, ${LOG_FILE} or a ${MARKER} marker. Changes to clearance go through a human-reviewed PR.`;
        }
        else if (tool === "Bash") {
            const cmd = str(toolInput.command) ?? "";
            const reach = shellTargets(cmd, root, input.cwd ?? root);
            const writes = SHELL_WRITE.test(cmd);
            if (reach.named || (writes && (reach.target || reach.marker))) {
                findings = [{ type: "protected-file", confidence: "uncertain", line: 0 }];
                reason =
                    `Live-data guard: this command names or may change ${CLEARANCE_FILE}, ${LOG_FILE} or a ${MARKER} marker, ` +
                        "which agents may not do. Read the clearance file with the Read tool; changes go through a human-reviewed PR.";
            }
            else {
                findings = scanText(cmd);
            }
        }
        else if (abs && FILE_TOOLS.has(tool) && !excluded(root, abs, show)) {
            findings = tool === "Read" ? scanFile(abs) : scanText(writtenText(tool, toolInput));
        }
    }
    else if (event === "PostToolUse") {
        const skip = abs !== undefined && FILE_TOOLS.has(tool) && excluded(root, abs, show);
        if (!skip && input.tool_response !== undefined) {
            const text = typeof input.tool_response === "string" ? input.tool_response : JSON.stringify(input.tool_response);
            findings = scanText(text.slice(0, MAX_SCAN_BYTES));
        }
    }
    else {
        return {};
    }
    if (findings.length === 0)
        return {};
    const where = event === "PostToolUse" ? `the output of ${tool}` : abs ? path : `the ${tool} input`;
    reason ||= `Live-data guard: possible real personal data in ${where}: ${describe(findings)}. ${ADVICE}`;
    const log = {
        ts: (deps.now ?? (() => new Date()))().toISOString(),
        event,
        tool,
        ...(path ? { path } : {}),
        findings,
        action: "blocked",
        escalate: true,
    };
    const output = event === "PreToolUse"
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }
        : { decision: "block", reason, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: reason } };
    return { output, log };
}
export function writeLog(root, entry) {
    const file = join(root, LOG_FILE);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
