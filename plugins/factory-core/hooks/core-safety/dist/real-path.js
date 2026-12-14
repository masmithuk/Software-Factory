// Where a path really leads (#115). Same as `realPath` in hooks/data-guard/src/exclusions.ts.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
/**
 * Symlinks in the existing part of the path are resolved; the missing tail is kept, because a
 * Write creates it. A link the agent made earlier must not lead a file tool to a protected path.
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
