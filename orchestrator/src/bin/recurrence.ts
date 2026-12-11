// On-demand recurrence job (#13): `npm run recurrence -w orchestrator -- [repoRoot]`.
// Prints a RecurrenceReport as JSON. Suggests only; changes no work-item state.
import { runRecurrenceJob } from "../recurrence.js";

try {
  const report = await runRecurrenceJob(process.argv[2] ?? process.cwd());
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
