#!/usr/bin/env node
// Loads the hook lazily behind the fail-closed launcher, so a load failure blocks too.
import { failClosed } from "../fail-closed.js";
await failClosed("git-safety", async () => {
    const [{ runHook }, { gitSafety }] = await Promise.all([import("../run.js"), import("../git-safety.js")]);
    await runHook((input) => gitSafety(input));
});
