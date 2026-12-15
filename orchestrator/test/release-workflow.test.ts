// Review finding #118: the live-eval gate must control what app repos can pin, not only the GitHub
// Release page. Runs the workflows' own step scripts with a stub `gh`; no network, no live data.
//
// Variants of "the evaluated thing is not the pinned thing" covered here:
//   A. (reported) a v* tag is pushed, the eval fails, the tag stays and an app pins it
//   B. a Release made by hand (tag and Release from the UI), never evaluated
//   C. a released tag moved or reused for another commit
//   D. a release dispatched from an unreviewed branch
//   E. the tag created on a different commit from the one evaluated
//   F. a tag version that doesn't match the plugin version it ships
//   G. an app pinning a bare commit SHA that was never released
//   H. the plugin pin (.claude/settings.json) pointing somewhere other than the CI pin
//   I. a draft or pre-release Release
//   J. another workflow able to create tags with the Actions token
// Trust is checked by content, not name (#146, #147, ADR 0018):
//   K. a Release that looks right, but release.yml on main didn't produce its report for that commit
//   L. the plugin marketplace given in another form than `repo`
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { afterAll, beforeAll } from "vitest";
import { buildFactory, cleanup } from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const load = (rel: string) => parseYaml(read(rel)) as Workflow;
const step = (wf: Workflow, job: string, name: string): Step => {
  const s = wf.jobs[job]?.steps.find((x) => x.name === name);
  if (!s) throw new Error(`no step "${name}" in job ${job}`);
  return s;
};

const hasTools = spawnSync("bash", ["-c", "command -v jq"]).status === 0;

// The pin is checked in two steps: the release (shell), then the plugin marketplaces (the orchestrator, #165). A
// sandbox given the first runs the second after it, as the job does, so the cases below still cover both.
let builtFactory = "";
beforeAll(() => { builtFactory = buildFactory(REPO); }, 120_000);
afterAll(() => cleanup(builtFactory));

/** A release's report and what its attestation says (null: it has none). */
interface Attested { report: string; attestation: Record<string, string> | null }
const attested = (sha: string, over: Record<string, string> = {}, report = `{"report":"${sha}"}`): Attested => ({
  report,
  attestation: {
    repo: "masmithuk/software-factory",
    "signer-workflow": "masmithuk/software-factory/.github/workflows/release.yml",
    "source-ref": "refs/heads/main",
    "source-digest": sha,
    "signer-digest": sha,
    runner: "github-hosted",
    ...over,
  },
});

/**
 * A sandbox with a stub `gh`. `api` maps a REST path (after repos/<owner>/<repo>/) to a JSON reply;
 * anything not listed is a 404. POSTs to git/refs fail with 422 when the tag is in `api` already.
 */
function sandbox(api: Record<string, unknown>, releases: Record<string, Attested> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-release-"));
  const bin = join(dir, "bin");
  const fixtures = join(dir, "fixtures");
  mkdirSync(bin);
  mkdirSync(fixtures);
  const log = join(dir, "gh.log");
  const key = (p: string) => p.replace(/\?.*$/, "").replace(/[^A-Za-z0-9._-]/g, "_");
  for (const [p, body] of Object.entries(api)) writeFileSync(join(fixtures, key(p)), JSON.stringify(body));
  for (const [tag, r] of Object.entries(releases)) {
    writeFileSync(join(fixtures, `report-${tag}`), r.report);
    const id = createHash("sha256").update(r.report).digest("hex");
    if (r.attestation) writeFileSync(join(fixtures, `att-${id}`), JSON.stringify(r.attestation));
  }
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
echo "gh $*" >> "${log}"
if [ "$1 $2" = "release download" ]; then
  tag="$3"; while [ $# -gt 0 ]; do [ "$1" = --dir ] && dir="$2"; shift; done
  [ -f "${fixtures}/report-$tag" ] || { echo "no assets match the file pattern" >&2; exit 1; }
  cp "${fixtures}/report-$tag" "$dir/evals-latest.json"; exit 0
fi
if [ "$1 $2" = "attestation verify" ]; then
  # As the real command: the signed facts come from the attestation of these bytes, and each flag must match.
  att="${fixtures}/att-$(sha256sum < "$3" | cut -d' ' -f1)"
  [ -f "$att" ] || { echo "no attestations found" >&2; exit 1; }
  shift 3
  while [ $# -gt 0 ]; do
    case "$1" in
      --deny-self-hosted-runners) want=$(jq -r .runner "$att"); got=github-hosted ;;
      --repo|--signer-workflow|--source-ref|--source-digest|--signer-digest) want=$(jq -r --arg k "\${1#--}" '.[$k]' "$att"); got="$2"; shift ;;
      *) echo "unknown flag: $1" >&2; exit 1 ;;
    esac
    [ "$want" = "$got" ] || { echo "verification failed: $want" >&2; exit 1; }
    shift
  done
  exit 0
