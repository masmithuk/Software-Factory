// Git safety: block destructive git operations, bypassing hooks, and pushes/commits to protected branches.
import { execFileSync } from "node:child_process";
import { checkTool } from "./tools.js";
import { allow, block, str } from "./types.js";
export const PROTECTED_BRANCHES = ["main", "master"];
/** Split a shell command into simple commands, each a list of words (quotes removed). */
export function splitCommands(command) {
    const out = [];
    for (const part of command.split(/&&|\|\||[;|\n]|\$\(|`/)) {
        const words = [...part.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
        if (words.length)
            out.push(words);
    }
    return out;
}
/**
 * For a `git ...` word list, the subcommand and its args (skipping global options like -C dir).
 * `configs` holds the values of `-c key=value` and `--config-env=key=VAR` global options.
 */
export function gitInvocation(words) {
    const gitAt = words.findIndex((w) => w === "git" || w.endsWith("/git"));
    if (gitAt < 0)
        return undefined;
    // Only treat it as git if everything before it is env assignments or wrappers.
    if (!words.slice(0, gitAt).every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || ["sudo", "env", "command", "exec"].includes(w))) {
        return undefined;
    }
    let i = gitAt + 1;
    const configs = [];
    while (i < words.length && words[i].startsWith("-")) {
        const w = words[i];
        if (w === "-c" && words[i + 1] !== undefined)
            configs.push(words[i + 1]);
        else if (w.startsWith("--config-env="))
            configs.push(w.slice("--config-env=".length));
        i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(w) ? 2 : 1;
    }
    const sub = words[i];
    return sub === undefined ? undefined : { sub, args: words.slice(i + 1), configs };
}
const hasFlag = (args, ...flags) => args.some((a) => flags.includes(a) || flags.some((f) => /^-[a-zA-Z]$/.test(f) && /^-[a-zA-Z]+$/.test(a) && a.includes(f[1])));
const isProtected = (ref) => {
    const name = ref.replace(/^\+/, "").replace(/^refs\/heads\//, "");
    return PROTECTED_BRANCHES.includes(name);
};
// The live-data guard trusts origin's refs for clearance (design §8), so agents must not be able to
// move them locally, point origin somewhere else, or swap objects (#88).
const REF_FORGERY = "the live-data guard trusts origin's refs, so changing them locally is not allowed";
/** Config keys that change where origin's refs come from. */
const REMOTE_CONFIG_KEY = /^(remote|url|include|includeif)\./i;
const REMOTE_WRITES = ["add", "set-url", "set-head", "set-branches", "rename", "rm", "remove"];
const CONFIG_READS = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "get", "list"];
const isUrl = (s) => s.includes("://") || /^[\w.-]+@[\w.-]+:/.test(s);
/** Explicit `src:dst` refspecs (or --refmap) on fetch/pull can write any local ref, including refs/remotes/origin/*. */
function fetchWritesRefs(args) {
    if (args.some((a) => a.startsWith("--refmap")))
        return true;
    const positional = args.filter((a) => !a.startsWith("-"));
    return positional.slice(1).some((r) => r.includes(":") && !isUrl(r));
}
/** Returns a reason string if the git invocation is unsafe, otherwise undefined. */
export function checkGit(sub, args, currentBranch, configs = []) {
    if (hasFlag(args, "--no-verify") || (sub === "commit" && hasFlag(args, "-n"))) {
        return "bypassing git hooks (--no-verify) is not allowed";
    }
    if (configs.some((c) => REMOTE_CONFIG_KEY.test(c)))
        return `overriding remote config with -c: ${REF_FORGERY}`;
    const onProtected = currentBranch !== undefined && PROTECTED_BRANCHES.includes(currentBranch);
    switch (sub) {
        case "push": {
            if (hasFlag(args, "--force", "-f", "--force-with-lease", "--force-if-includes", "--mirror") || args.some((a) => a.startsWith("--force"))) {
                return "force-pushing is not allowed";
            }
            if (hasFlag(args, "--delete", "-d"))
                return "deleting remote branches is not allowed";
            const positional = args.filter((a) => !a.startsWith("-"));
            const refspecs = positional.slice(1);
            if (refspecs.some((r) => r.startsWith("+")))
                return "force-pushing (+refspec) is not allowed";
            if (refspecs.some((r) => r.startsWith(":")))
                return "deleting remote branches is not allowed";
            const destinations = refspecs.map((r) => (r.includes(":") ? r.split(":")[1] : r === "HEAD" ? (currentBranch ?? r) : r));
            if (destinations.some(isProtected))
                return `pushing to ${PROTECTED_BRANCHES.join("/")} is not allowed; push a feature branch and open a PR`;
            if (hasFlag(args, "--all"))
                return "pushing all branches is not allowed";
            if (destinations.some((d) => /^refs\/(remotes|replace)\//.test(d.replace(/^\+/, ""))))
                return `pushing into refs/remotes: ${REF_FORGERY}`;
            if (refspecs.length === 0 && onProtected)
                return `you are on ${currentBranch}; pushing it is not allowed`;
            return undefined;
        }
        case "reset":
            return hasFlag(args, "--hard", "--merge", "--keep") ? "git reset --hard discards work and is not allowed" : undefined;
        case "clean":
            return hasFlag(args, "-f", "--force") ? "git clean -f deletes files and is not allowed" : undefined;
        case "branch":
            if (hasFlag(args, "-D") || (hasFlag(args, "-d", "--delete") && hasFlag(args, "-f", "--force"))) {
                return "force-deleting branches is not allowed";
            }
            if (hasFlag(args, "-M", "-C") || (hasFlag(args, "-m", "--move", "-c", "--copy") && hasFlag(args, "-f", "--force"))) {
                return "force-renaming or overwriting branches is not allowed";
            }
            return undefined;
        case "checkout":
        case "restore":
            if (sub === "checkout" && hasFlag(args, "-f", "--force"))
                return "git checkout --force discards work and is not allowed";
            if (args.includes("--") && args.slice(args.indexOf("--") + 1).some((a) => a === "." || a === ":/")) {
                return "discarding all working-tree changes is not allowed";
            }
            if (sub === "restore" && args.some((a) => a === "." || a === ":/"))
                return "discarding all working-tree changes is not allowed";
            return undefined;
        case "filter-branch":
        case "filter-repo":
            return "rewriting repository history is not allowed";
        case "update-ref":
            return `git update-ref: ${REF_FORGERY}`;
        case "symbolic-ref":
            return hasFlag(args, "-d", "--delete") || args.filter((a) => !a.startsWith("-")).length >= 2
                ? `changing symbolic refs: ${REF_FORGERY}`
                : undefined;
        case "replace":
            return args.length === 0 || hasFlag(args, "-l", "--list") ? undefined : `git replace: ${REF_FORGERY}`;
        case "remote": {
            const action = args.find((a) => !a.startsWith("-"));
            return action && REMOTE_WRITES.includes(action) ? `git remote ${action}: ${REF_FORGERY}` : undefined;
        }
        case "config":
            if (hasFlag(args, "-e", "--edit"))
                return `editing git config: ${REF_FORGERY}`;
            if (args.some((a) => CONFIG_READS.includes(a)))
                return undefined;
            return args.some((a) => REMOTE_CONFIG_KEY.test(a)) ? `changing remote config: ${REF_FORGERY}` : undefined;
        case "fetch":
            return fetchWritesRefs(args) ? `fetching into an explicit local ref: ${REF_FORGERY}` : undefined;
        case "pull":
            return fetchWritesRefs(args) ? `pulling into an explicit local ref: ${REF_FORGERY}` : undefined;
        case "reflog":
            return args[0] === "expire" || args[0] === "delete" ? "expiring the reflog is not allowed" : undefined;
        case "stash":
            return args[0] === "clear" || args[0] === "drop" ? "dropping stashes is not allowed" : undefined;
        case "commit":
        case "merge":
        case "rebase":
        case "cherry-pick":
        case "revert":
        case "am":
            return onProtected ? `changing ${currentBranch} directly is not allowed; create a branch feat/<n>-short-name` : undefined;
        default:
            return undefined;
    }
}
const realDeps = {
    currentBranch: (cwd) => {
        try {
            return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        }
        catch {
            return undefined;
        }
    },
};
export function gitSafety(input, deps = realDeps) {
    const call = checkTool(input.tool_name, input.tool_input);
    if (!call.ok)
        return block("git-safety", call.reason);
    if (call.kind !== "shell")
        return allow;
    const command = str(call.input.command) ?? "";
    if (!/\bgit\b/.test(command))
        return allow;
    let branch;
    let branchLoaded = false;
    for (const words of splitCommands(command)) {
        const inv = gitInvocation(words);
        if (!inv)
            continue;
        if (!branchLoaded) {
            branch = deps.currentBranch(input.cwd ?? process.cwd());
            branchLoaded = true;
        }
        const reason = checkGit(inv.sub, inv.args, branch, inv.configs);
        if (reason)
            return block("git-safety", `Blocked \`${words.join(" ")}\`: ${reason}. Ask a human if this is really needed.`);
    }
    return allow;
}
