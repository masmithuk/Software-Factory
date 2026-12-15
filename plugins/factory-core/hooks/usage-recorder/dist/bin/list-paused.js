#!/usr/bin/env node
// SessionStart: list paused work items and their reasons (#138). Not a safety hook: it fails open (ADR 0012).
import { failOpen } from "../fail-open.js";
await failOpen("paused", async () => {
    const [{ allPaused, describePaused }, { findRepoRoot }, { readFileSync }] = await Promise.all([
        import("../paused.js"), import("../work-item.js"), import("node:fs"),
    ]);
    const input = JSON.parse(readFileSync(0, "utf8"));
    const root = findRepoRoot(input.cwd ?? process.cwd());
    const items = root ? allPaused(root) : [];
    if (!items.length)
        return;
    const text = `Factory work paused on a limit (nothing has failed):\n${items.map((p) => `- ${describePaused(p)}`).join("\n")}`;
    process.stdout.write(`${JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } })}\n`);
});
