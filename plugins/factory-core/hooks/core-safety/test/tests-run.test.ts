import { describe, expect, it } from "vitest";
import { MAX_STOP_BLOCKS, recordActivity, requireTests, type SessionState, type StateStore } from "../src/tests-run.js";
import type { HookInput } from "../src/types.js";

function memoryStore(): StateStore {
  const m = new Map<string, SessionState>();
  return {
    load: (id) => structuredClone(m.get(id) ?? { seq: 0, stopBlocks: 0 }),
    save: (id, s) => void m.set(id, structuredClone(s)),
  };
}

const S = "session-1";
const edit: HookInput = { session_id: S, tool_name: "Edit", tool_input: { file_path: "/repo/a.ts" } };
const bash = (command: string, tool_response: unknown = { stdout: "", stderr: "" }): HookInput => ({
  session_id: S,
  tool_name: "Bash",
  tool_input: { command },
  tool_response,
});
const stop: HookInput = { session_id: S, hook_event_name: "Stop" };

describe("tests must have run", () => {
  it("allows stopping when nothing was edited", () => {
    expect(requireTests(stop, memoryStore()).decision).toBe("allow");
  });

  it("blocks stopping after an edit with no test run", () => {
    const store = memoryStore();
    recordActivity(edit, store);
    expect(requireTests(stop, store).decision).toBe("block");
  });

  it("allows stopping after a passing test run following the edit", () => {
    const store = memoryStore();
    recordActivity(edit, store);
    recordActivity(bash("npm run check"), store);
    expect(requireTests(stop, store).decision).toBe("allow");
  });

  it("blocks again if files change after the tests passed", () => {
    const store = memoryStore();
    recordActivity(edit, store);
    recordActivity(bash("npx vitest run"), store);
    recordActivity(edit, store);
    expect(requireTests(stop, store).decision).toBe("block");
  });

  it("does not count failed or non-test commands", () => {
    const store = memoryStore();
    recordActivity(edit, store);
    recordActivity(bash("npm test", { exit_code: 1 }), store);
    recordActivity(bash("npm test", { interrupted: true }), store);
    recordActivity(bash("git status"), store);
    recordActivity(bash("echo npm-tested"), store);
    expect(requireTests(stop, store).decision).toBe("block");
  });

  it("recognises common test commands", () => {
    for (const cmd of ["npm test", "npm t", "npm run test -w orchestrator", "cd x && vitest run", "pnpm test", "yarn test"]) {
      const store = memoryStore();
      recordActivity(edit, store);
      recordActivity(bash(cmd), store);
      expect(requireTests(stop, store).decision, cmd).toBe("allow");
    }
  });

  it(`stops blocking after ${MAX_STOP_BLOCKS} reminders but warns loudly`, () => {
    const store = memoryStore();
    recordActivity(edit, store);
    for (let i = 0; i < MAX_STOP_BLOCKS; i++) expect(requireTests(stop, store).decision).toBe("block");
    const r = requireTests(stop, store);
    expect(r.decision).toBe("allow");
    if (r.decision === "allow") expect(r.systemMessage).toMatch(/NOT done/);
  });

  it("keeps sessions separate", () => {
    const store = memoryStore();
    recordActivity(edit, store);
    expect(requireTests({ ...stop, session_id: "other" }, store).decision).toBe("allow");
  });
});
