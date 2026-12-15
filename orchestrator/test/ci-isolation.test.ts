// CI trust boundary (ADR 0015), continued: trusted jobs stay apart from the PR, and no label changes what must run.
//   #151  trusted jobs build the factory inside the PR checkout, so npm can take its project from the PR
//   #156  trusted jobs restore a dependency cache the PR can influence
//   #155  a label event can report a skipped `deterministic-checks`
//   #148  a high-tier PR gets no agent review unless someone adds a label
// Each finding has the reviewer's case plus variants, on the live workflow and the template. No network, no live data.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { DEFAULT_CHECKS } from "../src/checks.js";
import {
  buildFactory, cleanup, gitRepo, jobRuns, loadWorkflow, runWorkflow, stub, type PrEvent, type RunResult, type Step, type Workflow,
} from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const TEMPLATE = join(REPO, "templates/.github/workflows/factory.yml");
const LIVE = join(REPO, ".github/workflows/factory.yml");
const FILES = [["live", LIVE], ["template", TEMPLATE]] as const;
const has = (...tools: string[]) => tools.every((t) => spawnSync(t, ["--version"]).status === 0);
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** Jobs whose results are trusted, or that hold a secret. Only app-checks runs the PR's code. */
const TRUSTED = ["gate-inputs", "scan", "checks", "review"];

