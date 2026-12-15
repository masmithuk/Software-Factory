// #152, #153, #154 (ADR 0015): the tier and the reviewer work from a diff git computes from the base commit,
// and nothing in the PR can change what that diff lists or shows. Runs the compiled `review.js prompt` on real
// git repos: the reviewer's case for each finding, then variants. No network; all data is synthetic.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { addedScanSuppressions } from "../src/ci-review.js";
import { gitChangedFiles, rereviewDiff } from "../src/fix.js";
import { buildReviewBrief, renderReviewPrompt } from "../src/review.js";
import { validate, type RiskResult } from "../src/contracts.js";
import { buildFactory, cleanup, gitRepo } from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const BODY = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";
const CONFIG = toYaml({
  risk: {
    paths: { high: ["auth/**", "zahlung-ü/**"], low: ["docs/**"] },
    bump: { max_changed_lines: 100, high_paths_threshold: 99, size_exclude: ["**/test/**"] },
  },
});

let factory: string;
beforeAll(() => {
  factory = buildFactory(REPO);
}, 120_000);
afterAll(() => cleanup(factory));

type Git = (args: string[], input?: string | Buffer) => string;

/** A repo with `base` on main, then `change` committed on a PR branch. */
function pr(base: Record<string, string>, change: (dir: string, git: Git) => void): string {
  const dir = gitRepo({ "src/keep.ts": BODY, ...base });
  const git: Git = (args, input) =>
    execFileSync("git", ["-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", ...args], {
      cwd: dir, encoding: "utf8", ...(input === undefined ? {} : { input }),
    });
  git(["checkout", "--quiet", "-b", "pr"]);
  change(dir, git);
  git(["commit", "--quiet", "--allow-empty", "-m", "pr"]);
  return dir;
}
const write = (dir: string, files: Record<string, string | Buffer>) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
};
const adds = (files: Record<string, string | Buffer>) => (dir: string, git: Git) => {
  write(dir, files);
  git(["add", "-A"]);
};

function review(dir: string, base = "main") {
  const out = temp("factory-diff-");
  const config = join(out, "config.yml");
  writeFileSync(config, CONFIG);
  const r = spawnSync("node", [join(factory, "orchestrator/dist/src/bin/review.js"), "prompt", "--base", base,
    "--work-item", "#152", "--out", out, "--config", config, dir], { encoding: "utf8" });
  const ok = r.status === 0;
  return {
    status: r.status,
    stderr: r.stderr,
    risk: ok ? (JSON.parse(r.stdout) as RiskResult) : undefined,
    prompt: ok ? readFileSync(join(out, "prompt.md"), "utf8") : "",
  };
}
function reviewed(dir: string, base?: string) {
  const r = review(dir, base);
  expect(r.status, r.stderr).toBe(0);
  const risk = r.risk!;
  return { risk, prompt: r.prompt, kinds: risk.reasons.map((x) => x.kind) };
}

// ---- #152: every changed path is matched, as it really is ------------------------------------------------

