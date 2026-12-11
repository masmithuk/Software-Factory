// Adapts a pure hook function to Claude Code's command-hook protocol:
// JSON on stdin; exit 2 + stderr blocks; exit 0 allows (optional JSON systemMessage).
import type { HookInput, HookResult } from "./types.js";

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHook(handler: (input: HookInput) => HookResult): Promise<void> {
  let input: HookInput;
  try {
    input = JSON.parse(await readStdin()) as HookInput;
  } catch {
    // Fail closed: if we cannot read what the agent is doing, we cannot allow it.
    process.stderr.write("[factory] hook could not parse its input; blocking.\n");
    process.exit(2);
  }
  let result: HookResult;
  try {
    result = handler(input);
  } catch (err) {
    process.stderr.write(`[factory] hook error, blocking: ${String(err)}\n`);
    process.exit(2);
  }
  if (result.decision === "block") {
    process.stderr.write(`${result.reason}\n`);
    process.exit(2);
  }
  if (result.systemMessage) process.stdout.write(JSON.stringify({ systemMessage: result.systemMessage }));
  process.exit(0);
}
