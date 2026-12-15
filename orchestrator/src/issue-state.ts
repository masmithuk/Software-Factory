// Work-item state on the work item's own GitHub issue (#98, ADR 0013).
//
// One factory-owned comment per item holds the state JSON between markers. The repo is public, so the
// comment keeps only the *public state*: ids, states, counters, fingerprint keys, file paths of the
// change, revisions, timestamps, logins and orchestrator-written reasons. Never code, finding text,
// check output or data values: free text (history notes, block details, finding messages) is dropped,
// and `publicStateErrors` refuses anything outside the allow-list, on save and on load.
//
// Trust: only a comment written by one of the factory's own accounts (`trustedAuthors`, e.g. the
// workflow token's `github-actions[bot]`) is read. Look-alike comments by anyone else are ignored.
// History is append-only: a save that would rewrite or drop earlier history is refused.
import { CATEGORIES, type Category, type Finding, type RiskTier, type Severity, type WorkItemId } from "./contracts.js";
import {
  fingerprintKey, PAUSE_CAUSES, STATES, RESUME_TARGETS,
  type BlockReason, type PausedInfo, type PauseRecord, type WorkItem, type WorkState,
} from "./state.js";
import { fileStateStore, type StateStore } from "./store.js";

export const STATE_COMMENT_MARKER = "<!-- factory-state v1 -->";
const END_MARKER = "<!-- /factory-state -->";
/** The Actions workflow token's account: the default (and in CI usually only) trusted author. */
export const DEFAULT_TRUSTED_AUTHORS: readonly string[] = ["github-actions[bot]"];
/** Put in place of free text that public state doesn't keep. */
export const WITHHELD = "(withheld: not kept in public state)";

// ---- public state ----

export interface PublicFinding {
  id: string;
  severity: Severity;
  category: Category;
  file: string;
  line?: number;
  end_line?: number;
  /** `fingerprintKey()` of the finding. */
  fingerprint: string;
  /** YYYY-MM-DD, from the fingerprint candidate. */
  date: string;
}

export interface PublicResolution {
  action: "resume" | "abandon";
  at: string;
  by: string;
  via: "label" | "issue-close";
  /** Orchestrator-written (`label … on issue #n`, `closed as not planned on issue #n`), else WITHHELD. */
  reason: string;
  blocked_reason: BlockReason;
  to: "building" | "checks" | "fixing" | "abandoned";
  fix_rounds?: "reset" | "keep";
}

export interface PublicState {
  v: 1;
  id: WorkItemId;
  state: WorkState;
  risk_tier?: RiskTier;
  fix_rounds: number;
  seen_fingerprints: string[];
  rereview_files?: string[];
  revision?: string;
  open_findings?: PublicFinding[];
  fixed_findings?: string[];
  blocked?: { reason: BlockReason; from: WorkState; notify: boolean; security?: true };
  resolutions?: PublicResolution[];
  /** Causes, times, ids and logins only, so both are kept as they are (#138). */
  paused?: PausedInfo;
  pauses?: PauseRecord[];
  history: { at: string; event: string; from: WorkState; to: WorkState }[];
}

const BLOCK_REASONS: readonly BlockReason[] = [
  "no-acceptance-criteria", "fix-round-cap", "repeat-fingerprint", "data-guard", "ambiguous-result", "cost-cap",
  "high-risk", "manual", "wrong-work-item", "unresolved-finding", "unreported-change",
];
const EVENTS = [
  "intake_checked", "plan_ready", "build_done", "checks_done", "review_done", "fix_done", "merged",
  "guard_tripped", "escalate", "resume", "abandon", "pause", "unpause",
];
const RESOLUTION_REASON = /^(?:label factory:resume-(?:building|checks|fixing)|closed as not planned) on issue #[0-9]{1,9}$/;