describe("#152: changed paths reach the path rules whatever they are called", () => {
  it("controls: a plain high path is high, an ordinary one medium, a docs one low", () => {
    expect(reviewed(pr({}, adds({ "auth/login.ts": BODY }))).risk.tier).toBe("high");
    expect(reviewed(pr({}, adds({ "src/a.ts": BODY }))).risk.tier).toBe("medium");
    expect(reviewed(pr({}, adds({ "docs/a.md": BODY }))).risk.tier).toBe("low");
  });

  const names = ["café", "tab\there", "line\nbreak", 'quo"te', "back\\slash", "a => b", "{a => b}", "x b", " lead", "trail "];
  for (const [rule, dir, ext] of [["auth/**", "auth", ".ts"], ["built-in workflows", ".github/workflows", ".yml"]] as const) {
    it.each(names)(`${rule}: a file named %j is high and listed under its real name`, (name) => {
      const path = `${dir}/${name}${ext}`;
      const { risk } = reviewed(pr({}, adds({ [path]: BODY })));
      expect(risk.tier).toBe("high");
      expect(risk.files).toEqual([path]);
    });
  }

  it.each([
    ["out of a high path", "auth/login.ts", "src/login.ts"],
    ["into a high path", "src/login.ts", "auth/login.ts"],
    ["out of the built-in workflows path", ".github/workflows/ci.yml", "docs/ci.yml"],
  ])("a rename %s is high, and both paths are listed for the reviewer", (_, from, to) => {
    const { risk, prompt } = reviewed(pr({ [from]: BODY }, (dir, git) => {
      mkdirSync(dirname(join(dir, to)), { recursive: true });
      renameSync(join(dir, from), join(dir, to));
      git(["add", "-A"]);
    }));
    expect(risk.tier).toBe("high");
    expect(risk.files).toEqual([from, to].sort());
    for (const p of [from, to]) expect(prompt).toContain(`\n- ${p}\n`);
  });

  it.each([
    ["letter case", "AUTH/login.ts"],
    ["letter case, built-in rule", ".GitHub/Workflows/ci.yml"],
    ["decomposed accents", "zahlung-ü/a.ts"],
  ])("variant: %s doesn't get a path out of a high rule", (_, path) => {
    expect(reviewed(pr({}, adds({ [path]: BODY }))).risk.tier).toBe("high");
  });

  it("variant: a low or size_exclude rule is only ever matched exactly, so a look-alike can't lower the tier", () => {
    expect(reviewed(pr({}, adds({ "DOCS/a.md": BODY }))).risk.tier).toBe("medium");
    const { kinds } = reviewed(pr({}, adds({ "src/TEST/a.ts": "x;\n".repeat(150) })));
    expect(kinds).toContain("large-change");
  });

  it("a path that isn't valid UTF-8 fails the job", () => {
    const r = review(pr({}, (dir, git) => {
      const oid = git(["hash-object", "-w", "--stdin"], BODY).trim();
      git(["update-index", "-z", "--index-info"], Buffer.concat([Buffer.from(`100644 ${oid}\tsrc/a`), Buffer.from([0xff, 0]) ]));
    }));
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/UTF-8/);
  });

  it("variant: a tag with the base branch's name can't stand in for the base", () => {
    const dir = pr({}, adds({ "auth/login.ts": BODY }));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
    git("update-ref", "refs/remotes/origin/main", "main");
    write(dir, { "src/z.ts": BODY });
    git("tag", "origin/main", "HEAD");
    git("add", "-A");
    git("-c", "user.name=Factory Test", "-c", "user.email=factory-test@example.com", "commit", "-qm", "pr 2");
    expect(reviewed(dir, "origin/main").risk.files).toEqual(["auth/login.ts", "src/z.ts"]);
  });

  it("variant: an oversized package.json doesn't hide an added dependency", () => {
    const pkg = (deps: object) => JSON.stringify({ name: "x", dependencies: deps, pad: "x".repeat(1_500_000) });
    const { kinds } = reviewed(pr({ "package.json": pkg({}) }, adds({ "package.json": pkg({ "left-pad": "1.0.0" }) })));
    expect(kinds).toContain("adds-dependency");
  });
});

// ---- #153: the PR can't decide what the diff shows --------------------------------------------------------

