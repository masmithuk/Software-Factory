#!/usr/bin/env node
// Loads the hook lazily behind the fail-closed launcher, so a load failure blocks too.
import { failClosed } from "../fail-closed.js";
await failClosed("sandbox-preflight", async () => {
    const [{ runHook }, { sandboxPreflight }] = await Promise.all([import("../run.js"), import("../sandbox.js")]);
    await runHook((input) => sandboxPreflight(input));
});
