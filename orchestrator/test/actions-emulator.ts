// A small GitHub Actions emulator for the Factory workflow's trust-boundary tests (#113, #117, ADR 0015).
// Runs a workflow's real `run:` scripts with bash, job by job in `needs` order, and applies the runner
// behaviour that matters for the trust boundary:
//   - each job is a fresh runner: its own workspace, RUNNER_TEMP, PATH and environment;
//   - lines a step appends to $GITHUB_ENV / $GITHUB_PATH change every later step of the same job
//     (NODE_OPTIONS is refused, as the real runner does);
//   - step and job outputs, `needs.<job>.result`, and artifacts shared between jobs of one run;
//   - actions/checkout: the PR head, a real sparse checkout of the base branch, or the factory.
// Only the expressions the Factory workflow uses are understood. No network, no live data.
import { spawnSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "working-directory"?: string;
  "continue-on-error"?: boolean;
}
export interface Job {
  name?: string;
  needs?: string | string[];
  if?: string;
  outputs?: Record<string, string>;
  steps: Step[];
}
export interface Workflow {
  on?: Record<string, { types?: string[] } | null>;
  env: Record<string, string>;
  jobs: Record<string, Job>;
}

export const loadWorkflow = (file: string) => parseYaml(readFileSync(file, "utf8")) as Workflow;

export interface RunOptions {
  workflow: Workflow;
  /** Directory copied as the PR head checkout. */
  head: string;
  /** Git repository (with a commit) used for checkouts of the base branch. */
  baseRepo: string;
  /** Directory used as the factory checkout (`.factory-tool`); copied, so a job can't change it. */
  factory: string;
  /** Directory of stub tools put first on every job's PATH. */
  stubs: string;
  /** Overrides of the workflow's top-level env. */
  env?: Record<string, string>;
  /** Jobs not to run (e.g. the label-only review job). */
  skipJobs?: string[];
  /** Jobs to run first, in this order, when `needs` allows (models a race between parallel jobs). */
  order?: string[];
  /** Values of `secrets.<NAME>`; `GITHUB_TOKEN` is also `github.token`. Unset secrets are empty. */
  secrets?: Record<string, string>;
  /** Evaluate every job's `if:` for this event. Without it, only a failed or skipped `needs` skips a job. */
  event?: PrEvent;
}

/** The pull_request event a run started from. */
export interface PrEvent {
  action: string;
  /** The label just added (`action: labeled`). */
  label?: string;
  /** The PR comes from a fork. */
  fork?: boolean;
}

export interface StepRun { job: string; step: string; code: number; out: string }
export interface JobRun { result: "success" | "failure" | "skipped"; outputs: Record<string, string>; temp: string; workspace: string }
export interface RunResult { jobs: Record<string, JobRun>; steps: StepRun[]; artifacts: string }

const THIS_REPO = "example-org/example-app";
const FORK_REPO = "synthetic-fork/example-app";
const PR = { number: "200", body: "Closes #113", head: "1".repeat(40), base: "2".repeat(40) };

function needsOf(job: Job): string[] {
  return job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];
}

