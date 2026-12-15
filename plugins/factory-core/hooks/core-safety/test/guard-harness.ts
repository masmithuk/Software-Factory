// Runs a tool call through every compiled PreToolUse hook that hooks.json would run for it, as
// Claude Code does. A test that calls one hook function can't see a matcher that never fires (#141).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
export const pluginRoot = join(pkg, "../..");

export interface HookGroup {
  matcher?: string;
  hooks: { command: string }[];
}
export const hooksConfig = JSON.parse(readFileSync(join(pluginRoot, "hooks/hooks.json"), "utf8")) as { hooks: Record<string, HookGroup[]> };

/** The guards that must see every tool call. */
export const GUARDS = ["data-guard", "secret-guard", "protected-paths", "git-safety", "cost-cap", "sandbox-preflight"];

/** Claude Code's matcher rules: empty or `*` is everything, a plain list is exact names, else a regex. */
export function matches(matcher: string | undefined, tool: string): boolean {
  if (!matcher || matcher === "*") return true;
  if (/^[\w\-, |]+$/.test(matcher)) return matcher.split(/[|,]/).map((s) => s.trim()).includes(tool);
  return new RegExp(matcher).test(tool);
}

export interface Repo {
  root: string;
  home: string;
  git: (...args: string[]) => string;
}

export const gitEnv = (home: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  delete env.CLAUDE_PROJECT_DIR;
  return env;
};

/** Where one clone's usage log lives. Worked out here independently of the code under test. */
export function usageLog(r: Pick<Repo, "root" | "home">): string {
  const real = realpathSync(r.root);
  const id = createHash("sha256").update(real).digest("hex").slice(0, 16);
  return join(r.home, ".software-factory/projects", `${basename(real)}-${id}`, "usage.jsonl");
}

export const row = (work_item: string, input: number): string =>
  `${JSON.stringify({
    timestamp: "2026-12-14T20:00:00.000Z", work_item, stage: "fix", task: "fixer", model: "m",
    tokens: { input, output: 0, cache_read: 0, cache_write: 0 }, outcome: "ok",
  })}\n`;

export function writeLog(r: Repo, text: string): void {
  mkdirSync(dirname(usageLog(r)), { recursive: true });
  writeFileSync(usageLog(r), text);
}

/** A clone with `config` merged on origin's default branch, on `branch`, with work item #7 set (null: none) and its own home folder. */
export function makeRepo(opts: { config?: string | null; branch?: string; workItem?: string | null; spent?: number; origin?: boolean } = {}): Repo {
  // Letters only: a random name with digits can look like a postcode to the data guard.
  const letters = Array.from(randomBytes(12), (b) => String.fromCharCode(97 + (b % 26))).join("");
  const base = join(realpathSync(tmpdir()), `guards-${letters}`);
  mkdirSync(base);
  const root = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(home);
  const env = gitEnv(home);
  execFileSync("git", ["init", "-q", "-b", "main", root], { env });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
  git("config", "user.email", "factory@example.com");
  git("config", "user.name", "factory test");
  mkdirSync(join(root, ".factory/state"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "export {};\n");
  const config = opts.config === undefined ? "caps:\n  max_tokens_per_task: 1000\n" : opts.config;
  if (config !== null) writeFileSync(join(root, ".factory/config.yml"), config);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  if (opts.origin !== false) git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", opts.branch ?? "feat/7-x");
  if (opts.workItem !== null) writeFileSync(join(root, ".factory/state/work-item.json"), JSON.stringify({ id: opts.workItem ?? "#7" }));
  const r = { root, home, git };
  if (opts.spent !== undefined) writeLog(r, row("#7", opts.spent));
  return r;
}

export interface Call {
  blockedBy: string[];
  reasons: string;
}

const nameOf = (command: string) => /\/([^/]+)\.js"/.exec(command)?.[1] ?? command;

/** One PreToolUse call through every hook that would run. `blockedBy` lists the guards that refused it. */
export function call(
  r: Repo,
  tool_name: string | undefined,
  tool_input: unknown,
  opts: { cwd?: string; projectDir?: string | null } = {},
): Call {
  const env = gitEnv(r.home);
  if (opts.projectDir !== null) env.CLAUDE_PROJECT_DIR = opts.projectDir ?? r.root;
  const input = JSON.stringify({ session_id: "s", cwd: opts.cwd ?? r.root, hook_event_name: "PreToolUse", tool_name, tool_input });
  const blockedBy: string[] = [];
  let reasons = "";
  for (const group of hooksConfig.hooks.PreToolUse ?? []) {
    if (!matches(group.matcher, tool_name ?? "")) continue;
    for (const { command } of group.hooks) {
      const out = spawnSync("sh", ["-c", command], { input, encoding: "utf8", env: { ...env, CLAUDE_PLUGIN_ROOT: pluginRoot } });
      if (out.status === 2 || out.stdout.includes('"permissionDecision":"deny"')) {
        blockedBy.push(nameOf(command));
        reasons += out.stderr + out.stdout;
      }
    }
  }
  return { blockedBy, reasons };
}
