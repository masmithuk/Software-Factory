#!/usr/bin/env node
// Loads the guard lazily behind the fail-closed launcher, so a load failure blocks too.
import { failClosed } from "../fail-closed.js";
await failClosed("data-guard", async () => {
    const { main } = await import("../cli.js");
    main();
});
