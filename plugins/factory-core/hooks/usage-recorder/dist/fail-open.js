// Fail-open launcher for hooks that are NOT safety hooks (ADR 0012, #52).
// Safety hooks fail closed (fail-closed.ts in their packages). The usage recorder must
// never block work: any failure, crash, load error or timeout is logged to stderr,
// flagged to the user as a systemMessage, and the process exits 0.
// Imports Node built-ins only, so it still loads when the real hook module cannot.
/** Claude Code's hook timeout is 30s (hooks.json); give up quietly before it fires. */
export const WATCHDOG_MS = 25_000;
function message(err) {
    return err instanceof Error ? err.message : String(err);
}
/** Logs and flags a problem without blocking. Safe to call more than once. */
export function flag(name, why) {
    const text = `[factory:${name}] ${why} Not blocking: this hook fails open.`;
    try {
        process.stderr.write(`${text}\n`);
        process.stdout.write(`${JSON.stringify({ systemMessage: text })}\n`);
    }
    catch {
        // Nowhere to report; carry on.
    }
}
/** Runs `main`, then exits 0 whatever happens. */
export async function failOpen(name, main) {
    let flagged = false;
    const giveUp = (why) => {
        if (!flagged) {
            flagged = true;
            flag(name, why);
        }
        process.exit(0);
    };
    process.on("uncaughtException", (err) => giveUp(`Hook crashed: ${message(err)}.`));
    process.on("unhandledRejection", (err) => giveUp(`Hook crashed: ${message(err)}.`));
    // Exit 2 would block a Stop; any non-zero exit is a failure we only report.
    process.on("exit", (code) => {
        if (code === 0)
            return;
        if (!flagged)
            flag(name, `Hook exited with code ${code}.`);
        process.exitCode = 0;
    });
    // The environment may only shorten the watchdog (used by tests), never lengthen it.
    const requested = Number(process.env.FACTORY_HOOK_WATCHDOG_MS);
    const ms = requested > 0 && requested < WATCHDOG_MS ? requested : WATCHDOG_MS;
    setTimeout(() => giveUp(`Hook did not finish within ${ms}ms.`), ms).unref();
    try {
        await main();
    }
    catch (err) {
        return giveUp(`Hook failed to load or run: ${message(err)}.`);
    }
    process.exit(0);
}