/** Evaluates `${{ … }}` for the expressions the Factory workflow uses. */
function expr(
  text: string,
  ctx: { env: Record<string, string>; steps: Record<string, Record<string, string>>; needs: Record<string, JobRun>; temp: string; secrets?: Record<string, string>; headRepo?: string },
): string {
  return text.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, e: string) => {
    let m: RegExpMatchArray | null;
    if ((m = e.match(/^env\.(\w+)$/))) return ctx.env[m[1]!] ?? "";
    if (e === "runner.temp") return ctx.temp;
    if (e === "github.event.pull_request.number") return PR.number;
    if (e === "github.event.pull_request.body") return PR.body;
    if (e === "github.event.pull_request.head.sha") return PR.head;
    if (e === "github.event.pull_request.base.sha") return PR.base;
    if (e === "github.event.pull_request.base.ref") return "main";
    if (e === "github.event.pull_request.head.repo.full_name") return ctx.headRepo ?? THIS_REPO;
    if (e === "github.event_name") return ctx.env.GITHUB_EVENT_NAME ?? "pull_request";
    if (e === "github.repository") return THIS_REPO;
    if (e === "github.token") return ctx.secrets?.GITHUB_TOKEN ?? "";
    if ((m = e.match(/^secrets\.(\w+)$/))) return ctx.secrets?.[m[1]!] ?? "";
    if ((m = e.match(/^steps\.([\w-]+)\.outputs\.([\w-]+)$/))) return ctx.steps[m[1]!]?.[m[2]!] ?? "";
    if ((m = e.match(/^needs\.([\w-]+)\.outputs\.([\w-]+)$/))) return ctx.needs[m[1]!]?.outputs[m[2]!] ?? "";
    if ((m = e.match(/^needs\.([\w-]+)\.result$/))) return ctx.needs[m[1]!]?.result ?? "";
    // `a && b || c` picks the factory checkout ref; the emulator ignores refs.
    if (/\|\|/.test(e)) return "";
    throw new Error(`emulator: unsupported expression \${{ ${e} }}`);
  });
}

/**
 * Evaluates a step's `if:`. Understands `always()`, `env.X`, `steps.<id>.outputs.<name>` and `github.repository`
 * compared with each other or a 'literal', joined by `&&` / `||`. Without a status function, a step is
 * skipped once the job has failed, as on the real runner.
 */
function stepRuns(cond: string | undefined, failed: boolean, ctx: Parameters<typeof expr>[1]): boolean {
  if (!cond) return !failed;
  if (failed && !/always\(\)/.test(cond)) return false;
  const value = (term: string): string => {
    const literal = term.match(/^'([^']*)'$/);
    return literal ? literal[1]! : expr(`\${{ ${term} }}`, ctx);
  };
  const test = (term: string): boolean => {
    if (term === "always()") return true;
    const cmp = term.match(/^(\S+) (==|!=) (\S+)$/);
    if (!cmp) throw new Error(`emulator: unsupported condition ${term}`);
    return (value(cmp[1]!) === value(cmp[3]!)) === (cmp[2] === "==");
  };
  return cond.split("||").some((any) => any.split("&&").every((t) => test(t.trim())));
}

type NeedsContext = Record<string, { result: string; outputs?: Record<string, string> }>;

/**
 * Evaluates a job's `if:` as GitHub does: `&&` before `||`, brackets, string comparison ignoring case, and an implied
 * `success() &&` when no status function is used. A run that was cancelled only starts jobs that say `always()`.
 */
export function jobRuns(cond: string | undefined, event: PrEvent, needs: NeedsContext = {}, cancelled = false): boolean {
  const ok = Object.values(needs).every((n) => n.result === "success");
  const success = !cancelled && ok;
  const text = (cond ?? "success()").replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const context: Record<string, string> = {
    "github.event_name": "pull_request",
    "github.event.action": event.action,
    "github.event.label.name": event.label ?? "",
    "github.repository": THIS_REPO,
    "github.event.pull_request.head.repo.full_name": event.fork ? FORK_REPO : THIS_REPO,
  };
  const status: Record<string, boolean> = {
    "always()": true, "cancelled()": cancelled, "success()": success, "failure()": !cancelled && !ok,
  };
  const tokens = text.match(/'[^']*'|\w+\(\)|[\w.-]+|==|!=|&&|\|\||[!()]|\S/g) ?? [];
  let at = 0;
  const operand = (): string | boolean => {
    const t = tokens[at++];
    if (t === undefined) throw new Error(`emulator: condition ends early: ${text}`);
    if (t === "!") return !operand();
    if (t === "(") {
      const v = any();
      if (tokens[at++] !== ")") throw new Error(`emulator: missing bracket in ${text}`);
      return v;
    }
    if (t in status) return status[t]!;
    if (t in context) return context[t]!;
    if (t.startsWith("'")) return t.slice(1, -1);
    const need = t.match(/^needs\.([\w-]+)\.(?:(result)|outputs\.([\w-]+))$/);
    if (need) return (need[2] ? needs[need[1]!]?.result : needs[need[1]!]?.outputs?.[need[3]!]) ?? "";
    throw new Error(`emulator: unsupported term ${t} in condition ${text}`);
  };
  const compare = (): string | boolean => {
    const left = operand();
    const op = tokens[at];
    if (op !== "==" && op !== "!=") return left;
    at++;
    return (String(left).toLowerCase() === String(operand()).toLowerCase()) === (op === "==");
  };
  const all = (): boolean => {
    let v = Boolean(compare());
    while (tokens[at] === "&&") { at++; const next = Boolean(compare()); v = v && next; }
    return v;
  };
  const any = (): boolean => {
    let v = all();
    while (tokens[at] === "||") { at++; const next = all(); v = v || next; }
    return v;
  };
  const value = any();
  if (at !== tokens.length) throw new Error(`emulator: unsupported condition ${text}`);
  return value && (/\b(always|cancelled|success|failure)\(\)/.test(text) || success);
}