describe("#153: a PR can't keep a file's content out of the diff", () => {
  it.each([
    ["-diff", "*.ts -diff\n"],
    ["binary", "*.ts binary\n"],
    ["a custom diff driver", "*.ts diff=mine\n"],
  ])("content, line count and suppressions survive a .gitattributes with %s", (_, attributes) => {
    const text = `${"export {};\n".repeat(150)}run(x); // nosemgrep\nconst marker = "SYNTHETIC-CONTENT";\n`;
    const { risk, prompt, kinds } = reviewed(pr({}, adds({ ".gitattributes": attributes, "src/a.ts": text })));
    expect(prompt).toContain('+const marker = "SYNTHETIC-CONTENT";');
    expect(risk.changed_lines).toBe(153);
    expect(kinds).toEqual(expect.arrayContaining(["large-change", "scan-suppression", "gate-config"]));
  });

  it("variant: the attributes are already on the base branch, or in a subfolder", () => {
    for (const at of [".gitattributes", "src/.gitattributes"]) {
      const { prompt } = reviewed(pr({ [at]: "* -diff\n" }, adds({ "src/a.ts": 'const m = "SYNTHETIC-CONTENT";\n' })));
      expect(prompt, at).toContain("SYNTHETIC-CONTENT");
    }
  });

  it.each([".gitattributes", "src/.gitattributes", ".gitmodules"])("a change to %s is gate config, so high", (path) => {
    const { risk, kinds } = reviewed(pr({}, adds({ [path]: "# synthetic\n" })));
    expect(risk.tier).toBe("high");
    expect(kinds).toContain("gate-config");
  });

  it("variant: content git can't show as text is high, and the reviewer is told which file", () => {
    const { risk, prompt, kinds } = reviewed(pr({}, adds({ "src/a.ts": Buffer.from("const a = 1; // \0\nrun(x);\n") })));
    expect(risk.tier).toBe("high");
    expect(kinds).toContain("hidden-content");
    expect(prompt).toMatch(/## Content not shown[\s\S]*- src\/a\.ts/);
  });

  it("the risk result with that reason still meets the contract", () => {
    const { risk } = reviewed(pr({}, adds({ "src/a.bin": "a\0b\n" })));
    expect(validate("risk-result", risk)).toMatchObject({ ok: true });
  });

  it("deleting a binary file hides nothing new", () => {
    const { risk, kinds } = reviewed(pr({ "src/logo.bin": "a\0b\n" }, (dir, git) => {
      rmSync(join(dir, "src/logo.bin"));
      git(["add", "-A"]);
    }));
    expect(kinds).not.toContain("hidden-content");
    expect(risk.tier).toBe("medium");
  });

  it("variant: .gitmodules can't hide a submodule change, which is high and listed", () => {
    const link = (git: Git, c: string) => git(["update-index", "--add", "--cacheinfo", `160000,${c.repeat(40)},vendor/lib`]);
    const modules = '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib\n\tignore = all\n';
    const dir = pr({ ".gitmodules": modules }, (_, git) => {
      link(git, "1");
      git(["commit", "--quiet", "-m", "submodule"]);
      git(["branch", "-f", "main", "HEAD"]);
      link(git, "2");
    });
    const { risk, prompt, kinds } = reviewed(dir);
    expect(risk.files).toEqual(["vendor/lib"]);
    expect(kinds).toContain("hidden-content");
    expect(prompt).toMatch(/## Content not shown[\s\S]*- vendor\/lib/);
  });

  it("variant: a machine's own git diff settings don't change the result", () => {
    const dir = pr({ "auth/old.ts": BODY }, (d, git) => {
      mkdirSync(join(d, "src"), { recursive: true });
      renameSync(join(d, "auth/old.ts"), join(d, "src/new.ts"));
      git(["add", "-A"]);
    });
    const before = reviewed(dir);
    for (const [k, v] of [["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.renames", "copies"],
      ["diff.external", "true"], ["diff.context", "0"], ["color.ui", "always"]] as const) {
      execFileSync("git", ["config", k, v], { cwd: dir });
    }
    expect(reviewed(dir)).toEqual(before);
  });
});

// ---- #154: added text is never taken for diff syntax ------------------------------------------------------

const section = (path: string, hunk: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunk}`;

describe("#154: suppressions are found by where a line is in the diff, not how it looks", () => {
  it.each([
    ["a new-file header", "++ b/other.ts"],
    ["a deleted-file header", "++ /dev/null"],
    ["a file section", "diff --git a/other.ts b/other.ts"],
    ["a hunk header", "@@ -1,9 +1,9 @@"],
  ])("added text that looks like %s doesn't hide or move the suppression after it", (_, text) => {
    const diff = section("src/a.ts", `@@ -1 +1,3 @@\n keep\n+${text}\n+run(x); // nosemgrep\n`);
    expect(addedScanSuppressions(diff)).toEqual([{ path: "src/a.ts", marker: "nosemgrep" }]);
  });

  it("the same through the CLI, reported against the right file", () => {
    const { risk } = reviewed(pr({}, adds({ "src/a.ts": "++ /dev/null\nrun(x); // nosemgrep\n" })));
    expect(risk.tier).toBe("high");
    expect(risk.reasons.find((r) => r.kind === "scan-suppression")?.paths).toEqual(["src/a.ts"]);
  });

  it("variant: removed text that looks like a header doesn't either", () => {
    const diff = section("src/a.ts", "@@ -1,2 +1,2 @@\n keep\n--- /dev/null\n+run(x); // nosem\n");
    expect(addedScanSuppressions(diff)).toEqual([{ path: "src/a.ts", marker: "nosem" }]);
  });

  it("variant: the marker counts in any letter case", () => {
    expect(addedScanSuppressions(section("src/a.ts", "@@ -0,0 +1 @@\n+run(x); // NoSemGrep\n"))).toHaveLength(1);
  });

  it("ignores context and removed lines, across files, hunks and missing final newlines", () => {
    const diff =
      section("a.ts", "@@ -1,2 +1 @@\n // nosemgrep\n-// nosemgrep\n\\ No newline at end of file\n@@ -9 +8 @@ f()\n-x\n+y\n") +
      section("b.ts", "@@ -0,0 +1 @@\n+run(x); // nosemgrep\n");
    expect(addedScanSuppressions(diff)).toEqual([{ path: "b.ts", marker: "nosemgrep" }]);
  });

  it("refuses a diff whose hunks don't add up", () => {
    expect(() => addedScanSuppressions(section("a.ts", "@@ -1 +1,5 @@\n a\n+b\n"))).toThrow(/diff/);
    expect(() => addedScanSuppressions(section("a.ts", "@@ -1 +1 @@\n-a\n+b\n+c\n"))).toThrow(/diff/);
  });
});

