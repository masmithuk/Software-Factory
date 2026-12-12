#!/usr/bin/env node
// Stop / SubagentStop usage recorder (#52). Not a safety hook: it fails open, so a
// recording failure is logged and flagged but never blocks work (ADR 0012).
import { failOpen, flag } from "../fail-open.js";

const NAME = "usage";

await failOpen(NAME, async () => {
  const [{ defaultDeps, planRows, writePlan }, { readFileSync }] = await Promise.all([import("../record.js"), import("node:fs")]);
  const input = JSON.parse(readFileSync(0, "utf8")) as import("../record.js").StopInput;
  const deps = defaultDeps();
  const plan = planRows(input, deps);
  writePlan(plan, deps.store);
  if (plan.flags.length) flag(NAME, plan.flags.join(" "));
});