function write(dir: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// ---- #151: the factory is never built inside the PR checkout ------------------------------------------

describe.skipIf(!has("bash", "git", "npm"))("#151: the real npm builds the factory as its own project, whatever the PR's root holds", { timeout: 60_000 }, () => {
  const json = (v: unknown) => JSON.stringify(v);
  /** A factory small enough to install offline. Its build records which folder npm took as the project root. */
  const factory = write(temp("factory-mini-"), {
    "package.json": json({ name: "mini-factory", version: "1.0.0", private: true, workspaces: ["orchestrator"] }),
    "orchestrator/package.json": json({ name: "orchestrator", version: "1.0.0", scripts: { build: 'printf %s "$npm_config_local_prefix" > built-from' } }),
    "package-lock.json": json({
      name: "mini-factory", version: "1.0.0", lockfileVersion: 3, requires: true,
      packages: {
        "": { name: "mini-factory", version: "1.0.0", workspaces: ["orchestrator"] },
        "node_modules/orchestrator": { resolved: "orchestrator", link: true },
        orchestrator: { version: "1.0.0" },
      },
    }),
  });
  const noStubs = temp("factory-nostubs-");
  afterAll(() => cleanup(factory, noStubs));

  const pr = (workspaces?: string[]) => {
    const root = { name: "app", version: "1.0.0", ...(workspaces ? { workspaces } : {}) };
    return {
      "package.json": json({ ...root, scripts: { preinstall: 'touch "$MARKER"' } }),
      "package-lock.json": json({
        name: "app", version: "1.0.0", lockfileVersion: 3, requires: true,
        packages: {
          "": { ...root, hasInstallScript: true },
          ...(workspaces ? {
            ".factory-tool": { name: "mini-factory", version: "1.0.0", workspaces: ["orchestrator"] },
            "node_modules/mini-factory": { resolved: ".factory-tool", link: true },
          } : {}),
        },
      }),
    };
  };

  for (const [label, file] of FILES) {
    for (const job of ["scan", "review"]) {
      it.each<[string, string[] | undefined]>([
        ["control: an ordinary root", undefined],
        ["the reviewer's case: a root that names the factory's folder", [".factory-tool"]],
        ["variant: a root that only matches it by pattern", [".*"]],
      ])(`${label} ${job}: %s`, (_, workspaces) => {
        const wf = loadWorkflow(file);
        const steps = wf.jobs[job]!.steps;
        const build = steps.findIndex((s) => s.name === "Build the orchestrator");
        expect(build).toBeGreaterThan(0);
        const marker = join(temp("factory-marker-"), "pr-code-ran");
        const r = runWorkflow({
          workflow: { env: wf.env, jobs: { [job]: { steps: steps.slice(0, build + 1) } } },
          head: write(temp("factory-head-"), pr(workspaces)),
          baseRepo: gitRepo({}),
          factory,
          stubs: noStubs,
          env: { FACTORY_REPO: "example-org/example-app", MARKER: marker, npm_config_audit: "false", npm_config_fund: "false", npm_config_offline: "true" },
        });
        const log = r.steps.map((s) => `${s.step}: ${s.code}\n${s.out}`).join("\n");
        expect(existsSync(marker), `the PR's own script ran in ${job}\n${log}`).toBe(false);
        expect(r.jobs[job]!.result, log).toBe("success");
        const tool = join(r.jobs[job]!.workspace, ".factory-tool");
        expect(realpathSync(readFileSync(join(tool, "orchestrator/built-from"), "utf8"))).toBe(realpathSync(tool));
      });
    }
  }
});

describe("#151: every job keeps the PR's files and the factory in separate folders", () => {
  const folder = (s: Step) => s.with?.path ?? ".";
  const inside = (child: string, parent: string) => !relative(parent, child).startsWith("..");
  for (const [label, file] of FILES) {
    const wf = loadWorkflow(file);
    it.each(Object.keys(wf.jobs))(`${label} %s: no checkout holds another`, (job) => {
      const checkouts = wf.jobs[job]!.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
      const prs = checkouts.filter((s) => (s.with?.ref ?? "").includes("head.sha"));
      const rest = checkouts.filter((s) => !prs.includes(s));
      expect(rest.length).toBeGreaterThan(0);
      for (const p of prs) {
        for (const other of rest) {
          expect(inside(folder(other), folder(p)), `${folder(other)} is inside the PR checkout ${folder(p)}`).toBe(false);
          expect(inside(folder(p), folder(other)), `${folder(p)} is inside ${folder(other)}`).toBe(false);
        }
      }
    });

    it.each(TRUSTED)(`${label} %s: a package tool only starts outside the PR checkout`, (job) => {
      for (const s of wf.jobs[job]!.steps) {
        if (!/\b(npm|npx|yarn|pnpm)\b/.test(s.run ?? "")) continue;
        const cwd = s["working-directory"] ?? ".";
        expect(cwd === "." || /^(\.factory-tool|\$\{\{ env\.FACTORY_DIR \}\})$/.test(cwd), `${s.name} starts in ${cwd}`).toBe(true);
        const before = s.run!.slice(0, s.run!.search(/\b(npm|npx|yarn|pnpm)\b/));
        expect(before, `${s.name} enters another folder first`).not.toMatch(/^\s*cd /m);
      }
    });
  }
});

// ---- #156: no trusted job restores a cache ------------------------------------------------------------

describe("#156: jobs that hold secrets or produce trusted results restore no cache", () => {
  const cached = (s: Step) => /^actions\/cache(\/restore)?@/.test(s.uses ?? "") || s.with?.cache !== undefined;
  for (const [label, file] of FILES) {
    it.each(TRUSTED)(`${label} %s`, (job) => {
      const wf = loadWorkflow(file);
      expect(wf.jobs[job]!.steps.filter(cached).map((s) => s.name ?? s.uses)).toEqual([]);
    });
  }

  it("variant: neither does any job, in any workflow, that can read a repo secret", () => {
    for (const dir of [".github/workflows", "templates/.github/workflows"]) {
      for (const f of readdirSync(join(REPO, dir))) {
        const wf = parseYaml(readFileSync(join(REPO, dir, f), "utf8")) as Workflow;
        for (const [name, job] of Object.entries(wf.jobs)) {
          if (!/secrets\./.test(JSON.stringify(job))) continue;
          expect(job.steps.filter(cached).map((s) => s.name ?? s.uses), `${dir}/${f} ${name}`).toEqual([]);
        }
      }
    }
  });
});

// ---- #155, #148: what runs for each event --------------------------------------------------------------

const PUSHES = ["opened", "synchronize", "reopened", "ready_for_review"];

describe("#155: no event can leave deterministic-checks skipped", () => {
  for (const [label, file] of FILES) {
    const wf = loadWorkflow(file);
    const events: PrEvent[] = wf.on!.pull_request!.types!.flatMap((action): PrEvent[] =>
      action === "labeled"
        ? ["factory:review", "bug", "factory:resume", "FACTORY:REVIEW-later"].map((l) => ({ action, label: l }))
        : [{ action }]);

    it(`${label}: the test covers every event the workflow starts on`, () => {
      expect(Object.keys(wf.on!)).toEqual(["pull_request"]);
      expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(PUSHES));
    });

    it.each(events)(`${label}: $action $label`, (event) => {
      const good = { "gate-inputs": { result: "success" }, scan: { result: "success" }, "app-checks": { result: "success" } };
      // The jobs that feed the verdict always run too, so it has real results to judge.
      for (const job of ["gate-inputs", "scan", "app-checks", "checks"]) {
        expect(jobRuns(wf.jobs[job]!.if, event, good), job).toBe(true);
      }
      const checks = wf.jobs.checks!.if;
      for (const result of ["failure", "skipped", "cancelled"]) {
        expect(jobRuns(checks, event, { ...good, scan: { result } }), `after a ${result} scan`).toBe(true);
      }
      // Variant: a newer run on the same commit cancels this one.
      expect(jobRuns(checks, event, { ...good, scan: { result: "cancelled" } }, true), "after the run is cancelled").toBe(true);
    });

    it(`${label}: an unrelated label can't cancel the checks or a review of the same PR`, () => {
      const group = (wf as unknown as { concurrency: { group: string } }).concurrency.group;
      const parts = group.match(/\$\{\{ (github\.event\.action.*) \}\}$/)![1]!;
      const pick = (e: PrEvent) => {
        // `cond && 'name' || cond && 'name' || 'name'`
        for (const option of parts.split(" || ")) {
          const [cond, name] = option.includes(" && ") ? option.split(" && ") : ["always()", option];
          if (jobRuns(`always() && ${cond}`, e)) return name;
        }
        throw new Error(parts);
      };
      const other = pick({ action: "labeled", label: "bug" });
      expect(other).not.toBe(pick({ action: "synchronize" }));
      expect(other).not.toBe(pick({ action: "labeled", label: "factory:review" }));
    });
  }
});

