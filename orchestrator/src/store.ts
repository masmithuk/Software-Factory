// Per-work-item state persistence (#3, #98, ADR 0013).
// `StateStore` is the one interface the orchestrator loads and saves work items through:
//   - file store: one JSON file per item, <dir>/<n>.json (gitignored; local Lite runs)
//   - issue-comment store: one factory-owned comment on the item's own issue (CI), in issue-state.ts
// Enterprise can add an external store behind the same interface.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkItemId } from "./contracts.js";
import { STATES, type WorkItem } from "./state.js";

export const STATE_DIR = ".factory/state";

export interface StateStore {
  readonly kind: "file" | "issue-comment" | (string & {});
  /** The stored item, or `undefined` if none. Throws if what is stored can't be trusted. */
  load(id: WorkItemId): Promise<WorkItem | undefined>;
  save(item: WorkItem): Promise<void>;
}

/** File store for local runs: `.factory/state/<n>.json`. */
export function fileStateStore(dir: string): StateStore {
  return { kind: "file", load: (id) => loadWorkItem(dir, id), save: (item) => saveWorkItem(dir, item) };
}

function fileFor(dir: string, id: WorkItemId): string {
  return join(dir, `${id.slice(1)}.json`);
}

/** Shape check shared by every store: the fields the state machine can't run without. */
export function isWorkItem(v: unknown): v is WorkItem {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" && /^#[0-9]+$/.test(o.id) &&
    typeof o.state === "string" && (STATES as readonly string[]).includes(o.state) &&
    typeof o.fix_rounds === "number" && Number.isInteger(o.fix_rounds) && o.fix_rounds >= 0 &&
    Array.isArray(o.seen_fingerprints) &&
    Array.isArray(o.history)
  );
}

/** Load a work item, or `undefined` if none is stored yet. Throws on a corrupt file. */
export async function loadWorkItem(dir: string, id: WorkItemId): Promise<WorkItem | undefined> {
  const file = fileFor(dir, id);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isWorkItem(parsed) || parsed.id !== id) {
    throw new Error(`${file}: not a valid work item for ${id}`);
  }
  return parsed;
}

/** Save a work item. Writes to a temp file then renames, so readers never see half a file. */
export async function saveWorkItem(dir: string, item: WorkItem): Promise<void> {
  await mkdir(dir, { recursive: true });
  const file = fileFor(dir, item.id);
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(item, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}
