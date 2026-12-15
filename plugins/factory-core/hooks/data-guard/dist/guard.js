// Live-data guard decision logic for Claude Code PreToolUse / PostToolUse hooks.
// On any finding: block, warn the agent, log (without the matched values), escalate.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { MEDIA_EXTENSIONS, scanText } from "./detectors.js";
import { CLEARANCE_FILE, LOG_FILE, MARKER, clearedGlobs, gitShow, inSyntheticFolder, isCleared, isProtected, realPath, shellTargets, toRepoPath, } from "./exclusions.js";
import { shellReads } from "./shell-reads.js";
import { checkTool, inputText, toolsOfKind } from "./tools.js";
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
/** Limits for walking a folder a search would read (#92). Past them: uncertain, so blocked. */
export const MAX_WALK_FILES = 5000;
export const MAX_WALK_BYTES = 64 * 1024 * 1024;
const WALK_SKIP = new Set([".git", "node_modules"]);
const str = (v) => (typeof v === "string" ? v : undefined);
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
/**
 * The text a tool returned, as the agent will read it (#91). Scanning JSON.stringify(...) would
 * turn real newlines and tabs into `\n` / `\t`, hiding values at line and field starts. Instead
 * every string (and number) in the response is joined one per line, then the object keys, so
 * line numbers match the first text field (usually `stdout` or the content).
 */
export function outputText(response) {
    const parts = [];
    const keys = [];
    const walk = (v) => {
        if (typeof v === "string")
            parts.push(v);
        else if (typeof v === "number" || typeof v === "bigint")
            parts.push(String(v));
        else if (Array.isArray(v))
            v.forEach(walk);
        else if (v && typeof v === "object") {
            for (const [k, x] of Object.entries(v)) {
                keys.push(k);
                walk(x);
            }
        }
    };
    walk(response);
    return [...parts, ...keys].join("\n");
}
/**
 * Findings for what a command or search would read (#92), before it runs. A file is scanned
 * like a Read. A folder (recursive searches only) is walked, skipping excluded paths, `.git`
 * and `node_modules`; files a search would skip as binary are skipped too. Stops at the first
 * file with findings.
 */
function scanTargets(targets, isExcluded) {
    let files = 0;
    let bytes = 0;
    const tooMany = [{ type: "too-many-files-to-scan", confidence: "uncertain", line: 0 }];
    const seen = new Set();
    const scanOne = (abs, inWalk) => {
        if (seen.has(abs) || isExcluded(abs))
            return [];
        seen.add(abs);
        const found = scanFile(abs);
        return inWalk ? found.filter((f) => f.type !== "unscannable-file") : found;
    };
    // Symlinks are followed (`grep -R`, `rg -L` do), each real folder walked once (#115).
    const walked = new Set();
    const walk = (dir) => {
        const realDir = realPath(dir);
        if (walked.has(realDir))
            return [];
        walked.add(realDir);
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return [];
        }
        for (const e of entries) {
            if (WALK_SKIP.has(e.name))
                continue;
            const abs = join(dir, e.name);
            let isDir = e.isDirectory();
            let isFile = e.isFile();
            if (e.isSymbolicLink()) {
                try {
                    const target = statSync(abs);
                    isDir = target.isDirectory();
                    isFile = target.isFile();
                }
                catch {
                    continue; // dangling link: nothing to read
                }
            }
            if (isDir) {
                const found = walk(abs);
                if (found === null || found.length)
                    return found;
            }
            else if (isFile) {
                if (++files > MAX_WALK_FILES)
                    return null;
                try {
                    bytes += statSync(abs).size;
                }
                catch {
                    continue;
                }
                if (bytes > MAX_WALK_BYTES)
                    return null;
                const found = scanOne(abs, true);
                if (found.length)
                    return found;
            }
        }
        return [];
    };
    for (const t of targets) {
        let stat;
        try {
            stat = statSync(t.path);
        }
        catch {
            continue; // not a path (a pattern, a flag value) or missing: the command itself will fail
        }
        if (stat.isFile()) {
            const found = scanOne(t.path, false);
            if (found.length)
                return found;
        }
        else if (stat.isDirectory() && t.recursive) {
            const found = walk(t.path);
            if (found === null)
                return tooMany;
            if (found.length)
                return found;
        }
    }
    return [];
}
/**
 * Scans a file path for personal data (#95): exports are often named after a person or an
 * identifier, and the path is logged and posted in escalation issues. Only the part inside the
 * project is scanned (folders above it are the user's own layout). Each segment holding a match
 * becomes `<redacted: type>`; findings are reported as `<type>-in-path`.
 */
