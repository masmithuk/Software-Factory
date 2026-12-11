#!/usr/bin/env node
// Hook entry point. Reads the Claude Code hook payload on stdin.
// Fails closed: if anything goes wrong, exit 2 so the tool call is blocked.

import { readFileSync } from "node:fs";
import { handle, writeLog, type HookInput } from "./guard.ts";

try {
  const input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
  const root = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
  const result = handle(input, { root });
  if (result.log) writeLog(root, result.log);
  if (result.output) process.stdout.write(JSON.stringify(result.output));
  process.exit(0);
} catch (err) {
  process.stderr.write(`Live-data guard failed and is blocking to be safe: ${(err as Error).message}\n`);
  process.exit(2);
}
