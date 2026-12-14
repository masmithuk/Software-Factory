// Could a shell word touch a path a protected-path rule covers? (#94)
// The word may be a literal path, a shell glob (`*`, `?`, `[...]`, `{a,b}`), or a folder above protected files.
// Errs towards "yes": when both sides are wildcards we assume they overlap.
import { globToRegExp } from "./glob.js";
const SHELL_GLOB = /[*?[]/;
/** Expands `{a,b}` brace lists the way the shell would (nested lists included). */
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
                return [word]; // `{x}` is literal in the shell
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
/** One path segment of a shell glob. `*` and `?` never match a leading dot unless the pattern starts with one. */
export function shellSegmentRegExp(seg) {
    let re = seg.startsWith(".") ? "" : "(?!\\.)";
    for (let i = 0; i < seg.length; i++) {
        const c = seg[i];
        if (c === "*")
            re += "[^/]*";
        else if (c === "?")
            re += "[^/]";
        else if (c === "[" && seg.indexOf("]", i + 2) > 0) {
            const end = seg.indexOf("]", i + 2);
            re += `[${seg.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
            i = end;
        }
        else
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
}
function segmentsOverlap(word, rule) {
    const wordWild = SHELL_GLOB.test(word);
    const ruleWild = /[*?]/.test(rule);
    if (!wordWild)
        return globToRegExp(rule).test(word);
    if (!ruleWild)
        return shellSegmentRegExp(word).test(rule);
    return true;
}
/**
 * True if the repo-relative shell word `path` can name a path the rule glob matches,
 * or (for rules anchored at the root) a folder that contains such a path.
 */
export function overlapsRule(path, ruleGlob) {
    const p = path.split("/").filter(Boolean);
    const r = ruleGlob.split("/");
    const anchored = r[0] !== "**";
    const go = (i, j) => {
        if (j === r.length)
            return i === p.length;
        if (r[j] === "**")
            return go(i, j + 1) || (i < p.length && go(i + 1, j));
        if (i === p.length)
            return anchored; // `path` is a folder above what the rule protects
        return segmentsOverlap(p[i], r[j]) && go(i + 1, j + 1);
    };
    return go(0, 0);
}
