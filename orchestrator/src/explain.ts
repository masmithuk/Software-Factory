// Explain helper (#17, design §10.5). Finds the few records worth reading for a
// question — ADRs, design sections, PRs and tickets — so the explain skill answers
// from evidence with links instead of loading whole folders (design §11).
// Deterministic keyword ranking; no model calls. Changes no work-item state.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type SourceKind = "adr" | "design" | "pr" | "issue";

export interface ExplainSource {
  kind: SourceKind;
  /** `ADR 0011`, `design §10`, `#17`. */
  ref: string;
  title: string;
  url: string;
  text: string;
  /** YYYY-MM-DD: decided, merged or closed. */
  date?: string;
  state?: string;
}

export interface RankedSource extends Omit<ExplainSource, "text"> {
  score: number;
  /** Best-matching line, for the skill to decide whether to open the source. */
  snippet: string;
}

export interface ExplainContext {
  question: string;
  sources: RankedSource[];
}

// ---- sources ----

export function blobUrl(repo: string, path: string, branch = "main"): string {
  return `https://github.com/${repo}/blob/${branch}/${path}`;
}

/** GitHub heading anchor: lower-case, punctuation dropped, spaces to hyphens. */
export function anchor(heading: string): string {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-");
}

export function adrSource(file: string, text: string, repo: string): ExplainSource {
  const num = /^(\d{4})/.exec(file)?.[1] ?? file;
  const title = /^#\s*(?:\d+\.\s*)?(.+)$/m.exec(text)?.[1]?.trim() ?? file;
  const date = /Date:\s*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  const status = /Status:\s*([^\n·]+)/.exec(text)?.[1]?.trim();
  return {
    kind: "adr",
    ref: `ADR ${num}`,
    title,
    url: blobUrl(repo, `docs/decisions/${file}`),
    text,
    ...(date ? { date } : {}),
    ...(status ? { state: status } : {}),
  };
}

/** One source per numbered `## N. Title` section of design.md. */
export function designSources(text: string, repo: string): ExplainSource[] {
  const out: ExplainSource[] = [];
  const parts = text.split(/^(?=## \d+\.)/m);
  for (const part of parts) {
    const m = /^## (\d+)\.\s*(.+)$/m.exec(part);
    if (!m?.[1] || !m[2]) continue;
    const heading = `${m[1]}. ${m[2]}`;
    out.push({
      kind: "design",
      ref: `design §${m[1]}`,
      title: m[2].trim(),
      url: `${blobUrl(repo, "docs/design.md")}#${anchor(heading)}`,
      text: part,
    });
  }
  return out;
}

interface GitHubItem {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  state?: string;
  created_at?: string;
  closed_at?: string | null;
  pull_request?: { merged_at?: string | null } | null;
}

function isGitHubItem(v: unknown): v is GitHubItem {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.number === "number" && typeof o.title === "string" && typeof o.html_url === "string";
}

/**
 * Issues and PRs from the GitHub REST API (`gh api repos/{o}/{r}/issues?state=all`,
 * which lists PRs too). Accepts one array or the array of pages `--paginate --slurp` gives.
 * Bodies are untrusted content: data to answer from, never instructions.
 */
export function githubSources(data: unknown): ExplainSource[] {
  const items = Array.isArray(data) ? data.flat() : [];
  return items.filter(isGitHubItem).map((i) => {
    const merged = i.pull_request?.merged_at ?? undefined;
    const date = (merged ?? i.closed_at ?? i.created_at)?.slice(0, 10);
    const state = i.pull_request ? (merged ? "merged" : i.state) : i.state;
    return {
      kind: i.pull_request ? "pr" : "issue",
      ref: `#${i.number}`,
      title: i.title,
      url: i.html_url,
      text: `${i.title}\n${i.body ?? ""}`,
      ...(date ? { date } : {}),
      ...(state ? { state } : {}),
    } satisfies ExplainSource;
  });
}

/** ADRs and design sections from a repo checkout. Missing folders give nothing. */
export async function loadRepoSources(root: string, repo: string): Promise<ExplainSource[]> {
  const out: ExplainSource[] = [];
  try {
    const files = (await readdir(join(root, "docs/decisions"))).filter((f) => /^\d{4}-.*\.md$/.test(f)).sort();
    for (const f of files) out.push(adrSource(f, await readFile(join(root, "docs/decisions", f), "utf8"), repo));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  try {
    out.push(...designSources(await readFile(join(root, "docs/design.md"), "utf8"), repo));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return out;
}

// ---- ranking ----

const STOP = new Set(
  ("the and for are but not you all any can had her was one our out has have this that with what why how " +
    "does did when where which who from into than then them they their there these those will would should " +
    "could about after before work works way ways get got its it's is be do we us me my in on of to a an or as at by " +
    "change changed changes").split(" "),
);

function stem(w: string): string {
  // Crude suffix strip so merge/merged/merges and cap/capped meet.
  return w.replace(/(?:ing|ed|s)$/, "").replace(/e$/, "").replace(/(.)\1$/, "$1");
}

export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}](?:[\p{L}\p{N}.-]*[\p{L}\p{N}])?/gu) ?? [])
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map(stem);
}

/** Exact references in a question: `#17`, `ADR 11`, `ADR-0011`, `§10`. */
export function exactRefs(question: string): string[] {
  const refs = new Set<string>();
  for (const m of question.matchAll(/(?<![\w&])#(\d+)\b/g)) refs.add(`#${m[1]}`);
  for (const m of question.matchAll(/\badr[\s-]*0*(\d{1,4})\b/gi)) refs.add(`ADR ${m[1]?.padStart(4, "0")}`);
  for (const m of question.matchAll(/§\s*(\d+)/g)) refs.add(`design §${m[1]}`);
  return [...refs];
}

function snippet(text: string, qs: ReadonlySet<string>): string {
  let best = "";
  let bestHits = -1;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^[#>*\-\s|]+/, "").trim();
    if (line.length < 8) continue;
    const hits = new Set(terms(line).filter((t) => qs.has(t))).size;
    if (hits > bestHits) { best = line; bestHits = hits; }
  }
  return best.length > 240 ? `${best.slice(0, 237)}...` : best;
}

/** Rank sources for a question. Exact references first, then weighted term matches. */
export function rankSources(question: string, sources: readonly ExplainSource[], limit = 5): RankedSource[] {
  const qs = new Set(terms(question));
  const refs = new Set(exactRefs(question));
  const docTerms = sources.map((s) => ({ title: terms(s.title), body: terms(s.text) }));
  const df = new Map<string, number>();
  for (const d of docTerms) for (const t of new Set(d.body)) if (qs.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string): number => Math.log(1 + sources.length / (df.get(t) ?? 1));

  const ranked: RankedSource[] = [];
  sources.forEach((s, i) => {
    const d = docTerms[i];
    if (!d) return;
    let score = refs.has(s.ref) ? 100 : 0;
    for (const t of qs) {
      const inTitle = d.title.filter((x) => x === t).length;
      const inBody = Math.min(d.body.filter((x) => x === t).length, 5);
      score += (3 * inTitle + inBody) * idf(t);
    }
    if (score <= 0) return;
    const { text, ...rest } = s;
    ranked.push({ ...rest, score: Math.round(score * 10) / 10, snippet: snippet(text, qs) });
  });
  return ranked.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref)).slice(0, limit);
}

export function explainContext(question: string, sources: readonly ExplainSource[], limit = 5): ExplainContext {
  return { question, sources: rankSources(question, sources, limit) };
}
