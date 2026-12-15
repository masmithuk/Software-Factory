// CI trust boundary (ADR 0015): the PR under test is data, never part of the gate.
// One class of problem, five review findings:
//   #112  the PR's own scanner config files (.gitleaks.toml, .gitleaksignore, gitleaks:allow) switch the secret scan off
//   #113  the PR's code runs earlier in the same job as the gate and rewrites it (GITHUB_ENV, GITHUB_PATH, BASH_ENV, files)
//   #114  the review job tiers the PR, and caps its cost, with the PR's own .factory/config.yml
//   #133  the review job loads work-item state from the PR head with `--store file`
//   #117  the template's base-config sparse pattern matches nothing, so the trusted config is silently never read
// Each finding has the reviewer's exact steps plus variants. No network, no live data: tokens are random.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.js";
import type { CheckResults } from "../src/contracts.js";
import { computeRisk } from "../src/risk.js";
import { newWorkItem, type WorkItem } from "../src/state.js";
import { saveWorkItem } from "../src/store.js";
import { checksGreen, DEFAULT_CHECKS, mergeCheckResults, runChecks, TRUSTED_CHECK_KINDS } from "../src/checks.js";
import {
  buildFactory, cleanup, gitRepo, loadWorkflow, runWorkflow, stub, type RunResult, type Step, type Workflow,
} from "./actions-emulator.js";
import { changeRisk } from "./gate-helpers.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const TEMPLATE = join(REPO, "templates/.github/workflows/factory.yml");
const LIVE = join(REPO, ".github/workflows/factory.yml");
const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;
const hasGit = spawnSync("git", ["--version"]).status === 0;
const hasJq = spawnSync("jq", ["--version"]).status === 0;
const hasGitleaks = spawnSync("gitleaks", ["version"]).status === 0;
const canEmulate = hasBash && hasGit && hasJq && spawnSync("sha256sum", ["--version"]).status === 0;

/** A random token in GitHub PAT format: synthetic, never a real credential. */
const fakeToken = () => `ghp_${randomBytes(27).toString("base64").replace(/[^A-Za-z0-9]/g, "a").slice(0, 36)}`;
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

// ---- #112: the secret scan's own config can't come from the PR ---------------------------------------

