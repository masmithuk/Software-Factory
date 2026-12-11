// Fail-closed launcher for safety hooks (ADR 0012, #29).
// Claude Code only blocks a tool call on exit code 2. Any other non-zero exit, a crash
// before our code runs, or a hook timeout lets the action through. This module turns
// every unexpected outcome into exit 2. It imports Node built-ins only, and nothing else,
// so it still loads when the real hook module cannot. Keep identical copies in every
// hook package (a test checks this).
/** Claude Code's hook timeout is 30s (hooks.json); we must decide before it fires. */
export const WATCHDOG_MS = 25_000;
function message(err) {
    return err instanceof Error ? err.message : String(err);
}
/**
 * Runs `main`, which must load the real hook and end the process with an explicit
 * decision (process.exit 0 to allow, 2 to block). Anything else blocks.
 */
export async function failClosed(name, main) {
    let warned = false;
    const warn = (why) => {
        if (warned)
            return;
        warned = true;
        try {
            process.stderr.write(`[factory:${name}] ${why} Blocking to be safe: safety hooks fail closed.\n`);
        }
        catch {
            // stderr unavailable; the exit code alone still blocks.
        }
    };
    const block = (why) => {
        warn(why);
        process.exit(2);
    };
    process.on("uncaughtException", (err) => block(`Hook crashed: ${message(err)}.`));
    process.on("unhandledRejection", (err) => block(`Hook crashed: ${message(err)}.`));
    // Only 0 (allow) and 2 (block) are decisions; anything else becomes a block.
    process.on("exit", (code) => {
        if (code === 0 || code === 2)
            return;
        warn(`Hook exited with code ${code}.`);
        process.exitCode = 2;
    });
    // The environment may only shorten the watchdog (used by tests), never lengthen it.
    const requested = Number(process.env.FACTORY_HOOK_WATCHDOG_MS);
    const ms = requested > 0 && requested < WATCHDOG_MS ? requested : WATCHDOG_MS;
    setTimeout(() => block(`Hook did not finish within ${ms}ms.`), ms).unref();
    try {
        await main();
    }
    catch (err) {
        return block(`Hook failed to load or run: ${message(err)}.`);
    }
    // A working hook exits inside main(); reaching here means no decision was made.
    return block("Hook ended without a decision.");
}
