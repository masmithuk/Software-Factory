#!/usr/bin/env node
// Cost cap before every tool that starts a model run (#116, #144). Loads the hook lazily behind the
// fail-closed launcher, so a load failure blocks too (ADR 0012).
import { failClosed } from "../fail-closed.js";
await failClosed("cost-cap", async () => {
    const [{ runHook }, { costCap }] = await Promise.all([import("../run.js"), import("../cost-cap.js")]);
    await runHook((input) => costCap(input));
});