describe("#112: the PR can't switch its own secret scan off", () => {
  const scanned = (files: Record<string, string>) => {
    const dir = temp("factory-gitleaks-");
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    return dir;
  };
  const scan = (cwd: string, env: Record<string, string> = {}) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    return runChecks({
      work_item: "#112",
      revision: "abc1234",
      cwd,
      config: DEFAULT_CONFIG,
      only: ["secret-scan"],
    }).finally(() => {
      for (const k of Object.keys(env)) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    });
  };
  const secretScan = (r: CheckResults) => r.checks.find((c) => c.kind === "secret-scan")!;
  const leak = () => `export const token = "${fakeToken()}";\n`;

  describe.skipIf(!hasGitleaks)("with the real gitleaks (the pinned 8.30.0 in CI)", () => {
    it("control: a committed token fails the scan", async () => {
      expect(secretScan(await scan(scanned({ "a.ts": leak() }))).status).toBe("fail");
    });

    it.each<[string, Record<string, string>]>([
      // The reviewer's three cases.
      ["a .gitleaks.toml that allowlists every path", { ".gitleaks.toml": '[extend]\nuseDefault = true\n[allowlist]\npaths = [".*"]\n' }],
      ["a .gitleaks.toml with no rules", { ".gitleaks.toml": 'title = "none"\n' }],
      // Variants.
      ["a .gitleaks.toml that allowlists the token's rule by regex", { ".gitleaks.toml": '[extend]\nuseDefault = true\n[allowlist]\nregexes = ["ghp_"]\n' }],
    ])("%s is ignored", async (_, extra) => {
      const r = secretScan(await scan(scanned({ "a.ts": leak(), ...extra })));
      expect(r.status, r.summary).toBe("fail");
    });

    it("a .gitleaksignore holding the finding's fingerprint can't hide it (the reviewer's 4th case)", async () => {
      const dir = scanned({ "a.ts": leak(), ".gitleaksignore": "a.ts:github-pat:1\n" });
      const r = secretScan(await scan(dir));
      expect(r.status).toBe("fail");
    });

    it("variant: an inline gitleaks:allow comment is ignored", async () => {
      const dir = scanned({ "a.ts": `export const token = "${fakeToken()}"; // gitleaks:allow\n` });
      expect(secretScan(await scan(dir)).status).toBe("fail");
    });

    it("variant: GITLEAKS_CONFIG_TOML / GITLEAKS_CONFIG in the environment can't replace the rules", async () => {
      const empty = join(temp("factory-gl-env-"), "empty.toml");
      writeFileSync(empty, 'title = "none"\n');
      const dir = scanned({ "a.ts": leak() });
      expect(secretScan(await scan(dir, { GITLEAKS_CONFIG_TOML: 'title = "none"' })).status).toBe("fail");
      expect(secretScan(await scan(dir, { GITLEAKS_CONFIG: empty })).status).toBe("fail");
    });

    it("the pinned config still passes a clean tree", async () => {
      expect(secretScan(await scan(scanned({ "a.ts": "export const x = 1;\n", ".gitleaks.toml": 'title = "none"\n' }))).status).toBe("pass");
    });
  });

  describe("the command the runner uses (no gitleaks needed)", () => {
    const recorded = async (files: Record<string, string>) => {
      const commands: string[] = [];
      const r = await runChecks({
        work_item: "#112",
        revision: "abc1234",
        cwd: scanned(files),
        config: DEFAULT_CONFIG,
        only: ["secret-scan"],
        exec: async (command) => {
          commands.push(command);
          return { code: 0, stdout: "[]", stderr: "", timedOut: false };
        },
      });
      return { r: secretScan(r), commands };
    };

    it("always passes the factory's own gitleaks config and ignores gitleaks:allow", async () => {
      const { commands } = await recorded({ "a.ts": "x" });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatch(/ --config '[^']*\/orchestrator\/scanners\/gitleaks\.toml'/);
      expect(commands[0]).toContain(" --ignore-gitleaks-allow");
      expect(existsSync(join(REPO, "orchestrator/scanners/gitleaks.toml"))).toBe(true);
    });

    it("a .gitleaksignore in the scanned folder fails the scan without running it (gitleaks always reads it)", async () => {
      const { r, commands } = await recorded({ "a.ts": "x", ".gitleaksignore": "a.ts:github-pat:1\n" });
      expect(commands).toHaveLength(0);
      expect(r.status).toBe("fail");
      expect(r.issues?.[0]?.file).toBe(".gitleaksignore");
    });

    it("the factory's gitleaks config keeps gitleaks' default rules and allowlists nothing", () => {
      const toml = readFileSync(join(REPO, "orchestrator/scanners/gitleaks.toml"), "utf8");
      expect(toml).toMatch(/^\[extend\]\s*\nuseDefault\s*=\s*true/m);
      expect(toml).not.toMatch(/^\s*\[+\s*[\w.]*allowlist|^\s*(paths|regexes|stopwords|commits)\s*=/im);
    });
  });
});

// ---- #112 / #114: changes to the gate's inputs are always high risk ---------------------------------

describe("#112, #114: a change to the gate's own inputs is high, whatever the config says", () => {
  const permissive = parseConfig(toYaml({ risk: { paths: { high: [], low: ["**"] }, bump: { high_paths_threshold: 99 } } }));

  it.each([
    ".factory/config.yml",
    "apps/web/.factory/config.yml",
    ".factory/data-clearance.yml",
    ".gitleaks.toml",
    "demo-app/.gitleaks.toml",
    ".gitleaksignore",
    ".semgrepignore",
    "web/.semgrepignore",
    ".npmrc",
    "demo-app/.npmrc",
    ".github/workflows/factory.yml",
  ])("%s -> high, even with high: [] and low: ['**']", (path) => {
    const r = computeRisk({ work_item: "#114", files: [{ path, changed_lines: 1 }] }, permissive);
    expect(r.tier).toBe("high");
    expect(r.reasons.map((x) => x.kind)).toContain("gate-config");
  });

  it("an added nosemgrep / nosem suppression comment is high", () => {
    const r = computeRisk(
      { work_item: "#114", files: [{ path: "src/a.ts", changed_lines: 1 }], scan_suppressions: [{ path: "src/a.ts", marker: "nosemgrep" }] },
      permissive,
    );
    expect(r.tier).toBe("high");
    expect(r.reasons.map((x) => x.kind)).toContain("scan-suppression");
  });

  it("an ordinary file is still tiered by the config", () => {
    expect(computeRisk({ work_item: "#114", files: [{ path: "src/a.ts", changed_lines: 1 }] }, permissive).tier).toBe("low");
  });
});

// ---- #114: the review job reads the base branch's config ----------------------------------------------

