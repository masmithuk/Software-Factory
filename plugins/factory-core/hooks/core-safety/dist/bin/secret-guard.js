#!/usr/bin/env node
// Loads the hook lazily behind the fail-closed launcher, so a load failure blocks too.
import { failClosed } from "../fail-closed.js";
await failClosed("secret-guard", async () => {
    const [{ runHook }, { secretGuard }] = await Promise.all([import("../run.js"), import("../secrets.js")]);
    await runHook((input) => secretGuard(input));
});
