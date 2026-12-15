// Which work item a PR is for (#163, ADR 0018).
//
// The factory records the link itself, as one comment on the PR written by its own account, when a person with
// write access claims the PR for a ticket. Every consumer (checks, cost cap, usage, review record) gets the work
// item from `prWorkItem`, and nowhere else. The PR's description, branch, author and assignees are set by whoever
// opened or can edit the PR, so they never pick a ticket. A `Closes #n` line is only a hint: if it disagrees with
// the link, neither ticket is touched and a person decides.
// A PR with no link is reviewed and capped under its own number, so it can't change or be charged to any ticket.
import type { WorkItemId } from "./contracts.js";
import { factoryRecords, fencedJson, type GitHubCommentApiOptions, type IssueCommentApi } from "./issue-state.js";
import { RESOLVER_PERMISSIONS, type PermissionLookup } from "./issue-resolution.js";

export const LINK_COMMENT_MARKER = "<!-- factory-link v1 -->";
const END_MARKER = "<!-- /factory-link -->";

export interface PrLink {
  v: 1;
  /** The PR the record is on, so a copy on another PR means nothing. */
  pr: number;
  work_item: WorkItemId;
  /** The person who claimed it. */
  by: string;
  at: string;
}

const FIELDS: Record<keyof PrLink, (v: unknown) => boolean> = {
  v: (v) => v === 1,
  pr: (v) => Number.isSafeInteger(v) && (v as number) > 0,
  work_item: (v) => typeof v === "string" && /^#[1-9][0-9]{0,8}$/.test(v),
  by: (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(v),
  at: (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(v),
};

function checkLink(data: unknown): PrLink {
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("the factory's link is not an object");
  const o = data as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !(k in FIELDS));
  const bad = Object.entries(FIELDS).filter(([k, ok]) => !ok(o[k])).map(([k]) => k);
  if (extra.length || bad.length) throw new Error(`the factory's link is not valid (${[...extra, ...bad].join(", ")})`);
  return data as PrLink;
}

export function renderLinkComment(link: PrLink): string {
  checkLink(link);
  return [
    LINK_COMMENT_MARKER,
    `**Factory:** this PR is for ${link.work_item}. Its reviews, tokens and state count there. ` +
      "Please don't edit this comment: the factory stops trusting it if anyone does. To change the ticket, delete it and link the PR again.",
    "",
    "```json",
    fencedJson(link),
    "```",
    END_MARKER,
    "",
  ].join("\n");
}

export function isLinkComment(body: string | null | undefined): boolean {
  return typeof body === "string" && body.trimStart().startsWith(LINK_COMMENT_MARKER);
}

export function parseLinkComment(body: string): PrLink {
  const m = isLinkComment(body) ? /```json\n([\s\S]*?)\n```\n<!-- \/factory-link -->/.exec(body) : null;
  if (!m) throw new Error("the factory's link comment has no link in it");
  let data: unknown;
  try {
    data = JSON.parse(m[1]!);
  } catch {
    throw new Error("the factory's link does not parse");
  }
  return checkLink(data);
}

/** Issue numbers in this repo (`owner/name`) that a description asks GitHub to close. HTML comments don't count. */
export function closingRefs(body: string | null | undefined, repo: string): number[] {
  const text = (body ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const refs = text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/issues\/|([^/\s#]+\/[^/\s#]+)?#)(\d+)\b/gi);
  return [...refs]
    .filter((m) => (m[1] ?? m[2] ?? repo).toLowerCase() === repo.toLowerCase())
    .map((m) => Number(m[3]));
}

export interface IssueInfo {
  isPullRequest: boolean;
  open: boolean;
  body: string;
}

export interface LinkDeps {
  /** `owner/name` */
  repo: string;
  comments: Pick<IssueCommentApi, "list" | "create">;
  issue: (n: number) => Promise<IssueInfo>;
  permission: PermissionLookup;
  trustedAuthors?: readonly string[];
  now?: Date;
}
type ReadDeps = Omit<LinkDeps, "permission" | "now">;

/** The link recorded on the PR, or undefined. Throws if there is one that can't be trusted. */
async function recordedLink(pr: number, d: ReadDeps): Promise<PrLink | undefined> {
  const found = await factoryRecords(d.comments, pr, isLinkComment, {
    editable: false,
    ...(d.trustedAuthors ? { trustedAuthors: d.trustedAuthors } : {}),
  });
  if (found.length > 1) throw new Error(`PR #${pr} has more than one factory link; a person must delete the wrong one`);
  if (!found[0]) return undefined;
  const link = parseLinkComment(found[0].body ?? "");
  if (link.pr !== pr) throw new Error(`the factory link on PR #${pr} was made for PR #${link.pr}`);
  return link;
}

/** Why the description's closing lines rule this ticket out, or undefined. */
function disagreement(body: string, item: WorkItemId, repo: string): string | undefined {
  const refs = closingRefs(body, repo).map((n) => `#${n}`);
  return refs.length && !refs.includes(item) ? `the PR's description closes ${refs.join(", ")}, not ${item}` : undefined;
}

export interface PrWorkItem {
  /** The linked ticket, else the PR's own number. */
  work_item: WorkItemId;
  linked: boolean;
  /** A person has to look before any agent runs. One line. `work_item` is then the PR's own number. */
  problem?: string;
}

/** The one place a PR's work item is worked out. Never throws: what can't be read or trusted is a problem. */
export async function prWorkItem(pr: number, d: ReadDeps): Promise<PrWorkItem> {
  const own: PrWorkItem = { work_item: `#${pr}`, linked: false };
  try {
    const link = await recordedLink(pr, d);
    if (!link) return own;
    const why = disagreement((await d.issue(pr)).body, link.work_item, d.repo);
    return why ? { ...own, problem: `this PR is linked to ${link.work_item}, but ${why}` } : { work_item: link.work_item, linked: true };
  } catch (e) {
    return { ...own, problem: (e as Error).message.replace(/[\u0000-\u001f\u007f]+/g, " ") };
  }
}

export interface ClaimInput {
  pr: number;
  work_item: WorkItemId;
  /** The person asking: in CI the workflow run's actor, never anything written in the PR. */
  by: string;
  factoryLogins?: readonly string[];
}
export type ClaimResult = { outcome: "linked" | "unchanged"; link: PrLink };

/** Record that a PR is for a work item. Throws, having written nothing, if it may not be. */
export async function linkPr(i: ClaimInput, d: LinkDeps): Promise<ClaimResult> {
  const now = d.now ?? new Date();
  const link = checkLinkRequest({ v: 1, pr: i.pr, work_item: i.work_item, by: i.by, at: now.toISOString() });
  if ((i.factoryLogins ?? []).some((f) => f.trim().toLowerCase() === i.by.toLowerCase())) {
    throw new Error(`${i.by} is the factory's own account; only a person can link a PR`);
  }
  const permission = await d.permission(i.by);
  if (!(RESOLVER_PERMISSIONS as readonly string[]).includes(permission)) {
    throw new Error(`${i.by} has ${permission || "no"} access; write access is needed to link a PR`);
  }
  const existing = await recordedLink(i.pr, d);
  if (existing && existing.work_item !== i.work_item) {
    throw new Error(`PR #${i.pr} is already linked to ${existing.work_item}; delete that comment first if it is wrong`);
  }
  const pr = await d.issue(i.pr);
  if (!pr.isPullRequest) throw new Error(`#${i.pr} is not a pull request`);
  const item = await d.issue(Number(i.work_item.slice(1)));
  if (item.isPullRequest) throw new Error(`${i.work_item} is a pull request, not a ticket`);
  if (!item.open) throw new Error(`${i.work_item} is closed`);
  const why = disagreement(pr.body, i.work_item, d.repo);
  if (why) throw new Error(`${why}; correct one of them first`);
  if (existing) return { outcome: "unchanged", link: existing };

  const made = await d.comments.create(i.pr, renderLinkComment(link));
  if (!(await recordedLink(i.pr, d))) {
    throw new Error(`the link was written by ${made.user?.login ?? "an unknown account"}, which the factory doesn't trust, so it won't count; add that account to FACTORY_LOGINS or use the Factory link workflow`);
  }
  return { outcome: "linked", link };
}

function checkLinkRequest(link: PrLink): PrLink {
  if (/\[bot\]$/i.test(link.by)) throw new Error(`${link.by} is a bot; only a person can link a PR`);
  return checkLink(link);
}

/** Reads an issue or PR from the GitHub REST API. */
export function githubIssueReader(o: GitHubCommentApiOptions): LinkDeps["issue"] {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = `${(o.apiUrl ?? "https://api.github.com").replace(/\/$/, "")}/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.repo)}`;
  return async (n) => {
    const res = await doFetch(`${base}/issues/${n}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${o.token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`could not read #${n} from GitHub: HTTP ${res.status}`);
    const i = (await res.json()) as { pull_request?: unknown; state?: unknown; body?: unknown };
    return { isPullRequest: i.pull_request !== undefined, open: i.state === "open", body: typeof i.body === "string" ? i.body : "" };
  };
}
