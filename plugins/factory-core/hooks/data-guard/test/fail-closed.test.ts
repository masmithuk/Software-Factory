// Forced failures (#29): copy the committed dist/, break it, and run the guard as Claude Code
// would. Every unexpected outcome must block with exit 2 (ADR 0012: safety hooks fail closed).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const INPUT = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });

// Replacement bodies for dist/cli.js (the module the bin loads lazily).
const FAULTS: Record<string, string | null> = {
  "module missing": null,
  "syntax the runtime can't parse (e.g. Node too old)": "export const = ;\n",
  "throws while loading": 'throw new Error("boom on load");\n',
  "throws while running": 'export function main() { throw new Error("boom at runtime"); }\n',
  "async crash": 'export function main() { setTimeout(() => { throw new Error("late boom"); }, 10); setInterval(() => {}, 1000); }\n',
  "unhandled rejection": 'export function main() { void Promise.reject(new Error("rejected")); setInterval(() => {}, 1000); }\n',
  "exits with a non-decision code": "export function main() { process.exit(1); }\n",
  "ends without a decision": "export function main() {}\n",
  "hangs past the watchdog": "export function main() { setInterval(() => {}, 1000); }\n",
};

function run(dist: string) {
  const r = spawnSync("node", [join(dist, "bin", "data-guard.js")], {
    input: INPUT,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: mkdtempSync(join(tmpdir(), "dg-root-")), FACTORY_HOOK_WATCHDOG_MS: "500" },
    timeout: 10_000,
  });
  return { code: r.status, stderr: r.stderr };
}

describe("data-guard fails closed", () => {
  for (const [fault, body] of Object.entries(FAULTS)) {
    it(`blocks when the guard ${fault}`, () => {
      const dist = mkdtempSync(join(tmpdir(), "fail-closed-"));
      try {
        cpSync(join(pkg, "dist"), dist, { recursive: true });
        if (body === null) rmSync(join(dist, "cli.js"));
        else writeFileSync(join(dist, "cli.js"), body);
        const r = run(dist);
        expect(r.code, r.stderr).toBe(2);
        expect(r.stderr).toContain("[factory:data-guard]");
      } finally {
        rmSync(dist, { recursive: true, force: true });
      }
    });
  }

  it("allows clean input when nothing is broken", () => {
    expect(run(join(pkg, "dist")).code).toBe(0);
  });
});
