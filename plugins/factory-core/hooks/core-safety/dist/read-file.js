// File reads for guards: only "there is no such file" counts as missing (#143). Anything else, such as
// no permission, a folder in its place or a link to nothing, throws, and the hook then blocks.
import { lstatSync, readFileSync, statSync } from "node:fs";
const isMissing = (err) => err.code === "ENOENT";
export function readIfExists(path) {
    try {
        return readFileSync(path, "utf8");
    }
    catch (err) {
        if (!isMissing(err))
            throw err;
    }
    try {
        lstatSync(path);
    }
    catch (err) {
        if (isMissing(err))
            return undefined;
        throw err;
    }
    throw new Error(`${path} is a link to a file that doesn't exist`);
}
/** True for a folder, false for anything else or nothing. Throws if it can't tell. */
export function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch (err) {
        if (isMissing(err))
            return false;
        throw err;
    }
}
