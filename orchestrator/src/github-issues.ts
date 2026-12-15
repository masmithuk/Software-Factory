// The GitHub calls pausing needs beyond comments (#138): labels, the status issue, and restarting a stopped run.
// Permissions: `issues: write`; `actions: write` and `pull-requests: read` only where a run is restarted.
import { githubIssueCommentApi, type GitHubCommentApiOptions, type IssueComment, type IssueCommentApi } from "./issue-state.js";

export interface GitHubIssue {
  number: number;
  body: string;
  labels: string[];
  user: { login: string };
}

export interface IssuesApi extends IssueCommentApi {
  /** The `wanted` issue comments in the repo updated since then, with their edit history (ADR 0018). */
  listSince(since: Date, wanted: (c: IssueComment) => boolean): Promise<IssueComment[]>;
  /** Open issues and PRs with this label. */
  listByLabel(label: string): Promise<GitHubIssue[]>;
  addLabel(issue: number, label: string): Promise<void>;
  /** Fine if the label isn't there. */
  removeLabel(issue: number, label: string): Promise<void>;
  createIssue(issue: { title: string; body: string; labels: string[] }): Promise<{ number: number }>;
  updateIssue(issue: number, body: string): Promise<void>;
  /** Run the failed jobs of a finished workflow run again, with the event it first ran for. */
  rerunFailedJobs(run: number): Promise<void>;
  runHeadSha(run: number): Promise<string>;
  pull(pr: number): Promise<{ open: boolean; head: string }>;
}

const MAX_PAGES = 100;

export function githubIssuesApi(o: GitHubCommentApiOptions): IssuesApi {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = `${(o.apiUrl ?? "https://api.github.com").replace(/\/$/, "")}/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.repo)}`;
  async function call(method: string, path: string, body?: unknown, allow: readonly number[] = []): Promise<unknown> {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${o.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (allow.includes(res.status)) return undefined;
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]} failed: HTTP ${res.status}`);
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : undefined;
  }
  async function pages<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await call("GET", `${path}&per_page=100&page=${page}`);
      if (!Array.isArray(batch)) throw new Error(`GitHub GET ${path.split("?")[0]}: unexpected response`);
      all.push(...(batch as T[]));
      if (batch.length < 100) return all;
    }
    throw new Error(`GitHub GET ${path.split("?")[0]}: too many results to read`);
  }
  interface RawIssue { number: number; body?: string | null; labels?: ({ name?: string } | string)[]; user?: { login?: string } | null }

  const comments = githubIssueCommentApi(o);
  return {
    ...comments,
    // REST can list a whole repo's comments, but only GraphQL says who edited one.
    listSince: async (since, wanted) => {
      const found = await pages<IssueComment>(`/issues/comments?since=${encodeURIComponent(since.toISOString())}&sort=created&direction=asc`);
      return comments.byId(found.filter(wanted).map((c) => {
        if (!c.node_id) throw new Error("GitHub GET /issues/comments: unexpected response");
        return c.node_id;
      }));
    },
    listByLabel: async (label) =>
      (await pages<RawIssue>(`/issues?state=open&labels=${encodeURIComponent(label)}`)).map((i) => ({
        number: i.number,
        body: i.body ?? "",
        labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
        user: { login: i.user?.login ?? "" },
      })),
    addLabel: async (issue, label) => void (await call("POST", `/issues/${issue}/labels`, { labels: [label] })),
    removeLabel: async (issue, label) => void (await call("DELETE", `/issues/${issue}/labels/${encodeURIComponent(label)}`, undefined, [404])),
    createIssue: async (issue) => {
      const r = (await call("POST", "/issues", issue)) as { number?: unknown } | undefined;
      if (typeof r?.number !== "number") throw new Error("GitHub issue create: unexpected response");
      return { number: r.number };
    },
    updateIssue: async (issue, body) => void (await call("PATCH", `/issues/${issue}`, { body })),
    rerunFailedJobs: async (run) => void (await call("POST", `/actions/runs/${run}/rerun-failed-jobs`)),
    runHeadSha: async (run) => String(((await call("GET", `/actions/runs/${run}`)) as { head_sha?: unknown }).head_sha ?? ""),
    pull: async (pr) => {
      const r = (await call("GET", `/pulls/${pr}`)) as { state?: unknown; head?: { sha?: unknown } };
      return { open: r.state === "open", head: String(r.head?.sha ?? "") };
    },
  };
}
