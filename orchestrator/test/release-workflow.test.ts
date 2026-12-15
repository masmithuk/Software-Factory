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
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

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

/**
 * A sandbox with a stub `gh`. `api` maps a REST path (after repos/<owner>/<repo>/) to a JSON reply;
 * anything not listed is a 404. POSTs to git/refs fail with 422 when the tag is in `api` already.
 */
function sandbox(api: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "factory-release-"));
  const bin = join(dir, "bin");
  const fixtures = join(dir, "fixtures");
  mkdirSync(bin);
  mkdirSync(fixtures);
  const log = join(dir, "gh.log");
  const key = (p: string) => p.replace(/\?.*$/, "").replace(/[^A-Za-z0-9._-]/g, "_");
  for (const [p, body] of Object.entries(api)) writeFileSync(join(fixtures, key(p)), JSON.stringify(body));
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
echo "gh $*" >> "${log}"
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
    mkdirSync(join(s.dir, "eval"));
    writeFileSync(join(s.dir, "eval", "evals-latest.json"), "{}");
    const r = s.run(create().run!, { GH_TOKEN: "t", GITHUB_REPOSITORY: "masmithuk/software-factory", TAG: good, SHA });
    expect(r.code).not.toBe(0);
    expect(s.calls()).not.toMatch(/release create/);
  });

  it.skipIf(!hasTools)("E: tags exactly the evaluated commit, then releases that tag", () => {
    const s = sandbox({});
    mkdirSync(join(s.dir, "eval"));
    writeFileSync(join(s.dir, "eval", "evals-latest.json"), "{}");
    const r = s.run(create().run!, { GH_TOKEN: "t", GITHUB_REPOSITORY: "masmithuk/software-factory", TAG: good, SHA });
    expect(r.code, r.out).toBe(0);
    const calls = s.calls().trim().split("\n");
    expect(calls[0]).toMatch(new RegExp(`api .*repos/masmithuk/software-factory/git/refs`));
    expect(calls[0]).toContain(`ref=refs/tags/${good}`);
    expect(calls[0]).toContain(`sha=${SHA}`);
    expect(calls[1]).toMatch(new RegExp(`release create ${good.replace(/\./g, "\\.")} .*--verify-tag`));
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
    for (const [rel, job] of [...CONSUMERS, [".github/workflows/factory.yml", "gate-inputs"], [".github/workflows/factory.yml", "review"], [".github/workflows/factory-resolve.yml", "resolve"], [".github/workflows/factory-resume.yml", "resume"]] as [string, string][]) {
      expect(step(load(rel), job, PIN_STEP).run, `${rel} ${job}`).toBe(script);
    }
  });

  const pinCheck = () => step(load(CONSUMERS[0]![0]), "gate-inputs", PIN_STEP).run!;
  const env = (FACTORY_REF: string) => ({ GH_TOKEN: "t", FACTORY_REPO: "masmithuk/software-factory", FACTORY_REF });
  const tagged = (tag: string, sha: string, rel: Record<string, unknown> = {}) => ({
    [`releases/tags/${tag}`]: release(tag, rel),
    [`commits/${tag}`]: { sha },
  });
  const pin = (dir: string, ref: string | undefined) => {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const source = { source: "github", repo: "masmithuk/software-factory", ...(ref ? { ref } : {}) };
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ extraKnownMarketplaces: { "software-factory": { source } } }));
  };

  it.skipIf(!hasTools)("accepts a tag whose Release the release workflow made, with the eval report", () => {
    const s = sandbox(tagged("v0.2.0", SHA));
    pin(s.dir, "v0.2.0");
    const r = s.run(pinCheck(), env("v0.2.0"));
    expect(r.code, r.out).toBe(0);
  });

  it.skipIf(!hasTools)("A (reported): refuses a tag with no Release, as left by a failed live eval", () => {
    // Reviewer's steps: v0.2.0 is pushed, eval:release fails so no Release, app bumps FACTORY_REF.
    const s = sandbox({ "git/ref/tags/v0.2.0": { object: { sha: SHA } }, "commits/v0.2.0": { sha: SHA } });
    pin(s.dir, "v0.2.0");
    const r = s.run(pinCheck(), env("v0.2.0"));
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/v0\.2\.0/);
  });

  it.skipIf(!hasTools)("B: refuses a Release made by hand, or one without the eval report", () => {
    for (const over of [{ author: { login: "someone" } }, { assets: [] }, { assets: [{ name: "notes.txt" }] }]) {
      const s = sandbox(tagged("v0.2.0", SHA, over));
      pin(s.dir, "v0.2.0");
      expect(s.run(pinCheck(), env("v0.2.0")).code, JSON.stringify(over)).not.toBe(0);
    }
  });

  it.skipIf(!hasTools)("I: refuses a draft or pre-release", () => {
    for (const over of [{ draft: true }, { prerelease: true }]) {
      const s = sandbox(tagged("v0.2.0", SHA, over));
      pin(s.dir, "v0.2.0");
      expect(s.run(pinCheck(), env("v0.2.0")).code, JSON.stringify(over)).not.toBe(0);
    }
  });

  it.skipIf(!hasTools)("G: accepts the commit SHA of a release, refuses an unreleased SHA, a branch or a short SHA", () => {
    const api = { releases: [release("v0.2.0")], ...tagged("v0.2.0", SHA) };
    const ok = sandbox(api);
    pin(ok.dir, SHA);
    const r = ok.run(pinCheck(), env(SHA));
    expect(r.code, r.out).toBe(0);
    for (const ref of [OTHER_SHA, "main", SHA.slice(0, 7)]) {
      const s = sandbox(api);
      pin(s.dir, ref);
      expect(s.run(pinCheck(), env(ref)).code, ref).not.toBe(0);
    }
  });

  it.skipIf(!hasTools)("H: refuses a plugin pin that differs from FACTORY_REF, or has no ref", () => {
    for (const ref of ["v0.1.0", "main", undefined]) {
      const s = sandbox(tagged("v0.2.0", SHA));
      pin(s.dir, ref);
      expect(s.run(pinCheck(), env("v0.2.0")).code, String(ref)).not.toBe(0);
    }
  });

  it("the templates tell app teams to pin a release, not just a tag", () => {
    for (const rel of ["templates/.github/workflows/factory.yml", "templates/.github/workflows/factory-resolve.yml", "templates/.github/workflows/factory-resume.yml"]) {
      expect(read(rel), rel).toMatch(/GitHub Release/);
    }
  });
});
