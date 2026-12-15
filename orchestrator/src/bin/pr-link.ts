// Which work item a PR is for (#163, ADR 0018). Needs GITHUB_TOKEN.
//   pr-link show --pr <n> --repo <owner/name> [--factory-logins a,b]
//     Prints { work_item, linked, problem? } JSON: the ticket the factory linked the PR to, else the PR's own number.
//     `problem` means a person has to look before an agent runs. Always exit 0, so the caller decides.
//   pr-link set --pr <n> --work-item '#n' --by <login> --repo <owner/name> [--factory-logins a,b]
//     Links the PR to the ticket, as a comment on the PR. --by is the person asking, who needs write access. CI takes
//     it from the workflow run, never from the PR. Exit 0: linked, or already was. Exit 1: refused, nothing written.
// Exit 2: bad usage.
import { parseArgs } from "node:util";
import type { WorkItemId } from "../contracts.js";
import { githubPermissionLookup } from "../issue-resolution.js";
import { issueStoreOptions } from "../issue-state.js";
import { githubIssueReader, linkPr, prWorkItem } from "../pr-link.js";

const HELP = [
  "usage: pr-link show --pr <n> --repo <owner/name> [--factory-logins a,b]",
  "       pr-link set --pr <n> --work-item '#n' --by <login> --repo <owner/name> [--factory-logins a,b]",
].join("\n");

function usage(message: string): never {
  process.stderr.write(`${message}\n${HELP}\n`);
  process.exit(2);
}

function args() {
  try {
    return parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        pr: { type: "string" },
        "work-item": { type: "string" },
        by: { type: "string" },
        repo: { type: "string" },
        "factory-logins": { type: "string" },
      },
    });
  } catch (e) {
    usage((e as Error).message);
  }
}

const { values, positionals } = args();
const [command] = positionals;
if (command !== "show" && command !== "set") usage(command ? `unknown command: ${command}` : "missing command");
if (!/^[1-9][0-9]*$/.test(values.pr ?? "")) usage("--pr must be a PR number");
const pr = Number(values.pr);
const repo = values.repo ?? "";
const token = process.env.GITHUB_TOKEN ?? "";
const apiUrl = process.env.GITHUB_API_URL;
const factoryLogins = (values["factory-logins"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

let store;
try {
  store = issueStoreOptions({ repo, token, ...(apiUrl ? { apiUrl } : {}), factoryLogins });
} catch (e) {
  usage((e as Error).message);
}
const [owner = "", name = ""] = repo.split("/");
const connection = { owner, repo: name, token, ...(apiUrl ? { apiUrl } : {}) };
const deps = {
  repo,
  comments: store.api,
  issue: githubIssueReader(connection),
  ...(store.trustedAuthors ? { trustedAuthors: store.trustedAuthors } : {}),
};

if (command === "show") {
  process.stdout.write(`${JSON.stringify(await prWorkItem(pr, deps), null, 2)}\n`);
} else {
  const item = values["work-item"] ?? "";
  if (!/^#[1-9][0-9]*$/.test(item)) usage("--work-item must look like #20");
  if (!values.by) usage("set needs --by");
  try {
    const result = await linkPr({ pr, work_item: item as WorkItemId, by: values.by, factoryLogins }, { ...deps, permission: githubPermissionLookup(connection) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (e) {
    process.stderr.write(`Not linked: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
