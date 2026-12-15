// Is the factory plugin in an app repo's .claude/settings.json the pinned release (#147, ADR 0018)?
//   marketplace-pin --repo <owner/name> --ref <FACTORY_REF> --sha <its verified commit> <app repo root>
// The workflows run it from the factory checkout their pin check verified. It reads the settings as data.
// Exit 0: yes, or there are no settings. Exit 1: no, with one `::error::` line for each reason, also when the file
// can't be read or could mean two things. Exit 2: bad usage.
import { lstatSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { marketplacePinProblems, parseStrictJson, type FactoryPin } from "../marketplace-pin.js";

const FILE = ".claude/settings.json";

function stat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function problemsIn(root: string, pin: FactoryPin): string[] {
  const check = (settings: unknown) => marketplacePinProblems(settings, pin);
  check({}); // a pin that isn't one is bad usage, whatever the settings say
  const folder = stat(join(root, ".claude"));
  if (folder?.isSymbolicLink()) return ["is reached through a link, so the plugin pin can't be checked. Commit it as a file."];
  const file = folder && stat(join(root, FILE));
  if (!file) return [];
  if (!file.isFile()) return ["is not an ordinary file, so the plugin pin can't be checked. Commit it as a file."];
  let settings: unknown;
  try {
    settings = parseStrictJson(readFileSync(join(root, FILE), "utf8"));
  } catch {
    return ["is not valid JSON, or gives a key twice, so the plugin pin can't be checked."];
  }
  return check(settings);
}

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { repo: { type: "string" }, ref: { type: "string" }, sha: { type: "string" } },
  });
  const [root, ...more] = positionals;
  if (!root || more.length) throw new Error("give the app repo's root");
  const problems = problemsIn(root, { repo: values.repo ?? "", ref: values.ref ?? "", sha: values.sha ?? "" });
  // The text can hold names from the settings: kept to one line, so it can't start another workflow command.
  for (const p of problems) process.stdout.write(`::error::${FILE} ${p.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")}\n`);
  if (problems.length) process.exitCode = 1;
  else process.stdout.write(`The plugin marketplaces match the factory pin ${values.ref}.\n`);
} catch (e) {
  process.stderr.write(`${(e as Error).message}\nusage: marketplace-pin --repo <owner/name> --ref <ref> --sha <commit> <app repo root>\n`);
  process.exitCode = 2;
}
