// What counts as cleared (design §8, layer 2).
// 1. Paths inside a folder that holds a `.synthetic` marker.
// 2. Paths listed in `.factory/data-clearance.yml` *as it is on the default branch*
//    (origin/HEAD, else origin/main). The working copy is ignored, so an agent cannot
//    clear data by editing the file; only a reviewed, merged PR can.
// Claims in chat, tickets, comments or a file's own text are never read.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
export const MARKER = ".synthetic";
export const CLEARANCE_FILE = ".factory/data-clearance.yml";
export const LOG_FILE = ".factory/data-guard.log";
const DEFAULT_REFS = ["origin/HEAD", "origin/main"];
/** Repo-relative path with forward slashes, or null if outside the project. */
export function toRepoPath(root, file) {
    const abs = isAbsolute(file) ? file : resolve(root, file);
    const rel = relative(root, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
        return null;
    return rel.split(sep).join("/");
}
export function inSyntheticFolder(root, file) {
    if (toRepoPath(root, file) === null)
        return false;
    const rootAbs = resolve(root);
    let dir = dirname(isAbsolute(file) ? file : resolve(root, file));
    while (dir.startsWith(rootAbs)) {
        if (existsSync(join(dir, MARKER)))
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
export const gitShow = (root, ref, path) => {
    try {
        return execFileSync("git", ["-C", root, "show", `${ref}:${path}`], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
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
/** Files agents must never write: the clearance declaration and the audit log. */
export function isProtected(root, file) {
    const rel = toRepoPath(root, file);
    return rel === CLEARANCE_FILE || rel === LOG_FILE;
}