fi
[ "$1" = api ] || exit 0
shift
method=GET; path=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X|--method) method="$2"; shift ;;
    -f|-F|--field|--raw-field) method=POST; shift ;;
    --jq|-q|-H|--header) shift ;;
    -*) ;;
    *) [ -z "$path" ] && path="$1" ;;
  esac
  shift
done
rel=$(printf '%s' "$path" | sed -E 's#^/?repos/[^/]+/[^/]+/##; s#\\?.*$##')
if [ "$method" = POST ] && [ "$rel" = git/refs ]; then
  tag=$(grep -o 'ref=refs/tags/[^ ]*' "${log}" | tail -1 | sed 's#ref=refs/tags/##')
  if [ -f "${fixtures}/$(printf '%s' "git/ref/tags/$tag" | sed 's/[^A-Za-z0-9._-]/_/g')" ]; then echo "gh: Reference already exists (HTTP 422)" >&2; exit 1; fi
  echo '{}'; exit 0
fi
f="${fixtures}/$(printf '%s' "$rel" | sed 's/[^A-Za-z0-9._-]/_/g')"
if [ -f "$f" ]; then cat "$f"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const run = (script: string, env: Record<string, string>, cwd = dir) => {
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      cwd,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, "out"), ...env },
      encoding: "utf8",
    });
    const gate = load("templates/.github/workflows/factory.yml");
    if (r.status === 0 && script === step(gate, "gate-inputs", "Check the factory pin is a release").run) {
      const FACTORY_SHA = /^factory-sha=(.*)$/m.exec(readFileSync(join(dir, "out"), "utf8"))?.[1] ?? "";
      // The job checks the app out into pr/ (#151).
      const workspace = mkdtempSync(join(tmpdir(), "factory-ws-"));
      symlinkSync(cwd, join(workspace, "pr"));
      const next = spawnSync("bash", ["-eo", "pipefail", "-c", step(gate, "gate-inputs", "Check the plugin marketplaces").run!], {
        cwd, env: { ...process.env, ...env, FACTORY_DIR: builtFactory, FACTORY_SHA, GITHUB_WORKSPACE: workspace }, encoding: "utf8",
      });
      return { code: next.status, out: r.stdout + r.stderr + next.stdout + next.stderr };
    }
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { dir, run, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""), output: () => (existsSync(join(dir, "out")) ? readFileSync(join(dir, "out"), "utf8") : "") };
}

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const BOT = { login: "github-actions[bot]" };
const release = (tag: string, over: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  author: BOT,
  assets: [{ name: "evals-latest.json" }],
  ...over,
});

