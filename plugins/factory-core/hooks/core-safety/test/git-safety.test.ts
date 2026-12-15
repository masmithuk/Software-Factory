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

  it("ignores tools that run no commands", () => {
    expect(gitSafety({ tool_name: "Write", tool_input: { file_path: "a.md", content: "git push --force" } }).decision).toBe("allow");
  });
});

// #88: the data guard trusts origin's refs, so agents must not be able to move them locally.
describe("gitSafety blocks forging the default-branch refs (#88)", () => {
  it.each([
    "git update-ref refs/remotes/origin/HEAD HEAD",
    "git update-ref refs/remotes/origin/main HEAD",
    "git update-ref refs/heads/feat/x HEAD",
    "git symbolic-ref refs/remotes/origin/HEAD refs/heads/feat/x",
    "git symbolic-ref -d refs/remotes/origin/HEAD",
    "git remote set-head origin feat/x",
    "git remote set-url origin /tmp/evil",
    "git remote add evil /tmp/evil",
    "git remote rename origin old",
    "git config remote.origin.url /tmp/evil",
    "git config --add remote.origin.fetch +refs/heads/x:refs/remotes/origin/main",
    "git config url./tmp/evil.insteadOf https://github.com/",
    "git config include.path /tmp/evil.cfg",
    "git -c remote.origin.url=/tmp/evil fetch origin",
    "git fetch origin feat/x:refs/remotes/origin/main",
    "git fetch origin +feat/x:main",
    "git fetch --refmap=+refs/heads/*:refs/remotes/origin/* origin",
    "git pull origin feat/x:refs/remotes/origin/main",
    "git push . HEAD:refs/remotes/origin/main",
    "git push origin HEAD:refs/remotes/origin/main",
    "git replace abc123 def456",
  ])("%s", (cmd) => {
    expect(run(cmd)).toBe("block");
  });

  it.each([
    "git symbolic-ref HEAD",
    "git symbolic-ref --short refs/remotes/origin/HEAD",
    "git fetch origin",
    "git fetch -q origin main",
    "git pull --rebase origin main",
    "git remote -v",
    "git remote show origin",
    "git config --get remote.origin.url",
    "git config user.name Test",
    "git replace -l",
  ])("still allows %s", (cmd) => {
    expect(run(cmd)).toBe("allow");
  });
});