/** Project a work item to what may be kept on a public issue. */
export function toPublicState(item: WorkItem): PublicState {
  const opt = <K extends string, V>(k: K, v: V | undefined): Partial<Record<K, V>> =>
    (v === undefined ? {} : { [k]: v }) as Partial<Record<K, V>>;
  return {
    v: 1,
    id: item.id,
    state: item.state,
    ...opt("risk_tier", item.risk_tier),
    fix_rounds: item.fix_rounds,
    seen_fingerprints: [...item.seen_fingerprints],
    ...opt("rereview_files", item.rereview_files && [...item.rereview_files]),
    ...opt("revision", item.revision),
    ...opt(
      "open_findings",
      item.open_findings?.map((f) => ({
        id: f.id,
        severity: f.severity,
        category: f.category,
        file: f.file,
        ...opt("line", f.line),
        ...opt("end_line", f.end_line),
        fingerprint: fingerprintKey(f),
        date: f.fingerprint_candidate.date,
      })),
    ),
    ...opt("fixed_findings", item.fixed_findings && [...item.fixed_findings]),
    ...opt(
      "blocked",
      item.blocked && {
        reason: item.blocked.reason,
        from: item.blocked.from,
        notify: item.blocked.notify,
        ...(item.blocked.security ? { security: true as const } : {}),
      },
    ),
    ...opt(
      "resolutions",
      item.resolutions?.map((r) => ({
        action: r.action,
        at: r.at,
        by: r.by,
        via: r.via,
        reason: RESOLUTION_REASON.test(r.reason) ? r.reason : WITHHELD,
        blocked_reason: r.blocked_reason,
        to: r.to,
        ...opt("fix_rounds", r.fix_rounds),
      })),
    ),
    ...opt("paused", item.paused && { ...item.paused }),
    ...opt("pauses", item.pauses?.map((p) => ({ ...p }))),
    history: item.history.map((h) => ({ at: h.at, event: h.event, from: h.from, to: h.to })),
  };
}

/** Rebuild a work item from public state. Free text it never kept reads as WITHHELD. */
export function fromPublicState(p: PublicState): WorkItem {
  const item: WorkItem = {
    id: p.id,
    state: p.state,
    fix_rounds: p.fix_rounds,
    seen_fingerprints: [...p.seen_fingerprints],
    history: p.history.map((h) => ({ ...h, event: h.event as WorkItem["history"][number]["event"] })),
  };
  if (p.risk_tier) item.risk_tier = p.risk_tier;
  if (p.rereview_files) item.rereview_files = [...p.rereview_files];
  if (p.revision) item.revision = p.revision;
  if (p.open_findings) {
    item.open_findings = p.open_findings.map((f): Finding => {
      const [, area = "", ...rest] = f.fingerprint.split("|");
      return {
        id: f.id,
        severity: f.severity,
        file: f.file,
        ...(f.line !== undefined ? { line: f.line } : {}),
        ...(f.end_line !== undefined ? { end_line: f.end_line } : {}),
        category: f.category,
        message: WITHHELD,
        fingerprint_candidate: { category: f.category, area, detail: rest.join("|"), paths: [f.file], source: "review", date: f.date },
      };
    });
  }
  if (p.fixed_findings) item.fixed_findings = [...p.fixed_findings];
  if (p.blocked) item.blocked = { ...p.blocked, detail: WITHHELD };
  if (p.resolutions) item.resolutions = p.resolutions.map((r) => ({ ...r }));
  if (p.paused) item.paused = { ...p.paused };
  if (p.pauses) item.pauses = p.pauses.map((r) => ({ ...r }));
  return item;
}

// ---- allow-list ----

type Check = (v: unknown, path: string, errs: string[]) => void;

const str = (re: RegExp, what: string): Check => (v, path, errs) => {
  if (typeof v !== "string" || !re.test(v)) errs.push(`${path}: not ${what}`);
};
const oneOf = (values: readonly unknown[]): Check => (v, path, errs) => {
  if (!values.includes(v)) errs.push(`${path}: not one of the allowed values`);
};
const count: Check = (v, path, errs) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1_000_000) errs.push(`${path}: not a count`);
};
const bool: Check = (v, path, errs) => {
  if (typeof v !== "boolean") errs.push(`${path}: not a boolean`);
};
const list = (item: Check, max: number): Check => (v, path, errs) => {
  if (!Array.isArray(v)) return void errs.push(`${path}: not a list`);
  if (v.length > max) errs.push(`${path}: more than ${max} entries`);
  v.forEach((x, i) => item(x, `${path}[${i}]`, errs));
};
const obj = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => (v, path, errs) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return void errs.push(`${path}: not an object`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(k in required) && !(k in optional)) errs.push(`${path}.${k}: field not allowed in public state`);
  }
  for (const [k, c] of Object.entries(required)) {
    if (!(k in o)) errs.push(`${path}.${k}: missing`);
    else c(o[k], `${path}.${k}`, errs);
  }
  for (const [k, c] of Object.entries(optional)) if (k in o && o[k] !== undefined) c(o[k], `${path}.${k}`, errs);
};

