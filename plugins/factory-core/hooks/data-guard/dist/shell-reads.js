// Works out which files a shell command would read, so the guard can scan them *before*
// the command runs (#92). Output is only scanned after the fact, when it is already in the
// agent's context. This is a best-effort parse of common commands, not a shell:
// - Paths in each command segment are resolved against the hook's cwd (following `cd`).
// - Folders given to recursive searchers (grep -r, rg, ag, ack) are walked.
// - A reading command whose paths can't be worked out (globs, $VAR, $(...), `...`) is
//   reported as unresolved: unsure means real.
// - Commands that don't print file content (rm, mv, ls, git add ...) are skipped, as are
//   redirect targets (`> file`).
// Remaining gaps (design §8): content reached without a path token, such as
// `git show REF:path`, interpreters reading files named inside their scripts, or `find -exec`.
// PostToolUse still scans the output of those.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
const OPERATORS = ["&&", "||", ";;", ">>", "&>", "|", ";", "&", "<", ">", "(", ")", "\n"];
function closingParen(cmd, from) {
    let depth = 1;
    for (let j = from; j < cmd.length; j++) {
        if (cmd[j] === "(")
            depth++;
        else if (cmd[j] === ")" && --depth === 0)
            return j;
    }
    return cmd.length;
}
/** Splits a command into words and operators, honouring quotes, escapes and substitutions. */
export function tokenize(cmd) {
    const tokens = [];
    const subs = [];
    let cur = null;
    const word = () => (cur ??= { value: "", glob: false, dynamic: false });
    const flush = () => {
        if (cur)
            tokens.push({ word: cur });
        cur = null;
    };
    const substitution = (i) => {
        const w = word();
        w.dynamic = true;
        if (cmd[i] === "`") {
            const end = cmd.indexOf("`", i + 1);
            const stop = end < 0 ? cmd.length : end;
            subs.push(cmd.slice(i + 1, stop));
            w.value += cmd.slice(i, stop + 1);
            return stop + 1;
        }
        const end = closingParen(cmd, i + 2);
        subs.push(cmd.slice(i + 2, end));
        w.value += cmd.slice(i, end + 1);
        return end + 1;
    };
    for (let i = 0; i < cmd.length;) {
        const c = cmd[i];
        if (c === " " || c === "\t") {
            flush();
            i++;
            continue;
        }
        if (c === "#" && !cur) {
            while (i < cmd.length && cmd[i] !== "\n")
                i++;
            continue;
        }
        if (c === "`" || (c === "$" && cmd[i + 1] === "(")) {
            i = substitution(i);
            continue;
        }
        if (c === "\\") {
            word().value += cmd[i + 1] ?? "";
            i += 2;
            continue;
        }
        if (c === "'") {
            const end = cmd.indexOf("'", i + 1);
            const stop = end < 0 ? cmd.length : end;
            word().value += cmd.slice(i + 1, stop);
            i = stop + 1;
            continue;
        }
        if (c === '"') {
            i++;
            while (i < cmd.length && cmd[i] !== '"') {
                if (cmd[i] === "`" || (cmd[i] === "$" && cmd[i + 1] === "(")) {
                    i = substitution(i);
                    continue;
                }
                if (cmd[i] === "$")
                    word().dynamic = true;
                if (cmd[i] === "\\")
                    i++;
                word().value += cmd[i] ?? "";
                i++;
            }
            word();
            i++;
            continue;
        }
        // `2>` starts a redirect only at the start of a word.
        if (!cur && c === "2" && cmd[i + 1] === ">") {
            tokens.push({ op: "2>" });
            i += 2;
            continue;
        }
        const op = OPERATORS.find((o) => cmd.startsWith(o, i));
        if (op) {
            flush();
            tokens.push({ op });
            i += op.length;
            continue;
        }
        if (c === "$")
            word().dynamic = true;
        if (c === "*" || c === "?" || c === "[")
            word().glob = true;
        word().value += c;
        i++;
    }
    flush();
    return { tokens, subs };
}
// Programs that print file content they are given.
const READERS = new Set([
    "cat", "tac", "head", "tail", "less", "more", "nl", "sed", "awk", "gawk", "cut", "sort", "uniq",
    "paste", "column", "tr", "jq", "yq", "xxd", "od", "hexdump", "strings", "base64", "iconv", "diff",
    "cmp", "comm", "join", "fold", "fmt", "grep", "egrep", "fgrep", "zgrep", "zcat", "rg", "ag", "ack",
    "csvlook", "csvcut", "csvgrep", "sqlite3", "bat", "view", "vim", "vi", "nano",
]);
// Searchers that walk folders (grep only with -r / -R / --recursive).
const RECURSIVE = new Set(["rg", "ag", "ack"]);
const GREPS = new Set(["grep", "egrep", "fgrep", "zgrep"]);
// Programs that don't print the content of the files they are given.
const NO_CONTENT = new Set([
    "rm", "rmdir", "mv", "cp", "ls", "mkdir", "touch", "chmod", "chown", "ln", "stat", "du", "wc",
    "test", "[", "echo", "printf", "true", "false", "cd", "pushd", "popd", "file", "md5sum", "sha1sum",
    "sha256sum", "shasum", "basename", "dirname", "realpath", "readlink", "which", "type",
]);
const GIT_NO_CONTENT = new Set([
    "add", "rm", "mv", "commit", "status", "checkout", "switch", "restore", "reset", "stash", "branch",
    "fetch", "pull", "push", "init", "clone", "tag", "remote", "config", "merge", "rebase", "worktree",
]);
const PREFIXES = new Set(["sudo", "env", "nice", "nohup", "time", "command", "exec", "xargs"]);
function expandHome(p) {
    return p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p;
}
/** Files and folders the command would read, resolved against `cwd`. */
export function shellReads(cmd, cwd, depth = 0) {
    const targets = [];
    let unresolved = depth > 4;
    let dir = cwd;
    const at = (p) => (isAbsolute(expandHome(p)) ? expandHome(p) : resolve(dir, p));
    const { tokens, subs } = tokenize(cmd);
    for (const sub of subs) {
        const inner = shellReads(sub, cwd, depth + 1);
        targets.push(...inner.targets);
        unresolved ||= inner.unresolved;
    }
    const segments = [[]];
    for (const t of tokens) {
        if ("op" in t && ["&&", "||", ";", "|", "&", "\n", "(", ")", ";;"].includes(t.op))
            segments.push([]);
        else
            segments[segments.length - 1].push(t);
    }
    for (const seg of segments) {
        const words = [];
        for (let i = 0; i < seg.length; i++) {
            const t = seg[i];
            if ("word" in t) {
                words.push(t.word);
                continue;
            }
            const next = seg[i + 1];
            if (!next || !("word" in next))
                continue;
            i++; // the redirect target: `< file` is read, `> file` is only written
            if (t.op !== "<")
                continue;
            if (next.word.glob || next.word.dynamic)
                unresolved = true;
            else
                targets.push({ path: at(next.word.value), recursive: false });
        }
        // Skip env assignments and wrappers to find the program.
        let k = 0;
        let viaXargs = false;
        while (k < words.length && (/^[A-Za-z_]\w*=/.test(words[k].value) || PREFIXES.has(words[k].value))) {
            viaXargs ||= words[k].value === "xargs";
            k++;
        }
        const progWord = words[k];
        if (!progWord)
            continue;
        const prog = progWord.value.split("/").pop() ?? "";
        const args = words.slice(k + 1);
        if (prog === "cd" || prog === "pushd") {
            const to = args[0];
            if (!to)
                dir = homedir();
            else if (to.glob || to.dynamic)
                unresolved = true;
            else
                dir = at(to.value);
            continue;
        }
        if (progWord.dynamic) {
            unresolved = true;
            continue;
        }
        if (NO_CONTENT.has(prog))
            continue;
        if (prog === "git" && GIT_NO_CONTENT.has(args.find((a) => !a.value.startsWith("-"))?.value ?? ""))
            continue;
        const reader = READERS.has(prog);
        // xargs feeds a reader file names the hook can't see.
        if (reader && viaXargs)
            unresolved = true;
        const recursive = RECURSIVE.has(prog) ||
            (GREPS.has(prog) && args.some((a) => /^-[a-zA-Z]*[rR]/.test(a.value) || a.value === "--recursive"));
        const paths = [];
        for (const a of args) {
            if (a.value.startsWith("-") && !a.dynamic)
                continue;
            if (a.glob || a.dynamic) {
                if (reader)
                    unresolved = true;
                continue;
            }
            paths.push(at(a.value));
        }
        for (const path of paths)
            targets.push({ path, recursive });
        // rg, ag, ack and grep -r search the current folder when no folder or file is given.
        if (recursive && !paths.some((p) => existsSync(p)))
            targets.push({ path: dir, recursive: true });
    }
    return { targets, unresolved };
}
