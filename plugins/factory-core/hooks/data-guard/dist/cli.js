// Hook logic entry. Reads the Claude Code hook payload on stdin and exits with a decision.
// Loaded by bin/data-guard.ts behind the fail-closed launcher; it also blocks on its own errors.
import { readFileSync } from "node:fs";
import { handle, writeLog } from "./guard.js";
export function main() {
    try {
        const input = JSON.parse(readFileSync(0, "utf8"));
        const root = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
        const result = handle(input, { root });
        if (result.log)
            writeLog(root, result.log);
        if (result.output)
            process.stdout.write(JSON.stringify(result.output));
    }
    catch (err) {
        process.stderr.write(`Live-data guard failed and is blocking to be safe: ${err.message}\n`);
        process.exit(2);
    }
    process.exit(0);
}
