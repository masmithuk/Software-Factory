// #115: the trust anchors the guard relies on (origin's refs, the clearance file, the guard log,
// the tier file) must be out of an agent's reach. Bash is confined by the OS sandbox (settings
// below); file tools run outside it, so protected-paths must judge where a path really leads.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROTECTED_PATHS, protectedPaths } from "../src/protected-paths.js";
import { NOT_SANDBOX_DENIED, SANDBOX_DENY_WRITE, SANDBOX_DENY_WRITE_HOME, sandboxPreflight } from "../src/sandbox.js";
import type { HookInput } from "../src/types.js";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(pkg, "../../../..");
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cs-anchor-")));
  spawnSync("git", ["init", "-q", "-b", "main", root], { env });
  mkdirSync(join(root, ".factory/state"), { recursive: true });
  writeFileSync(join(root, ".factory/state/work-item.json"), JSON.stringify({ tier: "high" }));
  return root;
}

const write = (root: string, file_path: string): HookInput => ({ cwd: root, tool_name: "Write", tool_input: { file_path, content: "x" } });
const decide = (root: string, input: HookInput) =>
  protectedPaths(input, {
    readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
    projectRoot: () => root,
  }).decision;

describe("protected-paths follows symlinks (#115)", () => {
  // Even at tier high: these are never-paths.
  it("blocks a Write through a linked folder into origin's refs", () => {
    const root = repo();
    mkdirSync(join(root, ".git/refs/remotes/origin"), { recursive: true });
    symlinkSync(join(root, ".git/refs/remotes/origin"), join(root, "refs-link"));
    expect(decide(root, write(root, join(root, "refs-link/main")))).toBe("block");
  });

  it("blocks a Write through a linked file to the tier file, the log or the clearance file", () => {
    const root = repo();
    for (const target of [".factory/state/work-item.json", ".factory/data-guard.log", ".factory/data-clearance.yml"]) {
      const link = join(root, `link-${target.replace(/\W/g, "_")}`);
      symlinkSync(join(root, target), link); // dangling links count too: Write creates the target
      expect(decide(root, write(root, link)), target).toBe("block");
    }
  });

  it("still allows an ordinary Write", () => {
    const root = repo();
    expect(decide(root, write(root, join(root, "src/a.ts")))).toBe("allow");
  });
});

interface Settings {
  sandbox?: {
    enabled?: boolean;
    failIfUnavailable?: boolean;
    allowUnsandboxedCommands?: boolean;
    filesystem?: { denyWrite?: string[] };
  };
}

describe("sandbox settings (#115, ADR 0014)", () => {
  for (const rel of [".claude/settings.json", "templates/.claude/settings.json"]) {
    it(`${rel} confines Bash to the sandbox and denies writes to every trust anchor`, () => {
      const s = (JSON.parse(readFileSync(join(repoRoot, rel), "utf8")) as Settings).sandbox;
      expect(s?.enabled).toBe(true);
      expect(s?.failIfUnavailable).toBe(true);
      expect(s?.allowUnsandboxedCommands).toBe(false);
      const deny = s?.filesystem?.denyWrite ?? [];
      for (const path of SANDBOX_DENY_WRITE) expect(deny, path).toContain(`./${path}`);
      for (const path of SANDBOX_DENY_WRITE_HOME) expect(deny, path).toContain(`~/${path}`);
    });
  }

  // Every never-path is either denied to the sandbox or has a written reason why it can't be.
  it("covers every never-path from protected-paths", () => {
    for (const { glob, minTier } of DEFAULT_PROTECTED_PATHS) {
      if (minTier !== "never") continue;
      const path = glob.replace(/\/\*\*$/, "");
      const covered = SANDBOX_DENY_WRITE.includes(path) || path in NOT_SANDBOX_DENIED;
      expect(covered, glob).toBe(true);
    }
  });
});

describe("sandbox-preflight (#115)", () => {
  // bubblewrap covers a missing denied path with a file git can't read, and git then refuses
  // to run at all. So the file must exist before the first sandboxed command.
  it("creates an empty .git/packed-refs when it is missing, and leaves an existing one alone", () => {
    const root = repo();
    const packed = join(root, ".git/packed-refs");
    expect(existsSync(packed)).toBe(false);
    expect(sandboxPreflight({ cwd: root, hook_event_name: "SessionStart" }, () => root).decision).toBe("allow");
    expect(readFileSync(packed, "utf8")).toBe("");
    writeFileSync(packed, "# pack-refs with: peeled fully-peeled sorted \n");
    sandboxPreflight({ cwd: root, hook_event_name: "SessionStart" }, () => root);
    expect(readFileSync(packed, "utf8")).toContain("pack-refs");
  });

  it("allows a project that is not a git repo", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cs-nogit-")));
    expect(sandboxPreflight({ cwd: dir, hook_event_name: "SessionStart" }, () => dir).decision).toBe("allow");
  });

  // The check that blocks runs before each tool (deny-by-default.test.ts, #145); this one only warns.
  it("is wired into hooks.json at SessionStart as an early warning", () => {
    const hooks = JSON.parse(readFileSync(join(pkg, "../hooks.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const commands = (hooks.hooks.SessionStart ?? []).flatMap((h) => h.hooks.map((x) => x.command));
    expect(commands.some((c) => c.includes("core-safety/dist/bin/sandbox-preflight.js"))).toBe(true);
  });
});
