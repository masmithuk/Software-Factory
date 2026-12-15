// Minimal glob matching for repo-relative POSIX paths: `**`, `*`, `?`.
export function globToRegExp(glob) {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*") {
            if (glob[i + 1] === "*") {
                const slashAfter = glob[i + 2] === "/";
                re += slashAfter ? "(?:.*/)?" : ".*";
                i += slashAfter ? 2 : 1;
            }
            else {
                re += "[^/]*";
            }
        }
        else if (c === "?") {
            re += "[^/]";
        }
        else {
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`^${re}$`, "s"); // `s`: a file name may contain a newline
}
/** `dir/**` also matches `dir` itself, so deleting or replacing the whole folder is caught. */
export function matchesGlob(path, glob) {
    if (glob.endsWith("/**") && globToRegExp(glob.slice(0, -3)).test(path.replace(/\/+$/, "")))
        return true;
    return globToRegExp(glob).test(path);
}