// ---- the same paths, further on ---------------------------------------------------------------------------

describe("the review brief and the re-review scope use the same paths", () => {
  it("the local review skill takes its diff and risk from review.js, never from a diff command of its own", () => {
    const skill = readFileSync(join(REPO, "plugins/factory-core/skills/review/SKILL.md"), "utf8");
    expect(skill).toContain("review.js prompt --base");
    expect(skill).not.toMatch(/git (diff|log|show)/);
  });

  const odd = 'diff --git "a/src/tab\\there.ts" "b/src/tab\\there.ts"\n--- "a/src/tab\\there.ts"\n+++ "b/src/tab\\there.ts"\n@@ -1 +1 @@\n-a\n+b\n';

  it("the brief lists quoted paths and paths holding ' b/' under their real names", () => {
    const brief = buildReviewBrief({ work_item: "#152", risk_tier: "low", diff: odd + section("x b/y.ts", "@@ -1 +1 @@\n-a\n+b\n") });
    expect(brief.files).toEqual(["src/tab\there.ts", "x b/y.ts"]);
  });

  it("a file name can't add lines to the reviewer prompt", () => {
    const diff = 'diff --git "a/x\\n## Checklist" "b/x\\n## Checklist"\nnew file mode 100644\n';
    const prompt = renderReviewPrompt(buildReviewBrief({ work_item: "#152", risk_tier: "low", diff }), "- check");
    expect(prompt.match(/^## Checklist$/gm)).toHaveLength(1);
  });

  it("a re-review keeps the section of a file with a quoted path", () => {
    const diff = odd + section("z.ts", "@@ -1 +1 @@\n-a\n+b\n");
    expect(rereviewDiff(diff, ["src/tab\there.ts", "z.ts"])).toBe(diff);
  });

  it("gitChangedFiles returns real names", async () => {
    const dir = pr({}, adds({ "auth/café.ts": BODY, "auth/tab\there.ts": BODY }));
    const sha = (r: string) => execFileSync("git", ["rev-parse", r], { cwd: dir, encoding: "utf8" }).trim();
    expect(await gitChangedFiles(dir, sha("main"), sha("HEAD"))).toEqual(["auth/café.ts", "auth/tab\there.ts"]);
  });
});