const WORK_ITEM = str(/^#[0-9]{1,9}$/, "a work-item id");
const FINDING_ID = str(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a finding id");
const LOGIN = str(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/, "a login");
const TIME = str(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/, "an ISO time");
const DAY = str(/^\d{4}-\d{2}-\d{2}$/, "a date");
const REVISION = str(/^[0-9a-f]{7,64}$/, "a commit SHA");
/** A repo path: no spaces or other prose characters. */
const PATH = str(/^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_@+.-][A-Za-z0-9_@+./-]{0,299}$/, "a repo path");
const REASON: Check = (v, path, errs) => {
  if (v !== WITHHELD) str(RESOLUTION_REASON, "an orchestrator-written reason")(v, path, errs);
};
/** `category|area|detail` (fingerprintKey). One line; the category must be a known one. */
const FINGERPRINT: Check = (v, path, errs) => {
  if (typeof v !== "string" || v.length > 400 || /[\u0000-\u001f\u007f]/.test(v)) return void errs.push(`${path}: not a fingerprint key`);
  const [category, area, ...detail] = v.split("|");
  if (!(CATEGORIES as readonly string[]).includes(category ?? "") || !area || !detail.join("|")) {
    errs.push(`${path}: not a fingerprint key`);
  }
};
const STATE = oneOf(STATES);

const CAUSE = oneOf(PAUSE_CAUSES);
/** A GitHub run or PR number. */
const GITHUB_ID: Check = (v, path, errs) => {
  if (!Number.isSafeInteger(v) || (v as number) <= 0) errs.push(`${path}: not an id`);
};

const PUBLIC_STATE = obj(
  {
    v: oneOf([1]),
    id: WORK_ITEM,
    state: STATE,
    fix_rounds: count,
    seen_fingerprints: list(FINGERPRINT, 500),
    history: list(obj({ at: TIME, event: oneOf(EVENTS), from: STATE, to: STATE }), 2000),
  },
  {
    risk_tier: oneOf(["low", "medium", "high"]),
    rereview_files: list(PATH, 2000),
    revision: REVISION,
    open_findings: list(
      obj(
        {
          id: FINDING_ID,
          severity: oneOf(["blocking", "major", "minor", "info"]),
          category: oneOf(CATEGORIES),
          file: PATH,
          fingerprint: FINGERPRINT,
          date: DAY,
        },
        { line: count, end_line: count },
      ),
      500,
    ),
    fixed_findings: list(FINDING_ID, 500),
    blocked: obj({ reason: oneOf(BLOCK_REASONS), from: STATE, notify: bool }, { security: oneOf([true]) }),
    resolutions: list(
      obj(
        {
          action: oneOf(["resume", "abandon"]),
          at: TIME,
          by: LOGIN,
          via: oneOf(["label", "issue-close"]),
          reason: REASON,
          blocked_reason: oneOf(BLOCK_REASONS),
          to: oneOf([...RESUME_TARGETS, "abandoned"]),
        },
        { fix_rounds: oneOf(["reset", "keep"]) },
      ),
      200,
    ),
    paused: obj({ cause: CAUSE, from: STATE, at: TIME }, { resume_at: TIME, estimated: oneOf([true]), run: GITHUB_ID, pr: GITHUB_ID }),
    pauses: list(
      obj(
        { cause: CAUSE, from: STATE, paused_at: TIME, ended_at: TIME, ended_by: LOGIN, via: oneOf(["schedule", "label", "blocked"]) },
        { run: GITHUB_ID, pr: GITHUB_ID },
      ),
      1000,
    ),
  },
);

/** Every way `v` breaks the public-state allow-list. Empty means it may be kept on a public issue. */
export function publicStateErrors(v: unknown): string[] {
  const errs: string[] = [];
  PUBLIC_STATE(v, "state", errs);
  return errs;
}

export function isPublicState(v: unknown): v is PublicState {
  return publicStateErrors(v).length === 0;
}

// ---- the comment ----

/** JSON safe to put inside a Markdown code fence: no `<`, `>`, `&` or backticks survive unescaped. */
export function fencedJson(v: unknown): string {
  return JSON.stringify(v, null, 2).replace(/[<>&`]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function renderStateComment(p: PublicState): string {
  const errs = publicStateErrors(p);
  if (errs.length) throw new Error(`refusing to write state outside the public allow-list: ${errs.slice(0, 5).join("; ")}`);
  return [
    STATE_COMMENT_MARKER,
    `**Factory work-item state** for ${p.id}. Written by the factory; edits by anyone else are ignored.`,
    "",
    "```json",
    fencedJson(p),
    "```",
    END_MARKER,
    "",
  ].join("\n");
}

export function isStateComment(body: string | null | undefined): boolean {
  return typeof body === "string" && body.trimStart().startsWith(STATE_COMMENT_MARKER);
}

/** Read the public state from a comment body. Throws if it isn't a well-formed, allowed state. */
export function parseStateComment(body: string): PublicState {
  if (!isStateComment(body)) throw new Error("not a factory state comment");
  const m = /```json\n([\s\S]*?)\n```\n<!-- \/factory-state -->/.exec(body);
  if (!m) throw new Error("state comment has no state block");
  let data: unknown;
  try {
    data = JSON.parse(m[1]!);
  } catch {
    throw new Error("state comment JSON does not parse");
  }
  const errs = publicStateErrors(data);
  if (errs.length) throw new Error(`state comment is not valid public state: ${errs.slice(0, 5).join("; ")}`);
  return data as PublicState;
}

// ---- the store ----

export interface IssueComment {
  id: number;
  body?: string | null;
  user?: { login?: string; type?: string } | null;
}

/** The three GitHub calls the store needs. */
export interface IssueCommentApi {
  list(issue: number): Promise<IssueComment[]>;
  create(issue: number, body: string): Promise<IssueComment>;
  update(commentId: number, body: string): Promise<IssueComment>;
}

export interface IssueStateStoreOptions {
  api: IssueCommentApi;
  /** Accounts the factory writes as. Only their state comments are read. */
  trustedAuthors?: readonly string[];
}

function sameEntries(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));
}

