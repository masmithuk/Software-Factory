// What counts as cleared (design §8, layer 2).
// 1. Paths inside a folder that holds a `.synthetic` marker which is also on the default branch.
//    A marker that exists only locally is an agent's self-claim and is ignored (#89).
// 2. Paths listed in `.factory/data-clearance.yml` *as it is on the default branch*.
// "The default branch" is origin's remote-tracking refs, fully qualified
// (refs/remotes/origin/HEAD, else refs/remotes/origin/main), so a local tag or branch named
// `origin/main` cannot shadow them (#88). git-safety stops agents moving those refs.
// The working copy is ignored, so only a reviewed, merged PR can clear data.
// Those refs live in .git/, which any process the agent starts could write: the OS sandbox makes
// them read-only to agents (ADR 0014). Replace objects are ignored, so `git replace` can't make
// origin's tree show a forged file (#115). Paths are judged by where symlinks lead (#115).
// Claims in chat, tickets, comments or a file's own text are never read.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
export const MARKER = ".synthetic";
export const CLEARANCE_FILE = ".factory/data-clearance.yml";
export const LOG_FILE = ".factory/data-guard.log";
export const DEFAULT_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"];
/**
 * Where a path really leads: symlinks in the existing part of it resolved, the missing tail kept
 * (a Write creates it). A link inside a cleared folder must not clear what it points at (#115).
 */
