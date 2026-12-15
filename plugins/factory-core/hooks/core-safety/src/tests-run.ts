// "Tests must have run": track edits and passing test runs per session; block Stop if code changed since the last pass.
// Session state lives in the OS temp dir (not the repo): it is hook bookkeeping, not work-item state.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolsOfKind } from "./tools.js";
import { allow, block, str, type HookInput, type HookResult } from "./types.js";

export interface SessionState {
  /** Monotonic counter, so ordering never depends on clock resolution. */
  seq: number;
  lastEdit?: number;
  lastTestPass?: number;
  stopBlocks: number;
}

export const MAX_STOP_BLOCKS = 3;

/** Commands that count as running the test suite. */
export const TEST_COMMAND = /(^|[\s;&|(])(npm\s+(run\s+)?(test|check)\b|npm\s+t\b|npx\s+vitest\b|vitest(\s+run)?\b|pnpm\s+(run\s+)?test\b|yarn\s+(run\s+)?test\b|node\s+--test\b)/;

/** Bash results are treated as passed unless the response says otherwise. */
export function bashSucceeded(response: unknown): boolean {
  if (!response || typeof response !== "object") return true;
  const r = response as Record<string, unknown>;
  if (r.interrupted === true || r.is_error === true || r.isError === true) return false;
  for (const key of ["exit_code", "exitCode", "returncode"]) {
    if (typeof r[key] === "number" && r[key] !== 0) return false;
  }
  return true;
}

export interface StateStore {
  load: (sessionId: string) => SessionState;
  save: (sessionId: string, state: SessionState) => void;
}

const fresh = (): SessionState => ({ seq: 0, stopBlocks: 0 });

export function fileStore(dir = join(tmpdir(), "software-factory-hooks")): StateStore {
  const file = (id: string) => join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  return {
    load: (id) => {
      try {
        return { ...fresh(), ...(JSON.parse(readFileSync(file(id), "utf8")) as Partial<SessionState>) };
      } catch {
        return fresh();
      }
    },
    save: (id, state) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file(id), JSON.stringify(state));
    },
  };
}

const WRITE_TOOLS = toolsOfKind("write");

/** PostToolUse: record edits and passing test runs. Never blocks. */
export function recordActivity(input: HookInput, store: StateStore = fileStore()): HookResult {
  const id = input.session_id ?? "unknown";
  const tool = input.tool_name ?? "";
  const state = store.load(id);
  if (WRITE_TOOLS.includes(tool)) {
    state.lastEdit = ++state.seq;
  } else if (tool === "Bash" && TEST_COMMAND.test(str(input.tool_input?.command) ?? "") && bashSucceeded(input.tool_response)) {
    state.lastTestPass = ++state.seq;
    state.stopBlocks = 0;
  } else {
    return allow;
  }
  store.save(id, state);
  return allow;
}

/** Stop / SubagentStop: refuse to finish if files changed after the last passing test run. */
export function requireTests(input: HookInput, store: StateStore = fileStore()): HookResult {
  const id = input.session_id ?? "unknown";
  const state = store.load(id);
  const untested = state.lastEdit !== undefined && (state.lastTestPass === undefined || state.lastTestPass < state.lastEdit);
  if (!untested) return allow;

  if (state.stopBlocks >= MAX_STOP_BLOCKS) {
    // Avoid an endless loop; finishing is allowed but loudly flagged so a human sees it.
    return {
      decision: "allow",
      systemMessage: `[factory:tests-run] WARNING: finished after ${MAX_STOP_BLOCKS} reminders without a passing test run since the last edit. Treat this work as NOT done and escalate.`,
    };
  }
  state.stopBlocks += 1;
  store.save(id, state);
  return block(
    "tests-run",
    "Files changed since the last passing test run. Run the tests (e.g. `npm test` or `npm run check`) " +
      "and make them pass before reporting done. If they cannot pass, say so and escalate instead of claiming completion.",
  );
}