describe("#148: high-tier PRs are reviewed without a label", () => {
  for (const [label, file] of FILES) {
    const wf = loadWorkflow(file);
    const runs = (event: PrEvent, tier: string, checks = "success") =>
      jobRuns(wf.jobs.review!.if, event, {
        "gate-inputs": { result: "success" }, scan: { result: "success", outputs: { tier } }, checks: { result: checks },
      });

    it.each(PUSHES)(`${label}: %s reviews a high PR, and spends nothing on the rest`, (action) => {
      expect(runs({ action }, "high")).toBe(true);
      expect(runs({ action }, "medium")).toBe(false);
      expect(runs({ action }, "low")).toBe(false);
    });

    it(`${label}: the label still asks for a review at any tier; another label never does`, () => {
      for (const tier of ["low", "medium", "high"]) {
        expect(runs({ action: "labeled", label: "factory:review" }, tier)).toBe(true);
        expect(runs({ action: "labeled", label: "bug" }, tier)).toBe(false);
      }
    });

    it(`${label}: never for a fork (no secrets) or before the checks are green`, () => {
      expect(runs({ action: "opened", fork: true }, "high")).toBe(false);
      expect(runs({ action: "labeled", label: "factory:review", fork: true }, "high")).toBe(false);
      expect(runs({ action: "opened" }, "high", "failure")).toBe(false);
    });

    it(`${label}: the tier comes from a trusted job, not one that runs the PR's code`, () => {
      expect(wf.jobs.scan!.outputs?.tier).toBe("${{ steps.tier.outputs.tier }}");
      expect(wf.jobs.review!.needs).toEqual(["gate-inputs", "scan", "checks"]);
    });
  }
});