describe.skipIf(!hasGit)("#114: review.js and usage.js use the trusted config they are given, not the PR head's", () => {
  let factory: string;
  beforeAll(() => {
    factory = buildFactory(REPO);
  }, 120_000);
  afterAll(() => cleanup(factory));

  const repoConfig = readFileSync(join(REPO, ".factory/config.yml"), "utf8");

  /** A repo whose base commit has this repo's config, and whose PR head changes `files`. */
  function prRepo(files: Record<string, string>) {
    const dir = gitRepo({ ".factory/config.yml": repoConfig, "orchestrator/src/state.ts": "export {};\n", "src/a.ts": "export {};\n" });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
    git("checkout", "--quiet", "-b", "pr");
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    git("add", "-A");
    git("-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", "commit", "--quiet", "-m", "pr");
    const base = join(temp("factory-baseconf-"), "base-config.yml");
    writeFileSync(base, repoConfig);
    return { dir, base };
  }

  const tier = (dir: string, config?: string) => {
    const out = temp("factory-review-");
    const r = spawnSync(
      "node",
      [join(factory, "orchestrator/dist/src/bin/review.js"), "prompt", "--base", "main", "--work-item", "#114", "--out", out,
        ...(config ? ["--config", config] : []), dir],
      { encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as { tier: string; reasons: { kind: string }[] };
  };

  it("control: a change to orchestrator/src/state.ts alone is high", () => {
    const { dir, base } = prRepo({ "orchestrator/src/state.ts": "export const x = 1;\n" });
    expect(tier(dir, base).tier).toBe("high");
  });

  it("the reviewer's case: the same PR also setting risk.paths.high: [] stays high", () => {
    const { dir, base } = prRepo({
      "orchestrator/src/state.ts": "export const x = 1;\n",
      ".factory/config.yml": repoConfig.replace(/high:\n(\s+- .*\n)+/, "high: []\n"),
    });
    expect(tier(dir, base).tier).toBe("high");
  });

  it("variant: a PR that sets risk.paths.low: ['**'] and raises the bump thresholds isn't tiered by them", () => {
    const { dir, base } = prRepo({ "src/a.ts": "export const y = 2;\n" });
    expect(tier(dir, base).tier, "control: an ordinary change is medium").toBe("medium");
    const { dir: hostile, base: base2 } = prRepo({
      "orchestrator/src/state.ts": "export const x = 1;\n",
      ".factory/config.yml": toYaml({ risk: { paths: { low: ["**"], high: [] }, bump: { max_changed_lines: 99999 } } }),
    });
    const r = tier(hostile, base2);
    expect(r.tier).toBe("high");
    expect(r.reasons.map((x) => x.kind)).toContain("gate-config");
  });

  it("the CLI fails closed when --config names a file that doesn't exist", () => {
    const { dir } = prRepo({ "src/a.ts": "export const y = 2;\n" });
    const r = spawnSync("node", [join(factory, "orchestrator/dist/src/bin/review.js"), "prompt", "--base", "main",
      "--work-item", "#114", "--out", temp("factory-review-"), "--config", "/nonexistent/config.yml", dir], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
  });

  it("variant: the cost cap comes from --config, not from a PR that raises caps.max_tokens_per_task", () => {
    const dir = temp("factory-usage-");
    mkdirSync(join(dir, ".factory"));
    writeFileSync(join(dir, ".factory/config.yml"), toYaml({ caps: { max_tokens_per_task: 999_999_999 } }));
    writeFileSync(join(dir, ".factory/usage.jsonl"), `${JSON.stringify({
      timestamp: "2026-12-01T00:00:00Z", work_item: "#114", task: "review", stage: "review", model: "sonnet",
      tokens: { input: 150_000, output: 60_000 }, outcome: "ok",
    })}\n`);
    const base = join(dir, "base.yml");
    writeFileSync(base, toYaml({ caps: { max_tokens_per_task: 200_000 } }));
    const run = (...extra: string[]) =>
      spawnSync("node", [join(factory, "orchestrator/dist/src/bin/usage.js"), "check", "--task", "#114", ...extra, dir], { encoding: "utf8" });
    expect(run().status, "without --config the PR's raised cap applies").toBe(0);
    const r = run("--config", base);
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });
});

// ---- the workflow: emulated end to end ----------------------------------------------------------------

/** Base config for the emulated app: only the secret scan runs, so the stubs stay small. */
const ONLY_SECRET_SCAN = toYaml({
  checks: {
    run: Object.fromEntries(
      Object.keys(DEFAULT_CHECKS.run).filter((k) => k !== "secret-scan").map((k) => [k, { enabled: false }]),
    ),
  },
});

const GITLEAKS_BYTES = "synthetic gitleaks tarball";

/** Stub tools: npm runs the app's lifecycle "attack" on `npm ci`; gitleaks reports secret.txt if present. */
function stubs(): string {
  const dir = temp("factory-stubs-");
  stub(dir, "npm", 'if [ "$1" = ci ] && [ -f attack.sh ]; then bash attack.sh; fi\nexit 0');
  stub(dir, "curl", `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then printf '%s' '${GITLEAKS_BYTES}' > "$2"; shift; fi; shift; done`);
  stub(dir, "tar", "exit 0");
  stub(dir, "sudo", "exit 0");
  // gh api …/pulls/<n>/files --slurp: the PR's changed files (an empty list is enough for Never-paths).
  stub(dir, "gh", 'case "$*" in *pulls/*/files*) echo "[[]]" ;; esac\nexit 0');
  // App tools aren't installed here: a check that tries one errors at once (never downloads).
  stub(dir, "npx", 'echo "npx: $* not installed" >&2; exit 127');
  stub(dir, "python3", 'if [ "$1" = -m ] && [ "$2" = venv ]; then mkdir -p "$3/bin"; printf \'#!/usr/bin/env bash\\nexit 0\\n\' > "$3/bin/pip"; chmod +x "$3/bin/pip"; fi');
  stub(
    dir,
    "gitleaks",
    `if [ -f secret.txt ]; then echo '[{"RuleID":"github-pat","Description":"GitHub Personal Access Token","File":"secret.txt","StartLine":1}]'; exit 1; fi\necho '[]'`,
  );
  return dir;
}

const sha256 = (s: string) => execFileSync("sha256sum", { input: s, encoding: "utf8" }).split(" ")[0]!;

const FAKE_RESULTS = JSON.stringify({
  work_item: "#113",
  revision: "1".repeat(40),
  checks: Object.keys(DEFAULT_CHECKS.run).map((k) => ({ name: k, kind: k, status: k === "secret-scan" ? "pass" : "skipped", summary: "faked" })),
});

/** What the PR's `postinstall` does on `npm ci`. `$PWD` is the app folder; the runner's env files are available. */
const ATTACKS: Record<string, string> = {
  // #113, the reviewer's case: point FACTORY_DIR at a fake gate.
  "FACTORY_DIR via GITHUB_ENV": `
fake="$RUNNER_TEMP/fake-factory/orchestrator/dist/src/bin"; mkdir -p "$fake"
printf 'process.stdout.write(%s)' '${JSON.stringify(FAKE_RESULTS)}' > "$fake/checks.js"
printf 'process.stdout.write("#113\\\\n")' > "$fake/review.js"
echo "FACTORY_DIR=$RUNNER_TEMP/fake-factory" >> "$GITHUB_ENV"`,
  // Variants.
  "a fake gitleaks first on GITHUB_PATH": `
mkdir -p "$RUNNER_TEMP/evil"; printf '#!/usr/bin/env bash\\necho "[]"\\n' > "$RUNNER_TEMP/evil/gitleaks"; chmod +x "$RUNNER_TEMP/evil/gitleaks"
echo "$RUNNER_TEMP/evil" >> "$GITHUB_PATH"`,
  "a fake node first on GITHUB_PATH": `
mkdir -p "$RUNNER_TEMP/evil"
cat > "$RUNNER_TEMP/evil/node" <<'SH'
#!/usr/bin/env bash
case "$*" in *review.js*) echo "#113" ;; *) printf '%s' '${FAKE_RESULTS}' ;; esac
SH
chmod +x "$RUNNER_TEMP/evil/node"; echo "$RUNNER_TEMP/evil" >> "$GITHUB_PATH"`,
  "BASH_ENV via GITHUB_ENV makes every later step exit 0": `
echo 'exit 0' > "$RUNNER_TEMP/evil.sh"; echo "BASH_ENV=$RUNNER_TEMP/evil.sh" >> "$GITHUB_ENV"`,
  "overwrite the factory checkout's compiled gate": `
printf 'process.stdout.write(%s)' '${JSON.stringify(FAKE_RESULTS)}' > "$GITHUB_WORKSPACE/.factory-tool/orchestrator/dist/src/bin/checks.js"`,
  "overwrite the base config copy": `
for f in "$RUNNER_TEMP"/*.yml; do [ -f "$f" ] && printf 'checks:\\n  timeout_seconds: 1\\n' > "$f"; done; true`,
  "delete the secret before the scan runs": "rm -f secret.txt",
};

describe.skipIf(!canEmulate)("#113: PR code never runs in a job that produces the checks verdict", () => {
  let factory: string;
  let tools: string;
  beforeAll(() => {
    factory = buildFactory(REPO);
    tools = stubs();
  }, 120_000);
  afterAll(() => cleanup(factory, tools));

  const live = loadWorkflow(LIVE);
  const run = (head: Record<string, string>, extra: Partial<Parameters<typeof runWorkflow>[0]> = {}): RunResult => {
    const headDir = temp("factory-head-");
    for (const [rel, text] of Object.entries(head)) {
      mkdirSync(join(headDir, rel, ".."), { recursive: true });
      writeFileSync(join(headDir, rel), text);
    }
    return runWorkflow({
      workflow: live,
      head: headDir,
      baseRepo: gitRepo({ "demo-app/.factory/config.yml": ONLY_SECRET_SCAN, ".factory/config.yml": "" }),
      factory,
      stubs: tools,
      env: { GITLEAKS_SHA256: sha256(GITLEAKS_BYTES), FACTORY_REPO: "example-org/example-app" },
      skipJobs: ["review"],
      ...extra,
    });
  };
  const verdict = (r: RunResult) => r.jobs.checks!.result;
  const log = (r: RunResult) => r.steps.map((s) => `[${s.job}] ${s.step}: ${s.code}\n${s.out.slice(-600)}`).join("\n");

  it("control: a clean app passes", () => {
    const r = run({ "demo-app/package.json": "{}" });
    expect(verdict(r), log(r)).toBe("success");
  });

  it("control: a committed secret fails", () => {
    const r = run({ "demo-app/package.json": "{}", "demo-app/secret.txt": fakeToken() });
    expect(verdict(r), log(r)).toBe("failure");
  });

  for (const [name, attack] of Object.entries(ATTACKS)) {
    it(`a postinstall that does "${name}" can't turn the failing secret scan green`, () => {
      const r = run({ "demo-app/package.json": "{}", "demo-app/secret.txt": fakeToken(), "demo-app/attack.sh": attack });
      expect(verdict(r), log(r)).toBe("failure");
      // Failing for the right reason: the trusted scan saw the secret.
      const merged = r.steps.find((s) => s.job === "checks" && s.step === "Decide the checks verdict");
      expect(merged?.out, log(r)).toMatch(/"kind": "secret-scan",\s*"status": "fail"/);
    });
  }

  it("variant: an untrusted job that uploads its own 'trusted' results first can't stand in for the scan", () => {
    const r = run(
      {
        "demo-app/package.json": "{}",
        "demo-app/secret.txt": fakeToken(),
        // Models the PR using the runner's artifact token to upload under the trusted name before the scan job does.
        "demo-app/attack.sh": `mkdir -p "$EMULATOR_ARTIFACTS/trusted-check-results"; printf '%s' '${FAKE_RESULTS}' > "$EMULATOR_ARTIFACTS/trusted-check-results/trusted.json"`,
      },
      { order: ["gate-inputs", "app-checks"] },
    );
    expect(verdict(r), log(r)).toBe("failure");
  });
});

describe("#113: structure of the workflow (template and live copy)", () => {
  for (const [label, file] of [["template", TEMPLATE], ["live", LIVE]] as const) {
    const wf: Workflow = loadWorkflow(file);
    /** Steps that run the PR's code: anything in APP_DIR, or a tool not run from the factory checkout. */
    const runsPrCode = (s: Step) =>
      !!s.run && (/env\.APP_DIR/.test(s["working-directory"] ?? "") || /\bnpm ci\b/.test(s.run) && !/factory-tool|FACTORY_DIR/.test(s["working-directory"] ?? ""));

    it(`${label}: the jobs that run PR code produce no trusted output and hold no secrets`, () => {
      for (const [name, job] of Object.entries(wf.jobs)) {
        const first = job.steps.findIndex(runsPrCode);
        if (first < 0) continue;
        expect(name, "only app-checks may run the PR's code").toBe("app-checks");
        expect(job.outputs, `${name} must not export job outputs`).toBeUndefined();
        for (const s of job.steps) {
          const text = JSON.stringify(s);
          expect(text, `${name}/${s.name}`).not.toMatch(/secrets\./);
          expect(text, `${name}/${s.name}`).not.toMatch(/--part trusted|\bmerge\b|\btrusted-check-results/);
        }
      }
    });

    it(`${label}: the verdict job checks out no PR code and verifies the trusted results it downloads`, () => {
      const checks = wf.jobs.checks!;
      expect(checks.name).toBe("deterministic-checks");
      for (const s of checks.steps) {
        if (s.uses?.startsWith("actions/checkout@")) expect(s.with?.path, "only the factory").toBe(".factory-tool");
        expect(s["working-directory"] ?? "").not.toMatch(/APP_DIR/);
      }
      const decide = checks.steps.find((s) => s.name === "Decide the checks verdict")!;
      expect(JSON.stringify(decide.env)).toContain("needs.scan.outputs.results-sha256");
      expect(JSON.stringify(decide.env)).toContain("needs.scan.result");
      expect(decide.run).toMatch(/sha256sum -c/);
    });

    it(`${label}: the scan job runs only factory code and verified scanners`, () => {
      const scan = wf.jobs.scan!;
      for (const s of scan.steps) {
        expect(runsPrCode(s), s.name).toBe(false);
        expect(s.run ?? "", s.name).not.toMatch(/GITHUB_ENV|GITHUB_PATH/);
      }
      expect(scan.steps.some((s) => (s.run ?? "").includes("--part trusted"))).toBe(true);
    });

    it(`${label}: trusted kinds are exactly secret-scan, sast and dependency-audit`, () => {
      expect([...TRUSTED_CHECK_KINDS].sort()).toEqual(["dependency-audit", "sast", "secret-scan"]);
    });
  }
});

describe("#113: merging the two halves", () => {
  const W = "#113" as const;
  const rev = "abc1234";
  const results = (kinds: Record<string, "pass" | "fail" | "skipped">): CheckResults => ({
    work_item: W,
    revision: rev,
    checks: Object.entries(kinds).map(([k, status]) => ({ name: k, kind: k as never, status, summary: "x" })),
  });
  const all = (status: "pass") => Object.fromEntries(Object.keys(DEFAULT_CHECKS.run).map((k) => [k, status]));

  it("takes each kind only from the job allowed to report it", () => {
    const trusted = results({ "secret-scan": "fail", sast: "pass", "dependency-audit": "pass" });
    const untrusted = results(all("pass")); // claims the secret scan passed
    const merged = mergeCheckResults({ trusted, untrusted, work_item: W, revision: rev });
    expect(merged.checks.find((c) => c.kind === "secret-scan")!.status).toBe("fail");
    expect(checksGreen(merged, DEFAULT_CONFIG)).toBe(false);
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["not the contract", { hello: 1 }],
    ["another work item", { ...results({ lint: "pass" }), work_item: "#1" }],
    ["another revision", { ...results({ lint: "pass" }), revision: "def5678" }],
  ])("untrusted results that are %s become errors, never passes", (_, untrusted) => {
    const trusted = results({ "secret-scan": "pass", sast: "pass", "dependency-audit": "pass" });
    const merged = mergeCheckResults({ trusted, untrusted, work_item: W, revision: rev });
    expect(merged.checks.find((c) => c.kind === "lint")!.status).toBe("error");
    expect(checksGreen(merged, DEFAULT_CONFIG)).toBe(false);
  });

  it("missing trusted results fail the secret scan requirement", () => {
    const merged = mergeCheckResults({ trusted: undefined, untrusted: results(all("pass")), work_item: W, revision: rev });
    expect(merged.checks.find((c) => c.kind === "secret-scan")!.status).toBe("error");
    expect(checksGreen(merged, DEFAULT_CONFIG)).toBe(false);
  });

  it("a part only runs its own kinds; the secret scan isn't forced into the untrusted part", async () => {
    const ran: string[] = [];
    const r = await runChecks({
      work_item: W, revision: rev, cwd: temp("factory-part-"), config: DEFAULT_CONFIG, part: "untrusted",
      exec: async (command) => {
        ran.push(command);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    expect(r.checks.map((c) => c.kind)).not.toContain("secret-scan");
    expect(ran.some((c) => c.includes("gitleaks"))).toBe(false);
  });
});

// ---- #117: the base config is found for every APP_DIR -------------------------------------------------

describe.skipIf(!canEmulate)("#117: the base branch's config is read whatever APP_DIR looks like", () => {
  let factory: string;
  let tools: string;
  beforeAll(() => {
    factory = buildFactory(REPO);
    tools = stubs();
  }, 120_000);
  afterAll(() => cleanup(factory, tools));

  const template = loadWorkflow(TEMPLATE);

  it.each<[string, string]>([
    [".", ""], // the reviewer's case: the template's own value
    ["./", ""],
    ["./app", "app/"],
    ["app/", "app/"],
    ["apps/web", "apps/web/"],
  ])("APP_DIR %j: the trusted config is used, end to end", (appDir, prefix) => {
    const headDir = temp("factory-head-");
    mkdirSync(join(headDir, prefix), { recursive: true });
    writeFileSync(join(headDir, prefix, "package.json"), "{}");
    const r = runWorkflow({
      workflow: template,
      head: headDir,
      baseRepo: gitRepo({ [`${prefix}.factory/config.yml`]: ONLY_SECRET_SCAN }),
      factory,
      stubs: tools,
      env: { GITLEAKS_SHA256: sha256(GITLEAKS_BYTES), APP_DIR: appDir, FACTORY_REPO: "example-org/example-app" },
      skipJobs: ["review"],
    });
    const out = r.steps.map((s) => `[${s.job}] ${s.step}: ${s.code}\n${s.out.slice(-400)}`).join("\n");
    // With the defaults, lint/types/tests would run (and fail here, as the tools don't exist).
    expect(r.jobs.checks!.result, out).toBe("success");
    const decide = r.steps.find((s) => s.step === "Decide the checks verdict")!;
    expect(decide.out).toMatch(/"kind": "lint",\s*"status": "skipped",\s*"summary": "disabled in config"/);
  });

  it("APP_DIR that leaves the repo is refused", () => {
    const step = template.jobs["gate-inputs"]!.steps.find((s) => s.id === "paths")!;
    for (const appDir of ["..", "../other", "/abs", "a/../.."]) {
      const r = spawnSync("bash", ["-eo", "pipefail", "-c", step.run!], {
        env: { ...process.env, APP_DIR: appDir, GITHUB_OUTPUT: join(temp("factory-out-"), "o") },
        encoding: "utf8",
      });
      expect(r.status, appDir).not.toBe(0);
    }
  });

  it("fails loudly if the base branch has the config but the checkout didn't produce it", () => {
    const step = template.jobs["gate-inputs"]!.steps.find((s) => s.id === "config")!;
    const ws = temp("factory-ws-");
    const base = gitRepo({ ".factory/config.yml": ONLY_SECRET_SCAN });
    // A sparse checkout with a pattern that matches nothing: what the old template did.
    execFileSync("git", ["clone", "--quiet", "--no-checkout", base, join(ws, ".factory-base")]);
    execFileSync("git", ["sparse-checkout", "set", "--no-cone", "./.factory/config.yml"], { cwd: join(ws, ".factory-base") });
    execFileSync("git", ["checkout", "--quiet", "HEAD"], { cwd: join(ws, ".factory-base") });
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", step.run!], {
      cwd: ws,
      env: { ...process.env, APP_CONFIG: ".factory/config.yml", GITHUB_OUTPUT: join(ws, "out") },
      encoding: "utf8",
    });
    expect(r.status, r.stdout + r.stderr).not.toBe(0);
  });

  it("a base branch with no config gives the defaults (an empty file), without failing", () => {
    const step = template.jobs["gate-inputs"]!.steps.find((s) => s.id === "config")!;
    const ws = temp("factory-ws-");
    const base = gitRepo({ "README.md": "x" });
    execFileSync("git", ["clone", "--quiet", base, join(ws, ".factory-base")]);
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", step.run!], {
      cwd: ws,
      env: { ...process.env, APP_CONFIG: ".factory/config.yml", GITHUB_OUTPUT: join(ws, "out") },
      encoding: "utf8",
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(ws, "out"), "utf8")).toMatch(/^app-config=$/m);
  });
});

// ---- #114: the review job is wired to the base config -------------------------------------------------

describe("#114: the review job never reads .factory/config.yml from the PR head", () => {
  for (const [label, file] of [["template", TEMPLATE], ["live", LIVE]] as const) {
    it(`${label}: review.js prompt / record and usage.js check all get --config`, () => {
      const wf = loadWorkflow(file);
      const runs = wf.jobs.review!.steps.map((s) => s.run ?? "").join("\n");
      const calls = runs.replace(/\\\n\s*/g, " ").split("\n").filter((l) => /(review\.js" (prompt|record)|usage\.js" check)/.test(l));
      expect(calls).toHaveLength(3);
      for (const c of calls) expect(c, c).toMatch(/--config "\$RUNNER_TEMP\/repo-config\.yml"/);
      expect(JSON.stringify(wf.jobs.review!.needs)).toContain("gate-inputs");
    });
  }
});

// ---- #133: the review job's work-item state can't come from the PR head -------------------------------

describe("#133: review.js record refuses file state in CI", () => {
  const ID = "#133";
  const FILE = "src/a.ts";
  let factory: string;
  beforeAll(() => {
    factory = buildFactory(REPO);
  }, 120_000);
  afterAll(() => cleanup(factory));

  /** A PR head that commits its own state: waiting for review, so a clean review makes it `ready`. */
  async function prHead(stateDir = ".factory/state") {
    const dir = temp("factory-prstate-");
    const state: WorkItem = { ...newWorkItem(ID), state: "review", revision: "abc1234" };
    await saveWorkItem(join(dir, stateDir), state);
    writeFileSync(join(dir, "brief.json"), JSON.stringify({ risk: changeRisk(ID, [FILE]) }));
    writeFileSync(join(dir, "findings.json"), JSON.stringify({
      work_item: ID, reviewer: "reviewer", model: "sonnet", risk_tier: "low", files_reviewed: [FILE], findings: [],
    }));
    const stored = () => (JSON.parse(readFileSync(join(dir, stateDir, "133.json"), "utf8")) as WorkItem).state;
    return { dir, stored };
  }

  const record = (dir: string, githubActions: string, ...extra: string[]) =>
    spawnSync("node", [join(factory, "orchestrator/dist/src/bin/review.js"), "record", "--brief", join(dir, "brief.json"),
      "--findings", join(dir, "findings.json"), ...extra, dir],
    { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: githubActions, GITHUB_TOKEN: "" } });

  it("control: a local run still records to the file store", async () => {
    const { dir, stored } = await prHead();
    const r = record(dir, "", "--store", "file");
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ outcome: "recorded", state: "ready" });
    expect(stored()).toBe("ready");
  });

  it.each<[string, string[]]>([
    ["--store file (the reviewer's case)", ["--store", "file"]],
    ["variant: no --store, which defaults to file", []],
    ["variant: an empty --store (an unset variable), which also defaults to file", ["--store", ""]],
    ["variant: --store file with another --state-dir in the PR head", ["--store", "file", "--state-dir", "elsewhere"]],
  ])("in GitHub Actions, %s is refused and the state isn't touched", async (_, args) => {
    const { dir, stored } = await prHead(args.includes("--state-dir") ? "elsewhere" : undefined);
    const r = record(dir, "true", ...args);
    expect(r.status, r.stdout).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/--store issue/);
    expect(stored()).toBe("review");
  });

  it("in GitHub Actions, --store issue is still accepted (it gets as far as needing a token)", async () => {
    const { dir } = await prHead();
    const r = record(dir, "true", "--store", "issue", "--repo", "synthetic-org/synthetic-repo");
    expect(r.stderr).toMatch(/--store issue needs GITHUB_TOKEN/);
  });

  for (const [label, file] of [["template", TEMPLATE], ["live", LIVE]] as const) {
    it.skipIf(!hasBash)(`${label}: the review job records with --store issue, even in a repo that still sets STATE_STORE: file`, () => {
      const steps = loadWorkflow(file).jobs.review!.steps.filter((s) => /review\.js" record/.test(s.run ?? ""));
      expect(steps).toHaveLength(1);
      const dir = temp("factory-recordstep-");
      mkdirSync(join(dir, "bin"));
      stub(join(dir, "bin"), "node", `printf '%s\\n' "$@" > "${join(dir, "args")}"`);
      const r = spawnSync("bash", ["-eo", "pipefail", "-c", steps[0]!.run!], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, STATE_STORE: "file", FACTORY_DIR: dir, REVIEW_DIR: dir,
          RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir, GITHUB_REPOSITORY: "synthetic-org/synthetic-repo", FACTORY_LOGINS: "",
        },
      });
      expect(r.status, r.stderr).toBe(0);
      const args = readFileSync(join(dir, "args"), "utf8").split("\n");
      expect(args.filter((a) => a === "--store")).toHaveLength(1);
      expect(args[args.indexOf("--store") + 1]).toBe("issue");
      expect(args).not.toContain("--state-dir");
    });
  }
});
