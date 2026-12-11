#!/usr/bin/env node
// Loads the hook lazily behind the fail-closed launcher, so a load failure blocks too.
import { failClosed } from "../fail-closed.js";
await failClosed("protected-paths", async () => {
    const [{ runHook }, { protectedPaths }] = await Promise.all([import("../run.js"), import("../protected-paths.js")]);
    await runHook((input) => protectedPaths(input));
});