describe.skipIf(!has("bash", "git", "jq", "sha256sum"))("#148: end to end, the tier is worked out from the base branch's rules", { timeout: 60_000 }, () => {
  let factory: string;
  let tools: string;
  beforeAll(() => {
    factory = buildFactory(REPO);
    tools = temp("factory-stubs-");
    for (const t of ["npm", "tar", "sudo"]) stub(tools, t, "exit 0");
    stub(tools, "curl", `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; shift; fi; shift; done`);
    stub(tools, "gh", 'case "$*" in *pulls/*/files*) echo "[[]]" ;; esac\nexit 0');
    stub(tools, "python3", 'mkdir -p "$3/bin"; printf \'#!/usr/bin/env bash\\nexit 0\\n\' > "$3/bin/pip"; chmod +x "$3/bin/pip"');
    stub(tools, "gitleaks", "echo '[]'");
  }, 120_000);
  afterAll(() => cleanup(factory, tools));

  const config = (high: string[]) => toYaml({
    risk: { paths: { high, low: ["docs/**"] } },
    checks: { run: Object.fromEntries(Object.keys(DEFAULT_CHECKS.run).filter((k) => k !== "secret-scan").map((k) => [k, { enabled: false }])) },
  });
  const run = (files: Record<string, string>, event: PrEvent = { action: "opened" }): RunResult => {
    const wf = loadWorkflow(LIVE);
    // Whether the review job starts is the point here, not what the model says.
    wf.jobs.review!.steps = [{ name: "Reviewed", run: "echo reviewed" }];
    return runWorkflow({
      workflow: wf,
      head: write(temp("factory-head-"), { "demo-app/package.json": "{}", ...files }),
      baseRepo: gitRepo({ ".factory/config.yml": config(["auth/**"]), "demo-app/.factory/config.yml": config(["auth/**"]) }),
      factory,
      stubs: tools,
      secrets: { GITHUB_TOKEN: "synthetic-token" },
      env: {
        FACTORY_REPO: "example-org/example-app", GITHUB_API_URL: "http://127.0.0.1:9",
        GITLEAKS_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", // of an empty file
      },
      event,
    });
  };
  const log = (r: RunResult) => r.steps.map((s) => `[${s.job}] ${s.step}: ${s.code}\n${s.out.slice(-500)}`).join("\n");

  it("a change to a high-risk path is reviewed", () => {
    const r = run({ "auth/login.ts": "export {};\n" });
    expect(r.jobs.checks!.result, log(r)).toBe("success");
    expect(r.jobs.scan!.outputs.tier, log(r)).toBe("high");
    expect(r.jobs.review!.result, log(r)).toBe("success");
  });

  it("an ordinary change isn't", () => {
    const r = run({ "src/a.ts": "export {};\n" });
    expect(r.jobs.checks!.result, log(r)).toBe("success");
    expect(r.jobs.scan!.outputs.tier).toBe("medium");
    expect(r.jobs.review!.result).toBe("skipped");
  });

  it("variant: a PR that rewrites the tier rules is tiered by the old ones", () => {
    const r = run({ "auth/login.ts": "export {};\n", ".factory/config.yml": config([]) });
    expect(r.jobs.scan!.outputs.tier, log(r)).toBe("high");
    expect(r.jobs.review!.result).toBe("success");
  });

  it("variant: a high PR from a fork says that no agent can review it", () => {
    const r = run({ "auth/login.ts": "export {};\n" }, { action: "opened", fork: true });
    expect(r.jobs.review!.result).toBe("skipped");
    expect(r.steps.find((s) => s.job === "scan" && s.step === "Work out the risk tier")!.out).toMatch(/::warning::.*high.*fork/);
  });

  it("variant: a tier that can't be worked out fails the checks, so the PR isn't quietly left unreviewed", () => {
    const step = loadWorkflow(LIVE).jobs.scan!.steps.find((s) => s.id === "tier")!;
    const ws = temp("factory-ws-");
    const bin = temp("factory-stubs-");
    for (const reply of ["exit 2", "echo '{}'", "echo '{\"tier\":\"none\"}'"]) {
      stub(bin, "node", reply);
      const out = join(ws, "out");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-eo", "pipefail", "-c", step.run!], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: ws, RUNNER_TEMP: ws, GITHUB_OUTPUT: out, WORK_ITEM: "#1", BASE_REF: "main" },
      });
      expect(r.status, reply).not.toBe(0);
      expect(readFileSync(out, "utf8")).toBe("");
    }
  });
});

describe("#148: every factory:* label the workflows and the orchestrator use is in the setup steps", () => {
  const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");
  const documented = [...read("docs/guide/getting-started.md").matchAll(/gh label create "(factory:[a-z-]+)"/g)].map((m) => m[1]!);
  it("none is missing", () => {
    const sources = [
      ...["factory", "factory-resolve", "factory-resume", "factory-link"].map((f) => `templates/.github/workflows/${f}.yml`),
      ...["ci-review", "escalation", "issue-resolution", "pause"].map((f) => `orchestrator/src/${f}.ts`),
    ];
    const used = new Set(sources.flatMap((f) => [...read(f).matchAll(/(?<!<!-- )\bfactory:[a-z]+(?:-[a-z]+)*(?![-a-z])/g)].map((m) => m[0])));
    expect(used.size).toBeGreaterThan(5);
    expect([...used].filter((l) => !documented.includes(l))).toEqual([]);
  });
});