/** Reads KEY=VALUE and KEY<<DELIM lines, as the runner does for GITHUB_ENV and GITHUB_OUTPUT. */
function readKeyValues(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heredoc = line.match(/^([^=<]+)<<(.+)$/);
    if (heredoc) {
      const value: string[] = [];
      for (i++; i < lines.length && lines[i] !== heredoc[2]; i++) value.push(lines[i]!);
      out[heredoc[1]!] = value.join("\n");
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function checkout(step: Step, ws: string, opts: RunOptions, ctx: Parameters<typeof expr>[1]): void {
  const w = step.with ?? {};
  const path = w.path ? expr(w.path, ctx) : "";
  if (path === ".factory-tool") {
    cpSync(opts.factory, join(ws, path), { recursive: true, verbatimSymlinks: true });
    return;
  }
  const isHead = (w.ref ?? "").includes("head.sha");
  if (isHead && w["sparse-checkout"] !== undefined) {
    // Only the listed files of the PR head (patterns here are plain anchored paths).
    for (const pat of expr(w["sparse-checkout"], ctx).split("\n").map((p) => p.trim().replace(/^\//, "")).filter(Boolean)) {
      if (existsSync(join(opts.head, pat))) cpSync(join(opts.head, pat), join(ws, path, pat), { recursive: true });
    }
    return;
  }
  if (!isHead && w["sparse-checkout"] !== undefined) {
    // A real sparse checkout of the base branch, as actions/checkout does in non-cone mode.
    const dest = join(ws, path);
    const patterns = expr(w["sparse-checkout"], ctx).split("\n").filter((p) => p.trim() !== "");
    const git = (args: string[], cwd: string) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git(["clone", "--quiet", "--no-checkout", opts.baseRepo, dest], ws);
    git(["sparse-checkout", "set", "--no-cone", ...patterns], dest);
    git(["checkout", "--quiet", "HEAD"], dest);
    return;
  }
  // The PR head. A real checkout is always a git repo with the base branch at origin/main.
  const dest = join(ws, path);
  mkdirSync(dest, { recursive: true });
  if (!existsSync(join(opts.head, ".git"))) {
    const commit = ["-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", "commit", "--quiet", "--allow-empty", "-m"];
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: dest, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git("init", "--quiet", "-b", "main");
    git(...commit, "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const f of readdirSync(opts.head)) cpSync(join(opts.head, f), join(dest, f), { recursive: true });
    git("add", "-A", "-f", "--", ...readdirSync(opts.head));
    git(...commit, "pr");
    return;
  }
  for (const f of readdirSync(opts.head)) cpSync(join(opts.head, f), join(dest, f), { recursive: true });
}

export function runWorkflow(opts: RunOptions): RunResult {
  const wf = opts.workflow;
  const artifacts = mkdtempSync(join(tmpdir(), "factory-artifacts-"));
  const jobs: Record<string, JobRun> = {};
  const steps: StepRun[] = [];
  const pending = Object.keys(wf.jobs).filter((j) => !opts.skipJobs?.includes(j));
  const ordered = [...(opts.order ?? []), ...pending].filter((j, i, a) => pending.includes(j) && a.indexOf(j) === i);

  while (ordered.length) {
    const name = ordered.find((j) => needsOf(wf.jobs[j]!).every((n) => jobs[n] || opts.skipJobs?.includes(n)));
    if (!name) throw new Error(`emulator: unresolvable needs among ${ordered.join(", ")}`);
    ordered.splice(ordered.indexOf(name), 1);
    const job = wf.jobs[name]!;
    const needs = Object.fromEntries(needsOf(job).filter((n) => jobs[n]).map((n) => [n, jobs[n]!]));
    if (opts.event && !jobRuns(job.if, opts.event, needs)) {
      jobs[name] = { result: "skipped", outputs: {}, temp: "", workspace: "" };
      continue;
    }
    const runsAnyway = /always\(\)|!cancelled\(\)/.test(job.if ?? "");
    if (!opts.event && !runsAnyway && Object.values(needs).some((n) => n.result !== "success")) {
      jobs[name] = { result: "skipped", outputs: {}, temp: "", workspace: "" };
      continue;
    }
    jobs[name] = runJob(name, job, needs, opts, artifacts, steps);
  }
  return { jobs, steps, artifacts };
}

function runJob(
  name: string,
  job: Job,
  needs: Record<string, JobRun>,
  opts: RunOptions,
  artifacts: string,
  log: StepRun[],
): JobRun {
  const runner = mkdtempSync(join(tmpdir(), `factory-runner-${name}-`));
  const ws = join(runner, "work");
  const temp = join(runner, "temp");
  mkdirSync(ws);
  mkdirSync(temp);
  const envFile = join(temp, "github_env");
  const pathFile = join(temp, "github_path");
  const summary = join(temp, "step_summary");
  let path = [opts.stubs, ...(process.env.PATH ?? "").split(":")];
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? runner,
    ...opts.workflow.env,
    ...opts.env,
    GITHUB_WORKSPACE: ws,
    RUNNER_TEMP: temp,
    GITHUB_ENV: envFile,
    GITHUB_PATH: pathFile,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_REPOSITORY: "example-org/example-app",
    GITHUB_ACTIONS: "true", // always set by the real runner
    GITHUB_RUN_ID: "777",
    GITHUB_RUN_ATTEMPT: opts.env?.GITHUB_RUN_ATTEMPT ?? "1",
    // Lets a test model a PR that reaches the run's artifact storage directly (with the runner's token).
    EMULATOR_ARTIFACTS: artifacts,
  };
  const stepOutputs: Record<string, Record<string, string>> = {};
  let failed = false;

  for (const step of job.steps) {
    const label = step.name ?? step.uses ?? "(step)";
    const ctx = { env, steps: stepOutputs, needs, temp, headRepo: opts.event?.fork ? FORK_REPO : THIS_REPO, ...(opts.secrets ? { secrets: opts.secrets } : {}) };
    if (!stepRuns(step.if, failed, ctx)) continue;
    let code = 0;
    let out = "";
    try {
      if (step.uses) out = runAction(step, ws, opts, ctx, artifacts);
      else if (step.run !== undefined) {
        const outFile = join(temp, `output-${log.length}`);
        writeFileSync(envFile, "");
        writeFileSync(pathFile, "");
        writeFileSync(outFile, "");
        const stepEnv: Record<string, string> = { ...env, PATH: path.join(":"), GITHUB_OUTPUT: outFile };
        for (const [k, v] of Object.entries(step.env ?? {})) stepEnv[k] = expr(v, ctx);
        const cwd = step["working-directory"] ? join(ws, expr(step["working-directory"], ctx).replace(ws, "")) : ws;
        const script = join(temp, `step-${log.length}.sh`);
        writeFileSync(script, expr(step.run, ctx));
        const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], { cwd, env: stepEnv, encoding: "utf8" });
        code = r.status ?? 1;
        out = r.stdout + r.stderr;
        // The runner applies these to every later step of this job only.
        for (const [k, v] of Object.entries(readKeyValues(envFile))) if (k !== "NODE_OPTIONS") env[k] = v;
        const added = readFileSync(pathFile, "utf8").split("\n").filter(Boolean).reverse();
        path = [...added, ...path];
        if (step.id) stepOutputs[step.id] = readKeyValues(outFile);
      }
    } catch (e) {
      code = 1;
      out = (e as Error).message;
    }
    log.push({ job: name, step: label, code, out });
    if (code !== 0 && !step["continue-on-error"]) failed = true;
  }
  const outputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(job.outputs ?? {})) outputs[k] = expr(v, { env, steps: stepOutputs, needs, temp });
  return { result: failed ? "failure" : "success", outputs, temp, workspace: ws };
}

function runAction(step: Step, ws: string, opts: RunOptions, ctx: Parameters<typeof expr>[1], artifacts: string): string {
  const uses = step.uses!;
  const w = step.with ?? {};
  if (uses.startsWith("actions/checkout@")) {
    checkout(step, ws, opts, ctx);
    return "checked out";
  }
  if (uses.startsWith("actions/upload-artifact@")) {
    const dir = join(artifacts, expr(w.name!, ctx));
    // upload-artifact@v4 refuses a name already used in the run.
    if (existsSync(dir)) throw new Error(`an artifact named ${basename(dir)} already exists`);
    const files = expr(w.path!, ctx).split("\n").map((s) => s.trim()).filter(Boolean).filter((f) => existsSync(f));
    if (files.length === 0) {
      if (w["if-no-files-found"] === "error") throw new Error("no files to upload");
      return "nothing uploaded";
    }
    mkdirSync(dir);
    for (const f of files) cpSync(f, join(dir, basename(f)));
    return `uploaded ${files.length}`;
  }
  if (uses.startsWith("actions/download-artifact@")) {
    const dir = join(artifacts, expr(w.name!, ctx));
    if (!existsSync(dir)) throw new Error(`artifact ${basename(dir)} not found`);
    const dest = expr(w.path ?? ws, ctx);
    mkdirSync(dest, { recursive: true });
    cpSync(dir, dest, { recursive: true });
    return "downloaded";
  }
  return `skipped ${uses}`; // setup-node and the like: nothing the trust boundary depends on
}

// ---- fixtures ---------------------------------------------------------------

/** Writes an executable stub. */
export function stub(dir: string, name: string, body: string): void {
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}

/** A git repo holding `files` in one commit: the PR's base branch. */
export function gitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-base-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "--quiet", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", "commit", "--quiet", "--allow-empty", "-m", "base");
  return dir;
}

/** Builds the orchestrator from source into a throwaway factory tree (the `.factory-tool` checkout). */
export function buildFactory(repo: string): string {
  const root = mkdtempSync(join(tmpdir(), "factory-tool-"));
  const r = spawnSync("npx", ["--no-install", "tsc", "-p", "tsconfig.build.json", "--outDir", join(root, "orchestrator/dist")], {
    cwd: join(repo, "orchestrator"),
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`orchestrator build failed: ${r.stdout}${r.stderr}`);
  cpSync(join(repo, "orchestrator/package.json"), join(root, "orchestrator/package.json"));
  for (const rel of ["orchestrator/scanners", "plugins", "scripts"]) {
    if (existsSync(join(repo, rel))) cpSync(join(repo, rel), join(root, rel), { recursive: true });
  }
  cpSync(join(repo, "package.json"), join(root, "package.json"));
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
  if (existsSync(join(repo, "orchestrator/node_modules"))) {
    symlinkSync(join(repo, "orchestrator/node_modules"), join(root, "orchestrator/node_modules"));
  }
  return root;
}

export function cleanup(...dirs: string[]): void {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
