// Forced failures (#29): copy the committed dist/, break it, and run each hook as Claude Code
// would. Every unexpected outcome must block with exit 2 (ADR 0012: safety hooks fail closed).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const hooksDir = join(pkg, "..");
const BINS = ["cost-cap", "git-safety", "protected-paths", "record-activity", "require-tests", "sandbox-preflight", "secret-guard"];
const INPUT = JSON.stringify({ cwd: tmpdir(), tool_name: "Bash", tool_input: { command: "git status" } });

// Replacement bodies for dist/run.js (the module every bin loads lazily).
const FAULTS: Record<string, string | null> = {
  "module missing": null,
  "syntax the runtime can't parse (e.g. Node too old)": "export const = ;\n",
  "throws while loading": 'throw new Error("boom on load");\n',
  "throws while running": 'export async function runHook() { throw new Error("boom at runtime"); }\n',
  "async crash": 'export async function runHook() { setTimeout(() => { throw new Error("late boom"); }, 10); await new Promise(() => {}); }\n',
  "unhandled rejection": 'export async function runHook() { void Promise.reject(new Error("rejected")); await new Promise(() => {}); }\n',
  "exits with a non-decision code": "export async function runHook() { process.exit(1); }\n",
  "ends without a decision": "export async function runHook() {}\n",
  "hangs past the watchdog": "export async function runHook() { setInterval(() => {}, 1000); await new Promise(() => {}); }\n",
};

function brokenDist(body: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "fail-closed-"));
  cpSync(join(pkg, "dist"), dir, { recursive: true });
  const target = join(dir, "run.js");
  if (body === null) rmSync(target);
  else writeFileSync(target, body);
  return dir;
}

function run(dist: string, bin: string) {
  const r = spawnSync("node", [join(dist, "bin", `${bin}.js`)], {
    input: INPUT,
    encoding: "utf8",
    env: { ...process.env, FACTORY_HOOK_WATCHDOG_MS: "500" },
    timeout: 10_000,
  });
  return { code: r.status, stderr: r.stderr };
}

describe("core-safety hooks fail closed", () => {
  for (const [fault, body] of Object.entries(FAULTS)) {
    it(`blocks every hook when the hook ${fault}`, () => {
      const dist = brokenDist(body);
      try {
        for (const bin of BINS) {
          const r = run(dist, bin);
          expect(r.code, `${bin}: ${r.stderr}`).toBe(2);
          expect(r.stderr).toContain(`[factory:${bin}]`);
        }
      } finally {
        rmSync(dist, { recursive: true, force: true });
      }
    });
  }

  it("allows normally when nothing is broken", () => {
    expect(run(join(pkg, "dist"), "git-safety").code).toBe(0);
  });

  it("environment cannot lengthen the watchdog", () => {
    const dist = brokenDist(FAULTS["hangs past the watchdog"]!);
    try {
      const r = spawnSync("node", [join(dist, "bin", "git-safety.js")], {
        input: INPUT, encoding: "utf8", env: { ...process.env, FACTORY_HOOK_WATCHDOG_MS: "999999" }, timeout: 40_000,
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("within 25000ms");
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  }, 45_000);
});

describe("fail-closed launcher", () => {
  it("is identical in every hook package", () => {
    const here = readFileSync(join(pkg, "src/fail-closed.ts"), "utf8");
    expect(readFileSync(join(hooksDir, "data-guard/src/fail-closed.ts"), "utf8")).toBe(here);
  });
});

describe("hooks.json", () => {
  const config = JSON.parse(readFileSync(join(hooksDir, "hooks.json"), "utf8")) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  const commands = Object.values(config.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));

  it("runs only compiled JS and blocks if node itself fails", () => {
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) {
      const pkgName = /\/hooks\/([^/"]+)\/dist\//.exec(c)?.[1] ?? "";
      // Only packages built on the fail-open launcher (non-safety hooks, ADR 0012 #52) may let a node failure through.
      const failsOpen = existsSync(join(hooksDir, pkgName, "src/fail-open.ts")) && !existsSync(join(hooksDir, pkgName, "src/fail-closed.ts"));
      const tail = failsOpen ? "exit 0" : "exit 2";
      expect(c, c).toMatch(new RegExp(`^node "\\$\\{CLAUDE_PLUGIN_ROOT\\}/hooks/[^"]+/dist/bin/[^"]+\\.js" \\|\\| ${tail}$`));
    }
  });

  it("turns a missing node binary into a block", () => {
    const r = spawnSync("sh", ["-c", 'node-does-not-exist "x.js" || exit 2'], { encoding: "utf8" });
    expect(r.status).toBe(2);
  });
});
