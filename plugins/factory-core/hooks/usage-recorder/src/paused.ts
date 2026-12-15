// SessionStart: which work items are paused, and why (#138). Information only: it changes nothing.
// Two places hold paused items: local state files, and (for CI) the factory's state comment on each item's issue,
// read through `gh` if it is there. Only known values and ids are shown, never text from an issue or comment,
// because what a hook prints at session start reaches the model.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Mirrors PAUSE_CAUSES in orchestrator/src/state.ts. */
const CAUSES: Readonly<Record<string, string>> = {
  "rate-limit": "the API was busy",
  "usage-limit": "the plan's usage limit was reached",
  budget: "the monthly token budget is spent",
  credit: "API credit or a spend limit ran out",
};
const STAGES = ["intake", "planned", "building", "checks", "review", "fixing", "ready"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export interface Paused {
  id: string;
  cause: string;
  from: string;
  resume_at?: string;
}

/** A paused item, if `state` is one and every value we'd show is one we know. */
function readPaused(state: unknown): Paused | undefined {
  const s = state as { id?: unknown; state?: unknown; paused?: { cause?: unknown; from?: unknown; resume_at?: unknown } } | null;
  const p = s?.paused;
  if (s?.state !== "paused" || !p || typeof s.id !== "string" || !/^#[0-9]{1,9}$/.test(s.id)) return undefined;
  if (typeof p.cause !== "string" || !Object.hasOwn(CAUSES, p.cause) || typeof p.from !== "string" || !STAGES.includes(p.from)) return undefined;
  const at = typeof p.resume_at === "string" && ISO.test(p.resume_at) ? p.resume_at : undefined;
  return { id: s.id, cause: p.cause, from: p.from, ...(at ? { resume_at: at } : {}) };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function localPaused(root: string): Paused[] {
  const dir = join(root, ".factory/state");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^[0-9]+\.json$/.test(f));
  } catch {
    return [];
  }
  return files.flatMap((f) => readPaused(parse(readFileSync(join(dir, f), "utf8"))) ?? []);
}

/** From `gh issue list --json number,comments`. Trusts only the workflow token's own state comment (ADR 0013). */
export function remotePaused(json: string): Paused[] {
  const issues = parse(json);
  if (!Array.isArray(issues)) return [];
  return (issues as { number?: unknown; comments?: { author?: { login?: unknown }; body?: unknown }[] }[]).flatMap((i) => {
    const ours = (i.comments ?? []).find(
      (c) => c.author?.login === "github-actions" && typeof c.body === "string" && c.body.startsWith("<!-- factory-state v1 -->"),
    );
    const block = /```json\n([\s\S]*?)\n```\n<!-- \/factory-state -->/.exec((ours?.body as string | undefined) ?? "")?.[1];
    const p = block === undefined ? undefined : readPaused(parse(block));
    return p && p.id === `#${String(i.number)}` ? [p] : [];
  });
}

export function describePaused(p: Paused): string {
  const when = p.resume_at ? `carries on after ${p.resume_at.slice(0, 16).replace("T", " ")} UTC` : "needs a person to resume it";
  return `${p.id} (at ${p.from}): ${CAUSES[p.cause]!}; ${when}`;
}

/** Every paused item we can see. No `gh`, no network or no sign-in just means local ones only. */
export function allPaused(root: string): Paused[] {
  let remote: Paused[] = [];
  try {
    remote = remotePaused(execFileSync("gh", ["issue", "list", "--label", "factory:paused", "--state", "open", "--limit", "20", "--json", "number,comments"], {
      cwd: root, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024,
    }));
  } catch {
    // Best effort.
  }
  const byId = new Map([...localPaused(root), ...remote].map((p) => [p.id, p]));
  return [...byId.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}
