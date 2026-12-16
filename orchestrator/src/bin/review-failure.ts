// Says why a CI review failed or was stopped, on the PR and in the usage records (#164).
//   review-failure --task '#n' --failure <f> [--reply <reply.json>]… [--repair-failure <f>] --markdown <f> [--config <f>]
//                  --repo <owner/name> [--factory-logins a,b]      (with GITHUB_TOKEN)
// <failure> is { reason, http_status? }, from `pause run --failure-out` or the workflow. Missing or unreadable: unknown.
// --reply: each agent reply of this run, already recorded with `usage record-reply`. None means that no model was
// called, so this records the refusal itself, with 0 tokens.
// --repair-failure: the same for the one repair of the reply. A missing file means that it didn't fail.
// --markdown: the PR comment. Text already there (the rejected reply's errors) is kept, and the reason added to it.
// Prints { failure, run, total, cap }. Exit 0: reported, even if GitHub couldn't be reached. Exit 2: bad usage.
// The workflow also takes this file's presence to mean that the factory knows #164: it can run against an older one.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CONFIG, loadConfigFile } from "../config.js";
import type { WorkItemId } from "../contracts.js";
import { issueStoreOptions } from "../issue-state.js";
import { failureComment, readFailure, renderFailure, stoppedEntry, type FailureReport } from "../review-failure.js";
import { cappedTokens, workItemTokens } from "../usage.js";
import { issueCommentUsageStore, replyUsage } from "../usage-store.js";

const HELP = "usage: review-failure --task '#n' --failure <f> [--reply <reply.json>]… [--repair-failure <f>] --markdown <f> [--config <f>] --repo <owner/name> [--factory-logins a,b]";
const read = (file: string): string | undefined => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
const warn = (what: string, e: unknown) => process.stderr.write(`::warning::${what}: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ")}\n`);

try {
  const { values } = parseArgs({
    options: {
      task: { type: "string" }, failure: { type: "string" }, reply: { type: "string", multiple: true }, "repair-failure": { type: "string" }, markdown: { type: "string" },
      config: { type: "string" }, repo: { type: "string" }, "factory-logins": { type: "string" },
    },
  });
  if (!/^#[0-9]+$/.test(values.task ?? "") || !values.failure || !values.markdown) throw new Error("--task, --failure and --markdown are needed");
  const id = values.task as WorkItemId;
  const replies = values.reply ?? [];
  const failure = readFailure(read(resolve(values.failure)));
  const repair = values["repair-failure"] ? read(resolve(values["repair-failure"])) : undefined;
  const store = issueCommentUsageStore(issueStoreOptions({
    ...(values.repo ? { repo: values.repo } : {}),
    ...(process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : {}),
    ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}),
    factoryLogins: (values["factory-logins"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  }));

  if (!replies.length) {
    await store.append(stoppedEntry(id, "review", failure, new Date())).catch((e: unknown) => warn("The stopped review was not recorded", e));
  }
  const total = await store.list(id).then((entries) => workItemTokens(entries, id), (e: unknown) => void warn(`The total for ${id} could not be read`, e));
  const used = replies.map((f) => replyUsage(read(resolve(f))));
  const config = await (values.config ? loadConfigFile(resolve(values.config)) : Promise.resolve(DEFAULT_CONFIG))
    .catch((e: unknown) => void warn("The config could not be read", e));
  const report: FailureReport = {
    failure, ...(repair === undefined ? {} : { repair: readFailure(repair) }), work_item: id, called: replies.length > 0,
    ...(used.some((u) => u.outcome === "usage_unknown") ? {} : { run: used.reduce((sum, u) => sum + cappedTokens(u.tokens), 0) }),
    ...(total === undefined ? {} : { total }),
    ...(config ? { cap: config.caps.max_tokens_per_task } : {}),
  };
  const file = resolve(values.markdown);
  const said = read(file)?.trimEnd();
  writeFileSync(file, said ? `${said}\n\n${renderFailure(report)}` : failureComment(report));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const status = failure.http_status === undefined ? "" : ` (HTTP ${failure.http_status})`;
  process.stdout.write(`::error title=The review did not finish::Reason: ${failure.reason}${status}. The PR comment has the details.\n`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${HELP}\n`);
  process.exitCode = 2;
}