/** Whether a comment was written by one of the factory's own accounts. Throws if there are none to trust. */
export function trustedCommentFilter(authors: readonly string[] = DEFAULT_TRUSTED_AUTHORS): (c: IssueComment) => boolean {
  const trusted = authors.map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!trusted.length) throw new Error("issue-comment store needs at least one trusted author");
  return (c) => trusted.includes((c.user?.login ?? "").toLowerCase());
}

/** `StateStore` on the work item's own issue: issue number = work-item id. */
export function issueCommentStateStore(o: IssueStateStoreOptions): StateStore {
  const isTrusted = trustedCommentFilter(o.trustedAuthors);

  async function find(id: WorkItemId): Promise<{ comment: IssueComment; state: PublicState } | undefined> {
    const ours = (await o.api.list(Number(id.slice(1)))).filter((c) => isStateComment(c.body) && isTrusted(c));
    if (ours.length > 1) throw new Error(`more than one factory state comment on issue ${id}; a person must remove the extra one`);
    const comment = ours[0];
    if (!comment) return undefined;
    const state = parseStateComment(comment.body ?? "");
    if (state.id !== id) throw new Error(`state comment on issue ${id} is for ${state.id}`);
    return { comment, state };
  }

  return {
    kind: "issue-comment",
    async load(id) {
      const found = await find(id);
      return found && fromPublicState(found.state);
    },
    async save(item) {
      const next = toPublicState(item);
      const body = renderStateComment(next);
      const found = await find(item.id);
      if (!found) {
        await o.api.create(Number(item.id.slice(1)), body);
        return;
      }
      const prev = found.state;
      if (prev.history.length > next.history.length || !sameEntries(prev.history, next.history)) {
        throw new Error(`refusing to save ${item.id}: history is append-only and this save would rewrite it`);
      }
      const prevRes = prev.resolutions ?? [];
      const nextRes = next.resolutions ?? [];
      if (prevRes.length > nextRes.length || !sameEntries(prevRes, nextRes)) {
        throw new Error(`refusing to save ${item.id}: resolutions are append-only and this save would rewrite them`);
      }
      const prevPauses = prev.pauses ?? [];
      const nextPauses = next.pauses ?? [];
      if (prevPauses.length > nextPauses.length || !sameEntries(prevPauses, nextPauses)) {
        throw new Error(`refusing to save ${item.id}: pauses are append-only and this save would rewrite them`);
      }
      await o.api.update(found.comment.id, body);
    },
  };
}

