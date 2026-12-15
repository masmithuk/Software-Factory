// #116: the cost cap is checked before every model call, not only in the CI reviewer step.
// All fixture data is synthetic. No live data.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import { classifyFailures, type ClassifyRequest } from "../src/fingerprints.js";
import { capGuard } from "../src/usage.js";
import { usageLogFile } from "../src/usage-log.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const cfg = (cap: number): FactoryConfig => ({ ...DEFAULT_CONFIG, caps: { max_tokens_per_task: cap } });

const hookRow = (work_item: string, input: number) =>
  `${JSON.stringify({
    timestamp: "2026-12-14T20:00:00.000Z",
    work_item,
    stage: "other",
    task: "session",
    model: "claude-test",
    tokens: { input, output: 0, cache_read: 0, cache_write: 0 },
    outcome: "ok",
  })}\n`;

const request: ClassifyRequest = {
  work_item: "#116",
  date: "2026-12-14",
  failures: [{ id: "F1", source: "review", text: "Value may be undefined.", paths: ["orchestrator/src/example.ts"] }],
};

describe("classifyFailures checks the cap before calling the model (#116)", () => {
  let dir: string;
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dispatch-cap-"));
    dir = join(base, "repo");
    await mkdir(dir);
    await mkdir(join(base, "home"));
    vi.stubEnv("HOME", join(base, "home")); // the usage log lives in the home folder (#142)
    await mkdir(dirname(usageLogFile(dir)), { recursive: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  it("variant: refuses over the cap without calling the runner, and returns the cost-cap event", async () => {
    await writeFile(usageLogFile(dir), hookRow("#116", 150_000) + hookRow("#116", 60_000));
    let called = false;
    const r = await classifyFailures(request, async () => {
      called = true;
      return {};
    }, capGuard(dir, cfg(200_000)));
    expect(called).toBe(false);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.event).toEqual({ type: "guard_tripped", guard: "cost-cap", detail: "#116 used 210000 tokens; cap is 200000 (caps.max_tokens_per_task)" });
  });

  it("variant: refuses when the log can't be read (fails closed)", async () => {
    await writeFile(usageLogFile(dir), "{not json\n");
    let called = false;
    const r = await classifyFailures(request, async () => {
      called = true;
      return {};
    }, capGuard(dir, cfg(200_000)));
    expect(called).toBe(false);
    expect(!r.ok && r.event?.type).toBe("guard_tripped");
  });

  it("calls the runner under the cap", async () => {
    await writeFile(usageLogFile(dir), hookRow("#116", 1_000) + hookRow("#7", 900_000));
    let called = false;
    await classifyFailures(request, async () => {
      called = true;
      return {};
    }, capGuard(dir, cfg(200_000)));
    expect(called).toBe(true);
  });
});

// Every skill or agent document that dispatches a model, or is itself a model run for a work
// item, starts with the cap check (like the #83 untrusted-input rule tests). The PreToolUse
// cost-cap hook enforces it for subagents; this keeps the written procedure in step.
describe("skills run `usage check` before dispatching a model (#116)", () => {
  const CHECK = /node orchestrator\/dist\/src\/bin\/usage\.js check --task/;
  const skillsDir = join(REPO, "plugins/factory-core/skills");
  const skills = readdirSync(skillsDir)
    .map((name) => join("plugins/factory-core/skills", name, "SKILL.md"))
    .filter((rel) => existsSync(join(REPO, rel)));
  const doc = (rel: string) => readFileSync(join(REPO, rel), "utf8");

  /** A skill dispatches a model if it briefs a subagent or runs the classifier. */
  const dispatches = (text: string) => /\bsubagent\b/i.test(text) || /classifyFailures|classifier/.test(text);
  const MUST = [
    "plugins/factory-core/skills/review/SKILL.md",
    "plugins/factory-core/skills/fix/SKILL.md",
    "plugins/factory-core/skills/knowledge-curator/SKILL.md",
  ];

  it("finds the skills the review named", () => {
    for (const rel of MUST) expect(skills).toContain(rel);
  });

  it.each([...new Set([...MUST, ...skills.filter((rel) => dispatches(doc(rel)))])])("%s checks the cap first and stops on a refusal", (rel) => {
    const text = doc(rel);
    const steps = text.slice(text.indexOf("## Steps"));
    expect(steps).toMatch(CHECK);
    // Step 0, before any other step.
    expect(steps.search(CHECK)).toBeLessThan(steps.search(/^1\. /m));
    expect(steps).toMatch(/non-zero|exits? 1/i);
    expect(steps).toMatch(/send (its|the) (`guard_tripped` )?event to the orchestrator and stop/i);
  });

  it("the review and fix skills check again right before briefing the subagent", () => {
    for (const rel of ["plugins/factory-core/skills/review/SKILL.md", "plugins/factory-core/skills/fix/SKILL.md"]) {
      const text = doc(rel);
      const brief = text.search(/\*\*Brief the `(reviewer|fixer)` subagent/);
      expect(brief, rel).toBeGreaterThan(-1);
      const line = text.slice(brief, text.indexOf("\n", brief));
      expect(line, rel).toMatch(/cap/i);
    }
  });
});
