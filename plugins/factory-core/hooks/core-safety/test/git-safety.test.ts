import { describe, expect, it } from "vitest";
import { gitSafety, splitCommands } from "../src/git-safety.js";

const run = (command: string, branch = "feat/6-core-safety-hooks") =>
  gitSafety({ tool_name: "Bash", cwd: "/repo", tool_input: { command } }, { currentBranch: () => branch }).decision;

describe("splitCommands", () => {
  it("splits on shell operators and keeps quoted words together", () => {
    expect(splitCommands('git add . && git commit -m "a -n b"; git push')).toEqual([
      ["git", "add", "."],
      ["git", "commit", "-m", "a -n b"],
      ["git", "push"],
    ]);
  });
});

describe("gitSafety blocks", () => {
  it.each([
    "git push --force",
    "git push -f origin feat/x",
    "git push --force-with-lease",
    "git push origin +feat/x",
    "git push origin main",
    "git push origin HEAD:main",
    "git push origin feat/x:master",
    "git push origin refs/heads/main",
    "git push origin :feat/x",
    "git push --delete origin feat/x",
    "git push --all",
    "git reset --hard HEAD~1",
    "git clean -fdx",
    "git branch -D feat/x",
    "git branch --delete --force feat/x",
    "git checkout -- .",
    "git restore .",
    "git commit --no-verify -m wip",
    "git commit -nm wip",
    "git filter-branch --tree-filter x",
    "git stash clear",
    "cd sub && git -C .. push --force",
    "FOO=1 git push -f",
    "echo ok; git reset --hard",
  ])("%s", (cmd) => {
    expect(run(cmd)).toBe("block");
  });

  it("blocks commits, rebases and bare pushes while on main", () => {
    expect(run("git commit -m x", "main")).toBe("block");
    expect(run("git rebase origin/main", "main")).toBe("block");
    expect(run("git push", "main")).toBe("block");
    expect(run("git push -u origin HEAD", "main")).toBe("block");
  });
});

describe("gitSafety allows", () => {
  it.each([
    "git status",
    "git add . && git commit -m 'feat: add hooks'",
    "git push -u origin feat/6-core-safety-hooks",
    "git push -u origin HEAD",
    "git push",
    "git branch -d merged-branch",
    "git checkout -b feat/7-tiers",
    "git clean -n",
    "git reset --soft HEAD~1",
    "git log --oneline -5",
    "echo 'git push --force is blocked'",
    "npm test",
  ])("%s", (cmd) => {
    expect(run(cmd)).toBe("allow");
  });

  it("ignores non-Bash tools", () => {
    expect(gitSafety({ tool_name: "Write", tool_input: { content: "git push --force" } }).decision).toBe("allow");
  });
});
