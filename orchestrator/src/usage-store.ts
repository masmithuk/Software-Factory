// Usage records on the work item's own GitHub issue (#132, ADR 0015).
//
// In CI the cost cap can't count `.factory/usage.jsonl`: the only copy there is the PR head's, which the PR
// writes. Instead each agent run in CI adds one factory-owned comment to the work item's issue, holding one
// usage entry (ids and numbers only, the usage-entry contract). Same trust rule as work-item state (ADR 0013):
// only comments by the factory's own accounts are read; look-alikes by anyone else are ignored. An edited
// record is refused, whoever edited it (#157, ADR 0018).
// One comment per run, never edited, so two runs finishing together can't overwrite each other's spend.
import { validate, type UsageEntry, type WorkItemId } from "./contracts.js";
import { checkRecords, fencedJson, factoryRecords, trustedCommentFilter, type IssueComment, type IssueStateStoreOptions } from "./issue-state.js";

export const USAGE_COMMENT_MARKER = "<!-- factory-usage v1 -->";
const END_MARKER = "<!-- /factory-usage -->";

export interface UsageStore {
  /** Every recorded run for the work item. Throws if a record can't be trusted. */
  list(id: WorkItemId): Promise<UsageEntry[]>;
  append(entry: UsageEntry): Promise<void>;
}

export function renderUsageComment(entry: UsageEntry): string {
  const r = validate("usage-entry", entry);
  if (!r.ok) throw new Error(`invalid usage entry: ${r.errors.join("; ")}`);
  return [
    USAGE_COMMENT_MARKER,
    entry.outcome === "stopped"
      ? `**Factory usage** for ${entry.work_item}: a run was stopped before any model call (${entry.reason}). No tokens used. Part of the factory's records, so please don't edit or delete it.`
      : isPauseEvent(entry)
      ? `**Factory usage** for ${entry.work_item}: ${entry.outcome} (${entry.pause_cause ?? "cause unknown"}). No tokens used. Part of the factory's records, so please don't edit or delete it.`
      : `**Factory usage** for ${entry.work_item}: one agent run in CI. It counts towards the item's cost cap, so please don't edit or delete it.`,
    "",
    "```json",
    fencedJson(entry),
    "```",
    END_MARKER,
    "",
  ].join("\n");
}

/** A pause or resume on its own: an event in the log, not an agent run (#138). */
export function isPauseEvent(e: UsageEntry): boolean {
  return e.model === "none" && (e.outcome === "paused" || e.outcome === "resumed");
}

/** Any event that isn't an agent run: a pause, a resume, or a run stopped before it began (#164). */
export function isEventOnly(e: UsageEntry): boolean {
  return e.outcome === "stopped" || isPauseEvent(e);
}

export function isUsageComment(body: string | null | undefined): boolean {
  return typeof body === "string" && body.trimStart().startsWith(USAGE_COMMENT_MARKER);
}

/** Read the entry from a comment body. Throws if it isn't a well-formed usage entry. */
export function parseUsageComment(body: string): UsageEntry {
  const m = isUsageComment(body) ? /```json\n([\s\S]*?)\n```\n<!-- \/factory-usage -->/.exec(body) : null;
  if (!m) throw new Error("usage comment has no usage block");
  let data: unknown;
  try {
    data = JSON.parse(m[1]!);
  } catch {
    throw new Error("usage comment JSON does not parse");
  }
  const r = validate("usage-entry", data);
  if (!r.ok) throw new Error(`usage comment is not a valid usage entry: ${r.errors.join("; ")}`);
  return r.value;
}

export function issueCommentUsageStore(o: IssueStateStoreOptions): UsageStore {
  const rules = { editable: false, ...(o.trustedAuthors ? { trustedAuthors: o.trustedAuthors } : {}) };
  return {
    async list(id) {
      const ours = await factoryRecords(o.api, Number(id.slice(1)), isUsageComment, rules);
      return ours.map((c) => {
        const entry = parseUsageComment(c.body ?? "");
        if (entry.work_item !== id) throw new Error(`usage comment on issue ${id} is for ${entry.work_item}`);
        return entry;
      });
    },
    async append(entry) {
      await o.api.create(Number(entry.work_item.slice(1)), renderUsageComment(entry));
    },
  };
}

/** Every factory usage record in the repo from `since` on, for the monthly budget (#138). Same trust rule as above. */
export async function repoUsage(
  api: { listSince(since: Date, wanted: (c: IssueComment) => boolean): Promise<IssueComment[]> },
  trustedAuthors: readonly string[] | undefined,
  since: Date,
): Promise<UsageEntry[]> {
  const ours = await api.listSince(since, trustedCommentFilter(trustedAuthors));
  return checkRecords(ours, isUsageComment, { editable: false, ...(trustedAuthors ? { trustedAuthors } : {}) }, "in this repo")
    .map((c) => parseUsageComment(c.body ?? ""));
}

/**
 * Tokens and outcome from a Claude Code `--output-format json` reply. A missing or unreadable reply still
 * happened, so it is `usage_unknown` with 0 tokens (#52), never dropped.
 */
export function replyUsage(raw: string | undefined): Pick<UsageEntry, "tokens" | "outcome"> {
  const unknown = { tokens: { input: 0, output: 0 }, outcome: "usage_unknown" } as const;
  let reply: { usage?: Record<string, unknown> | null; is_error?: unknown } | null;
  try {
    reply = JSON.parse(raw ?? "") as typeof reply;
  } catch {
    return unknown;
  }
  const u = reply?.usage;
  const count = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
  const input = count(u?.input_tokens);
  const output = count(u?.output_tokens);
  if (input === undefined || output === undefined) return unknown;
  return {
    tokens: {
      input,
      output,
      cache_read: count(u?.cache_read_input_tokens) ?? 0,
      cache_write: count(u?.cache_creation_input_tokens) ?? 0,
    },
    outcome: reply?.is_error === true ? "failed" : "ok",
  };
}