export interface GitHubCommentApiOptions {
  owner: string;
  repo: string;
  /** Supplied at runtime (the Actions token). Never stored or logged. */
  token: string;
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
}

/** `IssueCommentApi` on the GitHub REST API. Needs `issues: write` only. */
export function githubIssueCommentApi(o: GitHubCommentApiOptions): IssueCommentApi {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = `${(o.apiUrl ?? "https://api.github.com").replace(/\/$/, "")}/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.repo)}`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${o.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await doFetch(url, { ...init, headers });
    if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} comments failed: HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  return {
    async list(issue) {
      const all: IssueComment[] = [];
      for (let page = 1; page <= 50; page++) {
        const batch = await call<IssueComment[]>(`${base}/issues/${issue}/comments?per_page=100&page=${page}`);
        if (!Array.isArray(batch)) throw new Error("GitHub comments: unexpected response");
        all.push(...batch);
        if (batch.length < 100) return all;
      }
      throw new Error(`issue #${issue} has too many comments to search for state`);
    },
    create: (issue, body) => call(`${base}/issues/${issue}/comments`, { method: "POST", body: JSON.stringify({ body }) }),
    update: (id, body) => call(`${base}/issues/comments/${id}`, { method: "PATCH", body: JSON.stringify({ body }) }),
  };
}

// ---- choosing a store (bins) ----

export const STORE_KINDS = ["file", "issue"] as const;
export type StoreKind = (typeof STORE_KINDS)[number];

export interface SelectStoreOptions {
  /** `file` (default): `stateDir`. `issue`: the work item's issue in `repo`, through `token`. */
  kind?: string;
  stateDir: string;
  repo?: string;
  token?: string;
  apiUrl?: string;
  /** The factory's own accounts, trusted as state authors alongside `github-actions[bot]`. */
  factoryLogins?: readonly string[];
  fetch?: typeof globalThis.fetch;
}

/**
 * In GitHub Actions the files next to the gate are the PR under test, so what the gate reads from them is
 * the PR's word (#132, #133, ADR 0015). Throws there unless the issue store was asked for by name.
 */
export function refuseFileStoreInCi(kind: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (env.GITHUB_ACTIONS && kind !== "issue") {
    throw new Error("in GitHub Actions the file store would read the PR under test (ADR 0015); use --store issue");
  }
}

/** Connection and trusted authors for a store on the work item's issue. Throws (a usage error) without repo or token. */
export function issueStoreOptions(o: Omit<SelectStoreOptions, "kind" | "stateDir">): IssueStateStoreOptions {
  const [owner, repo, extra] = (o.repo ?? "").split("/");
  if (!owner || !repo || extra !== undefined) throw new Error("--store issue needs --repo owner/name");
  if (!o.token) throw new Error("--store issue needs GITHUB_TOKEN");
  return {
    api: githubIssueCommentApi({ owner, repo, token: o.token, ...(o.apiUrl ? { apiUrl: o.apiUrl } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) }),
    trustedAuthors: [...DEFAULT_TRUSTED_AUTHORS, ...(o.factoryLogins ?? [])],
  };
}

/** Build the store a bin was asked for. Throws (a usage error) if the issue store lacks repo or token. */
export function selectStateStore(o: SelectStoreOptions): StateStore {
  const kind = o.kind ?? "file";
  if (kind === "file") return fileStateStore(o.stateDir);
  if (kind !== "issue") throw new Error(`--store must be one of ${STORE_KINDS.join(", ")}`);
  return issueCommentStateStore(issueStoreOptions(o));
}
