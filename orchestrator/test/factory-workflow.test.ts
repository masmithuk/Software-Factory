// Gate integrity of the Factory workflow (review findings #72, #87, #82).
// Runs the workflow's own step scripts in a temp dir with stub tools; no network, no live data.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

interface Step {
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "working-directory"?: string;
}
interface Workflow {
  env: Record<string, string>;
  jobs: Record<string, { steps: Step[] }>;
}

const load = (rel: string) => parseYaml(read(rel)) as Workflow;
const TEMPLATE = "templates/.github/workflows/factory.yml";
const LIVE = ".github/workflows/factory.yml";
const template = load(TEMPLATE);
const live = load(LIVE);

const step = (wf: Workflow, job: string, name: string): Step => {
  const s = wf.jobs[job]?.steps.find((x) => x.name === name);
  if (!s) throw new Error(`no step "${name}" in job ${job}`);
  return s;
};

/** Runs one step's `run:` script with bash, as Actions does (bash -eo pipefail). */
function runStep(script: string, env: Record<string, string>, cwd: string) {
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;
const hasSha256sum = spawnSync("sha256sum", ["--version"]).status === 0;

describe("#72: the gate is never built from the PR under review", () => {
  for (const job of ["review"]) {
    it.skipIf(!hasBash)(`${job}: in the factory's own repo, FACTORY_DIR is the separate factory checkout, not the PR head`, () => {
      const ws = mkdtempSync(join(tmpdir(), "factory-ws-"));
      const envFile = join(ws, "github_env");
      writeFileSync(envFile, "");
      const r = runStep(step(template, job, "Locate the factory").run!, {
        FACTORY_REPO: "masmithuk/software-factory",
        GITHUB_REPOSITORY: "MASMITHUK/Software-Factory", // same repo, different case
        GITHUB_WORKSPACE: ws,
        GITHUB_ENV: envFile,
        RUNNER_TEMP: ws,
      }, ws);
      expect(r.code, r.out).toBe(0);
      expect(readFileSync(envFile, "utf8")).toMatch(new RegExp(`^FACTORY_DIR=${ws}/\\.factory-tool$`, "m"));
    });

  }

  for (const job of ["scan", "app-checks", "checks", "review"]) {
    it(`${job}: always checks the factory out, at the PR base commit when the factory reviews itself`, () => {
      const get = step(template, job, "Get the factory");
      expect(get.if, "must also run in the factory's own repo").toBeUndefined();
      expect(get.with?.path).toBe(".factory-tool");
      // In an app repo: the commit the pin check verified, not the tag's name (ADR 0018). The verdict job also
      // runs when that check failed, only to report the failure, so it falls back to the configured pin.
      const verified = job === "review" ? "steps.pin.outputs.factory-sha" : "needs.gate-inputs.outputs.factory-sha || env.FACTORY_REF";
      expect(get.with?.ref).toBe(`\${{ env.FACTORY_REPO == github.repository && github.event.pull_request.base.sha || ${verified} }}`);
    });
  }

  it("review: the reviewer starts in the PR checkout only after everything that isn't the PR's has run", () => {
    const run = step(template, "review", "Run the reviewer").run!;
    const enter = run.indexOf('cd "$GITHUB_WORKSPACE/pr"');
    expect(enter).toBeGreaterThan(run.indexOf("npm install -g"));
    expect(run.slice(enter)).toMatch(/claude -p/);
    expect(run.slice(enter)).not.toMatch(/\b(npm|npx)\b/);
  });

  it("app-checks: caches the factory's lockfile from the factory checkout", () => {
    const setup = template.jobs["app-checks"]!.steps.find((s) => s.uses?.startsWith("actions/setup-node"))!;
    expect(setup.with?.["cache-dependency-path"]).not.toMatch(/github\.repository/);
    expect(setup.with?.["cache-dependency-path"]).toContain(".factory-tool/package-lock.json");
  });

  it("review: no step before the one holding the OAuth token runs code from the PR checkout", () => {
    const steps = template.jobs.review!.steps;
    const tokenAt = steps.findIndex((s) => Object.values(s.env ?? {}).some((v) => v.includes("secrets.CLAUDE_CODE_OAUTH_TOKEN")));
    expect(tokenAt).toBeGreaterThan(0);
    for (const s of steps.slice(0, tokenAt)) {
      if (s.uses) {
        // Only checkout and setup-node; neither runs repository code.
        expect(s.uses, s.name).toMatch(/^actions\/(checkout|setup-node)@/);
        continue;
      }
      const script = s.run ?? "";
      // `node` on a factory script is fine: "$FACTORY_DIR/…", or a variable set to a path inside it.
      const factoryVars = [...script.matchAll(/^\s*(\w+)="\$FACTORY_DIR\/[^"]*"\s*$/gm)].map((m) => m[1]!);
      const roots = ["FACTORY_DIR", ...factoryVars].join("|");
      const rest = script
        .replace(new RegExp(`node "\\$(?:${roots})/[^"]+"`, "g"), "")
        .replace(/^\s*\w+="\$FACTORY_DIR\/[^"]*"\s*$/gm, "");
      if (/\b(npm|npx|node|yarn|pnpm|make|bash|sh)\b/.test(rest)) {
        expect(s["working-directory"], `${s.name} runs a tool; it must run in the factory checkout`).toBe("${{ env.FACTORY_DIR }}");
      }
    }
  });
});

describe("#87: scanners are verified before they are installed", () => {
  const install = step(template, "scan", "Install scanners");

  /** Stub curl/tar/sudo/python3 so the real script runs without network or root; records calls. */
  function sandbox(tarball: string) {
    const dir = mkdtempSync(join(tmpdir(), "factory-scan-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "calls.log");
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    // curl -sSfL -o <file> <url>: write the given bytes instead of downloading.
    stub("curl", `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then printf '%s' '${tarball}' > "$2"; shift; fi; shift; done`);
    stub("tar", "exit 0");
    stub("sudo", "exit 0");
    stub("pipx", "exit 0");
    // python3 -m venv <dir>: make a venv whose pip only records its arguments.
    stub("python3", `if [ "$1" = -m ] && [ "$2" = venv ]; then mkdir -p "$3/bin"; printf '#!/usr/bin/env bash\\necho "pip $*" >> "${log}"\\n' > "$3/bin/pip"; chmod +x "$3/bin/pip"; fi`);
    // The factory checkout is $GITHUB_WORKSPACE/.factory-tool; here it is this repo.
    mkdirSync(join(dir, "ws"));
    symlinkSync(REPO, join(dir, "ws/.factory-tool"));
    const env = {
      ...template.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
      GITHUB_WORKSPACE: join(dir, "ws"),
      GITHUB_PATH: join(dir, "github_path"),
    };
    return { dir, env, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
  }

  it("pins a SHA-256 for the gitleaks release asset", () => {
    expect(template.env.GITLEAKS_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.skipIf(!hasBash || !hasSha256sum)("a swapped gitleaks asset fails the step and is never installed", () => {
    const { dir, env, calls } = sandbox("not the real gitleaks");
    const r = runStep(install.run!, env, dir);
    expect(r.code, r.out).not.toBe(0);
    expect(calls()).not.toMatch(/^sudo install .*gitleaks/m);
  });

  it.skipIf(!hasBash || !hasSha256sum)("the asset with the pinned hash is installed", () => {
    const bytes = "synthetic gitleaks tarball";
    const { dir, env, calls } = sandbox(bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const r = runStep(install.run!, { ...env, GITLEAKS_SHA256: sha }, dir);
    expect(r.code, r.out).toBe(0);
    expect(calls()).toMatch(/^sudo install .*gitleaks/m);
  });

  it.skipIf(!hasBash || !hasSha256sum)("semgrep is installed only from the factory's hashed requirements file", () => {
    const bytes = "synthetic gitleaks tarball";
    const { dir, env, calls } = sandbox(bytes);
    const r = runStep(install.run!, { ...env, GITLEAKS_SHA256: createHash("sha256").update(bytes).digest("hex") }, dir);
    expect(r.code, r.out).toBe(0);
    expect(calls()).not.toMatch(/^pipx /m);
    expect(calls()).toMatch(/^pip install .*--require-hashes/m);
    expect(calls()).toContain(`-r ${dir}/ws/.factory-tool/scripts/semgrep-requirements.txt`);
  });

  it("every requirement in the semgrep requirements file is pinned with a hash", () => {
    const text = read("scripts/semgrep-requirements.txt");
    const reqs = text.replace(/\\\n\s*/g, " ").split("\n").filter((l) => /^[A-Za-z0-9]/.test(l));
    expect(reqs.length).toBeGreaterThan(1);
    for (const line of reqs) {
      expect(line, line).toMatch(/^[A-Za-z0-9._-]+==\S+/);
      expect(line, line).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    }
    expect(reqs.some((l) => l.startsWith("semgrep=="))).toBe(true);
  });
});

describe("#82: app repos pin a factory release", () => {
  const pluginRef = () => {
    const settings = JSON.parse(read("templates/.claude/settings.json")) as {
      extraKnownMarketplaces: Record<string, { source: { ref?: string } }>;
    };
    return Object.values(settings.extraKnownMarketplaces)[0]?.source.ref;
  };

  for (const rel of [TEMPLATE, "templates/.github/workflows/factory-resolve.yml", "templates/.github/workflows/factory-resume.yml", "templates/.github/workflows/factory-link.yml"]) {
    it(`${rel}: FACTORY_REF is a release tag or commit SHA, not a branch`, () => {
      const ref = load(rel).env.FACTORY_REF;
      expect(ref).toMatch(/^(v\d+\.\d+\.\d+|[0-9a-f]{40})$/);
    });

    it(`${rel}: FACTORY_REF matches the plugin version pinned in templates/.claude/settings.json`, () => {
      expect(load(rel).env.FACTORY_REF).toBe(pluginRef());
    });
  }

  it("the live copy doesn't depend on FACTORY_REF (it gates itself from the PR base)", () => {
    // Guarded by #72's tests above; here only that the live copy's ref is not used to pick the gate.
    expect(step(live, "review", "Get the factory").with?.ref).toContain("github.event.pull_request.base.sha");
  });
});

// Keeps the stub-based tests honest: the scripts above are what the workflow runs.
it("the live workflow runs the same step scripts as the template", () => {
  expect(Object.keys(live.jobs)).toEqual(Object.keys(template.jobs));
  for (const job of Object.keys(template.jobs)) {
    expect(live.jobs[job]!.steps.map((s) => s.run)).toEqual(template.jobs[job]!.steps.map((s) => s.run));
  }
  expect(execFileSync("git", ["-C", REPO, "ls-files", TEMPLATE], { encoding: "utf8" }).trim()).toBe(TEMPLATE);
});