export function redactPath(root, path) {
    const abs = isAbsolute(path) ? path : resolve(root, path);
    const rel = toRepoPath(root, abs);
    // Keep the prefix outside the project as given; scan the rest segment by segment.
    const keep = rel !== null && path.endsWith(rel) ? path.length - rel.length : 0;
    const findings = [];
    const segments = path.slice(keep).split(/(?<=[/\\])/);
    const redacted = segments.map((seg) => {
        const sep = /[/\\]$/.test(seg) ? seg.slice(-1) : "";
        const name = sep ? seg.slice(0, -1) : seg;
        const types = [...new Set(scanText(name).map((f) => f.type))];
        if (types.length === 0)
            return seg;
        for (const t of types) {
            if (!findings.some((f) => f.type === `${t}-in-path`))
                findings.push({ type: `${t}-in-path`, confidence: "high", line: 0 });
        }
        return `<redacted: ${types.join(", ")}>${sep}`;
    });
    return { path: path.slice(0, keep) + redacted.join(""), findings };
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
const WRITE_TOOLS = new Set(toolsOfKind("write"));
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
const deny = (reason) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
});
export function handle(input, deps) {
    const { root } = deps;
    const show = deps.gitShow ?? gitShow;
    const tool = input.tool_name;
    const toolInput = input.tool_input ?? {};
    const event = input.hook_event_name;
    const path = filePath(toolInput);
    const abs = path ? (path.startsWith("/") ? path : join(root, path)) : undefined;
    const cwd = input.cwd ?? root;
    // Clearance is read from git once per call, however many files a walk checks.
    let globs;
    // Judged where a path really leads, so a symlink in a cleared folder can't clear live data (#115).
    const realRoot = realPath(root);
    const isExcluded = (file) => {
        const real = realPath(file);
        return inSyntheticFolder(realRoot, real, show) || isCleared(realRoot, real, (globs ??= clearedGlobs(root, show)));
    };
    const writesProtected = (file) => isProtected(root, file) || isProtected(realRoot, realPath(file));
    let findings = [];
    let reason = "";
    let shell = false;
    if (event === "PreToolUse") {
        const call = checkTool(tool, input.tool_input);
        // Not a data finding, so nothing to log or escalate: the tool just isn't one the guard can check.
        if (!call.ok)
            return { output: deny(`Live-data guard: ${call.reason}`) };
        shell = call.kind === "shell";
        if (abs && WRITE_TOOLS.has(tool) && writesProtected(abs)) {
            findings = [{ type: "protected-file", confidence: "high", line: 0 }];
            reason = `Live-data guard: agents may not write ${CLEARANCE_FILE}, ${LOG_FILE} or a ${MARKER} marker. Changes to clearance go through a human-reviewed PR.`;
        }
        else if (shell) {
            const cmd = str(toolInput.command) ?? "";
            const reach = shellTargets(cmd, root, cwd);
            const writes = SHELL_WRITE.test(cmd);
            if (reach.named || (writes && (reach.target || reach.marker))) {
                findings = [{ type: "protected-file", confidence: "uncertain", line: 0 }];
                reason =
                    `Live-data guard: this command names or may change ${CLEARANCE_FILE}, ${LOG_FILE} or a ${MARKER} marker, ` +
                        "which agents may not do. Read the clearance file with the Read tool; changes go through a human-reviewed PR.";
            }
            else {
                const reads = shellReads(cmd, cwd);
                findings = scanText(cmd);
                if (reads.unresolved)
                    findings.push({ type: "unresolved-read-path", confidence: "uncertain", line: 0 });
                if (findings.length === 0)
                    findings = scanTargets(reads.targets, isExcluded);
            }
        }
        else if (tool === "Grep") {
            // Only content mode shows file content; names and counts are scanned at PostToolUse.
            if (str(toolInput.output_mode) === "content") {
                const target = str(toolInput.path);
                const at = target ? (isAbsolute(target) ? target : resolve(cwd, target)) : cwd;
                findings = scanTargets([{ path: at, recursive: true }], isExcluded);
            }
        }
        else if (call.kind === "network") {
            findings = scanText(inputText(call.input));
        }
        else if (abs && FILE_TOOLS.has(tool) && !isExcluded(abs)) {
            findings = tool === "Read" ? scanFile(abs) : scanText(writtenText(tool, toolInput));
        }
    }
    else if (event === "PostToolUse") {
        const skip = abs !== undefined && FILE_TOOLS.has(tool) && isExcluded(abs);
        if (!skip && input.tool_response !== undefined) {
            const text = outputText(input.tool_response);
            findings = scanText(text.slice(0, MAX_SCAN_BYTES));
            // Like an oversized file: what isn't scanned is unknown, and unsure means real (#93).
            if (Buffer.byteLength(text, "utf8") > MAX_SCAN_BYTES) {
                findings.push({ type: "output-too-large-to-scan", confidence: "uncertain", line: 0 });
            }
        }
    }
    else {
        return {};
    }
    // The path is free text from the agent: scan it, and never log or repeat it unredacted (#95).
    const scrubbed = path !== undefined && !(abs !== undefined && isExcluded(abs)) ? redactPath(root, path) : undefined;
    if (scrubbed?.findings.length && !findings.some((f) => f.type === "protected-file")) {
        findings = [...scrubbed.findings, ...findings];
    }
    const shownPath = scrubbed?.path ?? path;
    if (findings.length === 0)
        return {};
    const where = event === "PostToolUse" ? `the output of ${tool}`
        : shell || tool === "Grep" ? `the ${tool} input or the files it would read`
            : abs ? shownPath : `the ${tool} input`;
    reason ||= `Live-data guard: possible real personal data in ${where}: ${describe(findings)}. ${ADVICE}`;
    const log = {
        ts: (deps.now ?? (() => new Date()))().toISOString(),
        event,
        tool,
        ...(shownPath ? { path: shownPath } : {}),
        findings,
        action: "blocked",
        escalate: true,
    };
    const output = event === "PreToolUse"
        ? deny(reason)
        : { decision: "block", reason, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: reason } };
    return { output, log };
}
export function writeLog(root, entry) {
    const file = join(root, LOG_FILE);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