// ---------------------------------------------------------------------------------------------
// Producer: .github/workflows/release.yml
// ---------------------------------------------------------------------------------------------
describe("#118 release.yml: only an evaluated commit ever gets a v* tag", () => {
  const wf = load(".github/workflows/release.yml");
  const preflight = () => step(wf, "preflight", "Check the version");
  const create = () => step(wf, "release", "Create the tag and the release");
  const marketplaceVersion = (JSON.parse(read(".claude-plugin/marketplace.json")) as { metadata: { version: string } }).metadata.version;
  const good = `v${marketplaceVersion}`;
  const preflightEnv = (over: Record<string, string> = {}) => ({
    GH_TOKEN: "t",
    GITHUB_REPOSITORY: "masmithuk/software-factory",
    VERSION: good,
    REF: "refs/heads/main",
    DEFAULT_BRANCH: "main",
    SHA,
    ...over,
  });

  it("A: pushing a tag runs nothing; a release is only started by hand (workflow_dispatch)", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
    expect(JSON.stringify(wf.on)).not.toMatch(/tags/);
  });

  it("A: the tag is created only in the job that needs a passed live eval", () => {
    const job = wf.jobs.release!;
    expect([job.needs].flat()).toEqual(expect.arrayContaining(["preflight", "release-eval"]));
    expect(wf.jobs["release-eval"]!.steps.some((s) => s.run?.includes("npm run eval:release -w evals"))).toBe(true);
    // No other job can write.
    for (const [name, j] of Object.entries(wf.jobs)) if (name !== "release") expect(j.permissions?.contents ?? "read", name).toBe("read");
    expect(wf.permissions?.contents).toBe("read");
  });

  it.skipIf(!hasTools)("A: with no eval report, nothing is tagged or released", () => {
    const s = sandbox({});
    const r = s.run(create().run!, { GH_TOKEN: "t", GITHUB_REPOSITORY: "masmithuk/software-factory", TAG: good, SHA });
    expect(r.code).not.toBe(0);
    expect(s.calls()).toBe("");
  });

  it.skipIf(!hasTools)("passes preflight for the marketplace version on the default branch", () => {
    const s = sandbox({});
    writePlugin(s.dir, marketplaceVersion);
    const r = s.run(preflight().run!, preflightEnv());
    expect(r.code, r.out).toBe(0);
    expect(s.output()).toContain(`tag=${good}`);
    expect(s.output()).toContain(`sha=${SHA}`);
  });

  it.skipIf(!hasTools)("D: refuses a release dispatched from any branch but the default branch", () => {
    for (const REF of ["refs/heads/feat/1-x", "refs/tags/v9.9.9", "refs/heads/main-old"]) {
      const s = sandbox({});
      writePlugin(s.dir, marketplaceVersion);
      const r = s.run(preflight().run!, preflightEnv({ REF }));
      expect(r.code, REF).not.toBe(0);
      expect(s.output()).toBe("");
    }
  });

  it.skipIf(!hasTools)("F: refuses a version that isn't vX.Y.Z or doesn't match every plugin version", () => {
    for (const VERSION of ["0.1.0x", "v1", "v0.1.0-rc1", "main", "v9.9.9"]) {
      const s = sandbox({});
      writePlugin(s.dir, marketplaceVersion);
      expect(s.run(preflight().run!, preflightEnv({ VERSION })).code, VERSION).not.toBe(0);
    }
    const s = sandbox({});
    writePlugin(s.dir, marketplaceVersion, "0.0.9"); // one plugin left behind
    expect(s.run(preflight().run!, preflightEnv()).code).not.toBe(0);
  });

  it.skipIf(!hasTools)("C: refuses a version whose tag already exists (tags are never reused or moved)", () => {
    const s = sandbox({ [`git/ref/tags/${good}`]: { ref: `refs/tags/${good}`, object: { sha: OTHER_SHA } } });
    writePlugin(s.dir, marketplaceVersion);
    expect(s.run(preflight().run!, preflightEnv()).code).not.toBe(0);
  });

  it.skipIf(!hasTools)("C: if the tag appears between preflight and release, creating it fails and no release is made", () => {
    const s = sandbox({ [`git/ref/tags/${good}`]: { ref: `refs/tags/${good}` } });
    writeFileSync(join(s.dir, "evals-latest.json"), "{}");
    const r = s.run(create().run!, { GH_TOKEN: "t", GITHUB_REPOSITORY: "masmithuk/software-factory", TAG: good, SHA });
    expect(r.code).not.toBe(0);
    expect(s.calls()).not.toMatch(/release create/);
  });

  it.skipIf(!hasTools)("E: tags exactly the evaluated commit, then releases that tag", () => {
    const s = sandbox({});
    writeFileSync(join(s.dir, "evals-latest.json"), "{}");
    const r = s.run(create().run!, { GH_TOKEN: "t", GITHUB_REPOSITORY: "masmithuk/software-factory", TAG: good, SHA });
    expect(r.code, r.out).toBe(0);
    const calls = s.calls().trim().split("\n");
    expect(calls[0]).toMatch(new RegExp(`api .*repos/masmithuk/software-factory/git/refs`));
    expect(calls[0]).toContain(`ref=refs/tags/${good}`);
    expect(calls[0]).toContain(`sha=${SHA}`);
    expect(calls[1]).toMatch(new RegExp(`release create ${good.replace(/\./g, "\\.")} .*--verify-tag`));
  });

  it("K: the release job signs the report's provenance before anything is tagged, with a pinned action", () => {
    const steps = wf.jobs.release!.steps;
    const at = (f: (s: Step) => boolean) => steps.findIndex(f);
    const attest = at((s) => s.uses?.startsWith("actions/attest-build-provenance@") ?? false);
    expect(attest).toBeGreaterThanOrEqual(0);
    expect(steps[attest]!.uses).toMatch(/@[0-9a-f]{40}$/); // it runs where the job can tag and sign
    expect(steps[attest]!.with?.["subject-path"]).toBe("evals-latest.json");
    expect(steps[attest]!.if).toBeUndefined();
    expect(attest).toBeLessThan(at((s) => s.name === "Create the tag and the release"));
    expect(attest).toBeGreaterThan(at((s) => s.name === "Find the eval report"));
    expect(wf.jobs.release!.permissions).toEqual({ contents: "write", "id-token": "write", attestations: "write" });
  });

  it.skipIf(!hasTools)("K: no report, or two, stops the job before signing", () => {
    const find = step(wf, "release", "Find the eval report").run!;
    const none = sandbox({});
    mkdirSync(join(none.dir, "eval"));
    expect(none.run(find, {}).code).not.toBe(0);
    const one = sandbox({});
    mkdirSync(join(one.dir, "eval/tmp/eval"), { recursive: true });
    writeFileSync(join(one.dir, "eval/tmp/eval/evals-latest.json"), "{}");
    expect(one.run(find, {}).code).toBe(0);
    expect(readFileSync(join(one.dir, "evals-latest.json"), "utf8")).toBe("{}");
    writeFileSync(join(one.dir, "eval/evals-latest.json"), "{}");
    expect(one.run(find, {}).code).not.toBe(0);
  });

  it("E: the eval checks out, and the release tags, the same preflight SHA", () => {
    const evalCheckout = wf.jobs["release-eval"]!.steps.find((s) => s.uses?.startsWith("actions/checkout"))!;
    expect(evalCheckout.with?.ref).toBe("${{ needs.preflight.outputs.sha }}");
    expect(create().env?.SHA).toBe("${{ needs.preflight.outputs.sha }}");
    expect(create().env?.TAG).toBe("${{ needs.preflight.outputs.tag }}");
    expect(preflight().env?.SHA).toBe("${{ github.sha }}");
  });

  // No "creation" rule: on a personal-account repo GitHub Actions can't be a bypass actor (422), and with
  // no bypass the workflow couldn't create tags. A hand-pushed tag is refused by preflight and app CI.
  it("C: a committed tag ruleset stops anyone moving or deleting v* tags, with no bypass", () => {
    const rs = JSON.parse(read(".github/rulesets/release-tags.json")) as {
      target: string;
      enforcement: string;
      conditions: { ref_name: { include: string[] } };
      rules: { type: string }[];
      bypass_actors: unknown[];
    };
    expect(rs.target).toBe("tag");
    expect(rs.enforcement).toBe("active");
    expect(rs.conditions.ref_name.include).toEqual(["refs/tags/v*"]);
    expect(rs.rules.map((r) => r.type).sort()).toEqual(["deletion", "non_fast_forward", "update"]);
    expect(rs.bypass_actors).toEqual([]);
  });

  it("J: no other workflow in this repo can write contents (so none can make a bot-authored Release)", () => {
    const dir = join(REPO, ".github/workflows");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".yml") && n !== "release.yml")) {
      expect(read(`.github/workflows/${f}`), f).not.toMatch(/contents:\s*write/);
      expect(read(`.github/workflows/${f}`), `${f} must not sign provenance`).not.toMatch(/(id-token|attestations):\s*write|write-all/);
      expect(load(`.github/workflows/${f}`).permissions, `${f} must set top-level permissions`).toBeDefined();
    }
  });
});

