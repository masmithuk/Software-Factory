#!/usr/bin/env node
// Loads the hook lazily behind the fail-closed launcher, so a load failure blocks too.
import { failClosed } from "../fail-closed.js";
await failClosed("record-activity", async () => {
    const [{ runHook }, { recordActivity }] = await Promise.all([import("../run.js"), import("../tests-run.js")]);
    await runHook((input) => recordActivity(input));
});
