// Where a clone's usage log lives (#142, ADR 0016): in the user's home folder, outside the project,
// because the OS sandbox lets agent commands write inside the project and nowhere else of ours.
//   ~/.software-factory/projects/<folder name>-<hash of its real path>/usage.jsonl
// The recorder hook writes it, the cost-cap hook and the orchestrator read it, so all three must
// agree. Keep identical copies in core-safety, usage-recorder and orchestrator (a test checks this).
// Node built-ins only.
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
/** Under the home folder. The sandbox settings deny writes to it as well. */
export const FACTORY_HOME = ".software-factory";
export function factoryHome() {
    const home = homedir();
    if (!isAbsolute(home))
        throw new Error("the home folder is unknown, so the factory's own files can't be found");
    return join(home, FACTORY_HOME);
}
/** The repo a path is in: the nearest folder at or above it holding `.git`, else the path itself. */
export function usageRoot(start) {
    for (let dir = resolve(start);; dir = dirname(dir)) {
        try {
            lstatSync(join(dir, ".git"));
            return dir;
        }
        catch (err) {
            const code = err.code;
            if (code !== "ENOENT" && code !== "ENOTDIR")
                throw err;
        }
        if (dirname(dir) === dir)
            return resolve(start);
    }
}
/** The factory's folder for the repo at `root`. Throws if it would be inside the repo, where agents can write. */
export function projectDataDir(root) {
    const real = realpathSync(root);
    const home = realpathSync(homedir());
    const rel = relative(real, join(home, FACTORY_HOME));
    if (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) {
        throw new Error(`${factoryHome()} is inside the project, where agents can write; start the session in a folder below your home folder`);
    }
    const id = createHash("sha256").update(real).digest("hex").slice(0, 16);
    return join(factoryHome(), "projects", `${basename(real).replace(/[^A-Za-z0-9._-]/g, "_")}-${id}`);
}
export function usageLogFile(root) {
    return join(projectDataDir(root), "usage.jsonl");
}