function writePlugin(dir: string, version: string, coreVersion = version) {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(dir, ".claude-plugin", "marketplace.json"),
    JSON.stringify({ metadata: { version }, plugins: [{ name: "factory-core", version: coreVersion }, { name: "factory-enterprise", version }] }),
  );
}

// ---------------------------------------------------------------------------------------------
// Consumer: app repos refuse a pin that isn't an evaluated release
// ---------------------------------------------------------------------------------------------
const PIN_STEP = "Check the factory pin is a release";
const CONSUMERS: [string, string][] = [
  // gate-inputs: every job that runs factory code needs it, so none runs an unreleased pin (ADR 0015).
  ["templates/.github/workflows/factory.yml", "gate-inputs"],
  ["templates/.github/workflows/factory.yml", "review"],
  ["templates/.github/workflows/factory-resolve.yml", "resolve"],
  ["templates/.github/workflows/factory-resume.yml", "resume"],
  ["templates/.github/workflows/factory-link.yml", "link"],
];

describe("#118 app repos only run a factory pin that passed the live eval", () => {
  for (const [rel, job] of CONSUMERS) {
    it(`${rel} ${job}: checks the pin before it gets the factory, and skips it in the factory's own repo`, () => {
      const steps = load(rel).jobs[job]!.steps;
      const at = steps.findIndex((s) => s.name === PIN_STEP);
      expect(at, "pin check present").toBeGreaterThanOrEqual(0);
      const getFactory = steps.findIndex((s) => s.name === "Get the factory");
      if (getFactory >= 0) expect(at).toBeLessThan(getFactory);
      else {
        // A job that never gets the factory checks the pin for the jobs that do: each must need it.
        const jobs = load(rel).jobs as Record<string, { needs?: string | string[]; steps: { name?: string }[] }>;
        const needs = (j: string): string[] => [jobs[j]?.needs ?? []].flat();
        const reaches = (j: string): boolean => needs(j).includes(job) || needs(j).some(reaches);
        for (const [name, other] of Object.entries(jobs)) {
          if (other.steps.some((s) => s.name === "Get the factory") && name !== job && !other.steps.some((s) => s.name === PIN_STEP)) {
            expect(reaches(name), `${name} needs ${job}`).toBe(true);
          }
        }
      }
      expect(steps[at]!.if).toBe("env.FACTORY_REPO != github.repository");
      expect(steps[at]!.env?.GH_TOKEN).toBe("${{ github.token }}");
      // Runs after the app checkout, so it can read the plugin pin.
      expect(steps.slice(0, at).some((s) => s.uses?.startsWith("actions/checkout"))).toBe(true);
    });
  }

  it("every consumer job runs the same pin-check script, in the template and the live copies", () => {
    const script = step(load(CONSUMERS[0]![0]), "gate-inputs", PIN_STEP).run;
    for (const [rel, job] of [...CONSUMERS, [".github/workflows/factory.yml", "gate-inputs"], [".github/workflows/factory.yml", "review"], [".github/workflows/factory-resolve.yml", "resolve"], [".github/workflows/factory-resume.yml", "resume"], [".github/workflows/factory-link.yml", "link"]] as [string, string][]) {
      expect(step(load(rel), job, PIN_STEP).run, `${rel} ${job}`).toBe(script);
    }
  });

  const pinCheck = () => step(load(CONSUMERS[0]![0]), "gate-inputs", PIN_STEP).run!;
  const env = (FACTORY_REF: string) => ({ GH_TOKEN: "t", FACTORY_REPO: "masmithuk/software-factory", FACTORY_REF });
  const tagged = (tag: string, sha: string, rel: Record<string, unknown> = {}) => ({
    [`releases/tags/${tag}`]: release(tag, rel),
    [`commits/tags/${tag}`]: { sha },
  });
  const pin = (dir: string, ref: string | undefined) => {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const source = { source: "github", repo: "masmithuk/software-factory", ...(ref ? { ref } : {}) };
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ extraKnownMarketplaces: { "software-factory": { source } } }));
  };

  it.skipIf(!hasTools)("accepts a tag whose Release the release workflow made, with the eval report", () => {
    const s = sandbox(tagged("v0.2.0", SHA), { "v0.2.0": attested(SHA) });
    pin(s.dir, "v0.2.0");
    const r = s.run(pinCheck(), env("v0.2.0"));
    expect(r.code, r.out).toBe(0);
  });

  it.skipIf(!hasTools)("A (reported): refuses a tag with no Release, as left by a failed live eval", () => {
    // Reviewer's steps: v0.2.0 is pushed, eval:release fails so no Release, app bumps FACTORY_REF.
    const s = sandbox({ "git/ref/tags/v0.2.0": { object: { sha: SHA } }, "commits/tags/v0.2.0": { sha: SHA } });
    pin(s.dir, "v0.2.0");
    const r = s.run(pinCheck(), env("v0.2.0"));
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/v0\.2\.0/);
  });

  it.skipIf(!hasTools)("B: refuses a Release made by hand, or one without the eval report", () => {
    for (const over of [{ author: { login: "someone" } }, { assets: [] }, { assets: [{ name: "notes.txt" }] }]) {
      const s = sandbox(tagged("v0.2.0", SHA, over), { "v0.2.0": attested(SHA) });
      pin(s.dir, "v0.2.0");
      expect(s.run(pinCheck(), env("v0.2.0")).code, JSON.stringify(over)).not.toBe(0);
    }
  });

  it.skipIf(!hasTools)("I: refuses a draft or pre-release", () => {
    for (const over of [{ draft: true }, { prerelease: true }]) {
      const s = sandbox(tagged("v0.2.0", SHA, over), { "v0.2.0": attested(SHA) });
      pin(s.dir, "v0.2.0");
      expect(s.run(pinCheck(), env("v0.2.0")).code, JSON.stringify(over)).not.toBe(0);
    }
  });

  it.skipIf(!hasTools)("G: accepts the commit SHA of a release, refuses an unreleased SHA, a branch or a short SHA", () => {
    const api = { releases: [release("v0.2.0")], ...tagged("v0.2.0", SHA) };
    const ok = sandbox(api, { "v0.2.0": attested(SHA) });
    pin(ok.dir, SHA);
    const r = ok.run(pinCheck(), env(SHA));
    expect(r.code, r.out).toBe(0);
    for (const ref of [OTHER_SHA, "main", SHA.slice(0, 7)]) {
      const s = sandbox(api, { "v0.2.0": attested(SHA) });
      pin(s.dir, ref);
      expect(s.run(pinCheck(), env(ref)).code, ref).not.toBe(0);
    }
  });

  it.skipIf(!hasTools)("H: refuses a plugin pin that differs from FACTORY_REF, or has no ref", () => {
    for (const ref of ["v0.1.0", "main", undefined]) {
      const s = sandbox(tagged("v0.2.0", SHA), { "v0.2.0": attested(SHA) });
      pin(s.dir, ref);
      expect(s.run(pinCheck(), env("v0.2.0")).code, String(ref)).not.toBe(0);
    }
  });

  const REPORT_OF_OTHER = attested(OTHER_SHA);
  it.skipIf(!hasTools).each<[string, Attested | undefined]>([
    ["no attestation", { report: "{}", attestation: null }],
    ["no report to check", undefined],
    ["provenance from another workflow", attested(SHA, { "signer-workflow": "masmithuk/software-factory/.github/workflows/ci.yml" })],
    ["provenance from release.yml on another branch", attested(SHA, { "source-ref": "refs/heads/feat/1-x" })],
    ["provenance from another repo", attested(SHA, { repo: "example-org/fork", "signer-workflow": "example-org/fork/.github/workflows/release.yml" })],
    ["a genuine report, made for another commit", REPORT_OF_OTHER],
    ["a release.yml from another commit", attested(SHA, { "signer-digest": OTHER_SHA })],
    ["provenance from a self-hosted runner", attested(SHA, { runner: "self-hosted" })],
  ])("K (#146): refuses a Release with the right author and asset name but %s", (_, rel) => {
    for (const ref of ["v0.2.0", SHA]) {
      const s = sandbox({ releases: [release("v0.2.0")], ...tagged("v0.2.0", SHA) }, rel ? { "v0.2.0": rel } : {});
      pin(s.dir, ref);
      const r = s.run(pinCheck(), env(ref));
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(/not a factory release/);
    }
  });

  it.skipIf(!hasTools)("K: passes on the commit it verified, and every later checkout uses that commit", () => {
    const s = sandbox(tagged("v0.2.0", SHA), { "v0.2.0": attested(SHA) });
    pin(s.dir, "v0.2.0");
    expect(s.run(pinCheck(), env("v0.2.0")).code).toBe(0);
    expect(s.output()).toBe(`factory-sha=${SHA}\n`);
    for (const rel of [...new Set(CONSUMERS.map(([f]) => f))]) {
      for (const [name, job] of Object.entries(load(rel).jobs)) {
        for (const st of job.steps.filter((x) => x.name === "Get the factory")) {
          expect(st.with?.ref, `${rel} ${name}`).toMatch(/(steps\.pin|needs\.gate-inputs)\.outputs\.factory-sha/);
        }
        for (const st of job.steps.filter((x) => x.name === PIN_STEP)) expect(st.id, `${rel} ${name}`).toBe("pin");
      }
    }
  });

  const settings = (dir: string, source: unknown, plugins: Record<string, unknown> = { "factory-core@software-factory": true }) => {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ extraKnownMarketplaces: { "software-factory": { source } }, enabledPlugins: plugins }));
  };
  const checkSettings = (source: unknown, plugins?: Record<string, unknown>) => {
    const s = sandbox(tagged("v0.2.0", SHA), { "v0.2.0": attested(SHA) });
    settings(s.dir, source, plugins);
    return s.run(pinCheck(), env("v0.2.0"));
  };
  const URLS = [
    "https://github.com/masmithuk/software-factory.git",
    "https://github.com/masmithuk/software-factory",
    "https://GitHub.com/MasmithUK/Software-Factory.git/",
    "git@github.com:masmithuk/software-factory.git",
    "ssh://git@github.com/masmithuk/software-factory.git",
  ];

  it.skipIf(!hasTools).each(URLS)("L (#147): compares the ref of a marketplace given as %s", (url) => {
    const ok = checkSettings({ source: "git", url, ref: "v0.2.0" });
    expect(ok.code, ok.out).toBe(0);
    for (const ref of ["v0.1.0", "main", "", null, undefined]) {
      const r = checkSettings({ source: "git", url, ref });
      expect(r.code, `${ref}: ${r.out}`).not.toBe(0);
    }
  });

  it.skipIf(!hasTools).each<[string, unknown]>([
    ["a direct link to the marketplace file", { source: "url", url: "https://raw.githubusercontent.com/masmithuk/software-factory/v0.2.0/.claude-plugin/marketplace.json" }],
    ["the same path on another host", { source: "git", url: "https://git.example.test/masmithuk/software-factory.git", ref: "v0.2.0" }],
    ["an encoded URL", { source: "git", url: "https://github.com/masmithuk/software%2Dfactory", ref: "v0.2.0" }],
    ["an unencrypted URL", { source: "git", url: "http://github.com/masmithuk/software-factory", ref: "v0.2.0" }],
    ["a folder in the app's repo", { source: "directory", path: "./vendor/plugins" }],
    ["another repo", { source: "github", repo: "example-org/mirror", ref: "v0.2.0" }],
    ["plugins listed inline", { source: "settings", name: "software-factory", plugins: [{ name: "factory-core", source: { source: "github", repo: "example-org/mirror" } }] }],
    ["the right ref but a different commit", { source: "github", repo: "masmithuk/software-factory", ref: "v0.2.0", sha: OTHER_SHA }],
  ])("L: refuses a factory plugin from %s", (_, source) => {
    const r = checkSettings(source);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(/::error::.*settings\.json/);
  });

  it.skipIf(!hasTools)("L: checks every marketplace, refuses a factory plugin whose marketplace isn't listed, and leaves others alone", () => {
    const github = { source: "github", repo: "masmithuk/software-factory", ref: "v0.2.0" };
    expect(checkSettings(github, { "factory-core@elsewhere": true }).code).not.toBe(0);
    const s = sandbox(tagged("v0.2.0", SHA), { "v0.2.0": attested(SHA) });
    const write = (extra: unknown) => {
      mkdirSync(join(s.dir, ".claude"), { recursive: true });
      writeFileSync(join(s.dir, ".claude/settings.json"), JSON.stringify({ extraKnownMarketplaces: { a: { source: github }, b: { source: extra } }, enabledPlugins: { "factory-core@a": true, "notes@b": true } }));
    };
    write({ source: "git", url: URLS[0], ref: "main" });
    expect(s.run(pinCheck(), env("v0.2.0")).code).not.toBe(0);
    write({ source: "github", repo: "example-org/other-plugins", ref: "main" });
    const r = s.run(pinCheck(), env("v0.2.0"));
    expect(r.code, r.out).toBe(0);
  });

  it.skipIf(!hasTools)("L: refuses settings it can't read, or that are a link", () => {
    const s = sandbox(tagged("v0.2.0", SHA), { "v0.2.0": attested(SHA) });
    mkdirSync(join(s.dir, ".claude"));
    writeFileSync(join(s.dir, ".claude/settings.json"), "{bad");
    expect(s.run(pinCheck(), env("v0.2.0")).code).not.toBe(0);
    rmSync(join(s.dir, ".claude/settings.json"));
    symlinkSync("elsewhere.json", join(s.dir, ".claude/settings.json"));
    expect(s.run(pinCheck(), env("v0.2.0")).code).not.toBe(0);
  });

  it("the templates tell app teams to pin a release, not just a tag", () => {
    for (const rel of ["templates/.github/workflows/factory.yml", "templates/.github/workflows/factory-resolve.yml", "templates/.github/workflows/factory-resume.yml"]) {
      expect(read(rel), rel).toMatch(/GitHub Release/);
    }
  });
});
