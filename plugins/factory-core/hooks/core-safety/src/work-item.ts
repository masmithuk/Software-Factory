// Which work item a session belongs to: `id` in .factory/state/work-item.json. Only the orchestrator,
// or a person with `work-item set`, writes it; agents can't (ADR 0011, 0014). The branch name is never
// used: agents choose it (#160, ADR 0018). With no id, work counts towards one shared total, NO_TICKET,
// so having no ticket is not a way round the cap.
// The usage recorder resolves the item the same way; a test guards against drift. Where the recorder
// can't read the file it counts the run as NO_TICKET (it fails open); this throws, so the hook blocks (#143).
import { join } from "node:path";
import { readIfExists } from "./read-file.js";

export const WORK_ITEM_FILE = ".factory/state/work-item.json";

export type WorkItemId = `#${number}`;

/** Work with no ticket. GitHub never uses issue number 0. */
export const NO_TICKET: WorkItemId = "#0";

/** GitHub-style issue number. Not #0, and no leading zeros, so one ticket has one spelling. */
const WORK_ITEM_ID = /^#[1-9][0-9]*$/;

export interface WorkItemFs {
  readFile: (path: string) => string | undefined;
}

export const realFs: WorkItemFs = { readFile: readIfExists };

/** NO_TICKET when the file is absent or has no `id`. Throws when it is there but can't be understood (#143). */
export function activeWorkItem(root: string, fs: WorkItemFs = realFs): WorkItemId {
  const raw = fs.readFile(join(root, WORK_ITEM_FILE));
  if (raw === undefined) return NO_TICKET;
  let item: unknown;
  try {
    item = JSON.parse(raw);
  } catch {
    throw new Error(`${WORK_ITEM_FILE} is not JSON`);
  }
  if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`${WORK_ITEM_FILE} is not a work item`);
  const { id } = item as { id?: unknown };
  if (id === undefined) return NO_TICKET; // the tier alone is valid (ADR 0011)
  if (typeof id !== "string" || !WORK_ITEM_ID.test(id)) throw new Error(`${WORK_ITEM_FILE} has an id that is not "#<number>"`);
  return id as WorkItemId;
}
