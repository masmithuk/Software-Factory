// The work item this clone is on, for the local cost cap and usage log (#160, ADR 0018).
//   work-item show [repoRoot]
//   work-item set '#n' [repoRoot]   Count work from now on towards ticket #n.
//   work-item clear [repoRoot]      No ticket: work counts towards the clone's shared "no ticket" total.
// For a person in their own terminal, or the orchestrator. Agents can't: the sandbox and protected-paths deny writes
// to .factory/state (ADR 0014). Moving to another ticket drops the old one's risk tier, so it counts as low until
// the orchestrator sets it (ADR 0011). Exit 0: done. Exit 1: not changed. Exit 2: bad usage.
import { resolve } from "node:path";
import { readActiveWorkItem, setActiveWorkItem } from "../risk.js";
import type { WorkItemId } from "../contracts.js";
import { usageRoot } from "../usage-log.js";

const HELP = "usage: work-item show [repoRoot] | work-item set '#n' [repoRoot] | work-item clear [repoRoot]";
const [command, ...rest] = process.argv.slice(2);
const id = command === "set" ? rest.shift() : undefined;
const known = command === "show" || command === "set" || command === "clear";
if (!known || rest.length > 1 || (command === "set" && !/^#[1-9][0-9]*$/.test(id ?? ""))) {
  process.stderr.write(`${command === "set" ? "the work item must look like #20" : "unknown command"}\n${HELP}\n`);
  process.exit(2);
}
try {
  const root = usageRoot(resolve(rest[0] ?? process.cwd()));
  if (command !== "show") await setActiveWorkItem(root, id as WorkItemId | undefined);
  process.stdout.write(`${JSON.stringify({ work_item: (await readActiveWorkItem(root)) ?? null })}\n`);
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exitCode = 1;
}