export function realPath(path, depth = 0) {
    const tail = [];
    let head = resolve(path);
    for (;;) {
        try {
            return join(realpathSync(head), ...tail);
        }
        catch {
            // A dangling link still says where a Write would land: follow it (bounded, in case of loops).
            const target = depth < 40 && isLink(head) ? readlinkSync(head) : undefined;
            if (target !== undefined)
                return realPath(join(resolve(dirname(head), target), ...tail), depth + 1);
            const parent = dirname(head);
            if (parent === head)
                return resolve(path);
            tail.unshift(basename(head));
            head = parent;
        }
    }
}
function isLink(path) {
    try {
        return lstatSync(path).isSymbolicLink();
    }
    catch {
        return false;
    }
}
/** Repo-relative path with forward slashes, or null if outside the project. */
export function toRepoPath(root, file) {
    const abs = isAbsolute(file) ? file : resolve(root, file);
    const rel = relative(root, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
        return null;
    return rel.split(sep).join("/");
}
/** True if `file` is under a `.synthetic` marker that exists locally *and* on the default branch (#89). */
export function inSyntheticFolder(root, file, show = gitShow) {
    if (toRepoPath(root, file) === null)
        return false;
    const rootAbs = resolve(root);
    let dir = dirname(isAbsolute(file) ? file : resolve(root, file));
    while (dir.startsWith(rootAbs)) {
        const marker = join(dir, MARKER);
        const rel = toRepoPath(root, marker);
        if (rel !== null && existsSync(marker) && DEFAULT_REFS.some((ref) => show(root, ref, rel) !== null))
            return true;
        if (dir === rootAbs)
            break;
        dir = dirname(dir);
    }
    return false;
}
/** Parses the strict clearance format: a `cleared:` list of `- path: <glob>` entries. */
export function parseClearance(yaml) {
    const globs = [];
    let inList = false;
    for (const raw of yaml.split(/\r?\n/)) {
        const line = raw.replace(/\s+#.*$/, "");
        if (/^cleared:\s*$/.test(line)) {
            inList = true;
            continue;
        }
        if (/^\S/.test(line))
            inList = false;
        const m = inList ? /^\s*-\s*path:\s*["']?([^"']+?)["']?\s*$/.exec(line) : null;
        if (m?.[1])
            globs.push(m[1]);
    }
    return globs;
}
export function globToRegExp(glob) {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*" && glob[i + 1] === "*") {
            re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
            i += glob[i + 2] === "/" ? 2 : 1;
        }
        else if (c === "*")
            re += "[^/]*";
        else if (c === "?")
            re += "[^/]";
        else
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
}
// Variables that would point git at another repo, object store or replace-ref namespace.
const GIT_REDIRECTS = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|REPLACE_REF_BASE|NAMESPACE|COMMON_DIR|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/;
export const gitShow = (root, ref, path) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_REDIRECTS.test(k)));
    try {
        // --no-replace-objects: refs/replace/* could otherwise swap origin's commit for a forged one (#115).
        return execFileSync("git", ["--no-replace-objects", "-C", root, "show", `${ref}:${path}`], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            env: { ...env, GIT_NO_REPLACE_OBJECTS: "1" },
        });
    }
    catch {
        return null;
    }
};
export function clearedGlobs(root, show = gitShow) {
    for (const ref of DEFAULT_REFS) {
        const content = show(root, ref, CLEARANCE_FILE);
        if (content !== null)
            return parseClearance(content);
    }
    return [];
}
export function isCleared(root, file, globs) {
    const rel = toRepoPath(root, file);
    return rel !== null && globs.some((g) => globToRegExp(g).test(rel));
}
/** Files agents must never write: the clearance declaration, the audit log and `.synthetic` markers. */
export function isProtected(root, file) {
    const rel = toRepoPath(root, file);
    return rel === CLEARANCE_FILE || rel === LOG_FILE || rel?.split("/").pop() === MARKER;
}
/** Expands `{a,b}` brace lists the way the shell would. */
export function expandBraces(word) {
    const open = word.indexOf("{");
    if (open < 0)
        return [word];
    let depth = 0;
    const commas = [];
    for (let i = open; i < word.length; i++) {
        const c = word[i];
        if (c === "{")
            depth++;
        else if (c === "}" && --depth === 0) {
            if (commas.length === 0)
                return [word];
            const head = word.slice(0, open);
            const tail = word.slice(i + 1);
            const bounds = [open, ...commas, i];
            return bounds.slice(1).flatMap((end, k) => expandBraces(`${head}${word.slice(bounds[k] + 1, end)}${tail}`));
        }
        else if (c === "," && depth === 1)
            commas.push(i);
    }
    return [word];
}
/** Regex for a shell glob path. `*` and `?` never match a leading dot unless the segment starts with one. */
export function shellGlobToRegExp(pattern) {
    const segment = (seg) => {
        let re = seg.startsWith(".") ? "" : "(?!\\.)";
        for (let i = 0; i < seg.length; i++) {
            const c = seg[i];
            const end = c === "[" ? seg.indexOf("]", i + 2) : -1;
            if (c === "*")
                re += "[^/]*";
            else if (c === "?")
                re += "[^/]";
            else if (end > 0) {
                re += `[${seg.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
                i = end;
            }
            else
                re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
        return re;
    };
    return new RegExp(`^${pattern.split("/").map(segment).join("/")}$`);
}
// The protected files and the folder holding them: deleting or moving `.factory` reaches them too.
const PROTECTED_TARGETS = [CLEARANCE_FILE, LOG_FILE, dirname(CLEARANCE_FILE)];
/**
 * What a shell command could reach (#88, #89, #94), judged per word after brace expansion:
 * - `named`: it names the clearance file or the log. Any verb counts, since git plumbing can write
 *   them without a redirect (`git update-index --cacheinfo ...,.factory/data-clearance.yml`).
 * - `target`: a glob or folder that could expand to the clearance file or the log.
 * - `marker`: a word that is, or could expand to, a `.synthetic` marker.
 */
export function shellTargets(command, root, cwd) {
    const named = /(data-clearance\.yml|data-guard\.log)/.test(command);
    let target = false;
    let marker = false;
    for (const word of command.split(/[\s;&|<>()"'`]+/).flatMap(expandBraces)) {
        if (!word)
            continue;
        const base = word.replace(/\/+$/, "").split("/").pop() ?? "";
        if (base && shellGlobToRegExp(base).test(MARKER))
            marker = true;
        const rel = toRepoPath(root, isAbsolute(word) ? word : resolve(cwd, word));
        if (rel !== null && PROTECTED_TARGETS.some((t) => shellGlobToRegExp(rel).test(t)))
            target = true;
    }
    return { named, target, marker };
}
