// All fixture data is synthetic. No live data.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseCheckArgs, parseRecordArgs } from "../src/usage-args.js";
import { recordUsage } from "../src/usage.js";

const NOW = new Date("2026-12-11T12:00:00Z");
const BASE = ["--task", "#18", "--stage", "checks", "--model", "none", "--input", "0", "--output", "0", "--outcome", "ok"];

describe("parseRecordArgs", () => {
  it("builds an entry: --task is the work item, the task name defaults to the stage", () => {
    const r = parseRecordArgs([...BASE, "/repo"], NOW);
    expect(r).toEqual({
      ok: true,
      repoRoot: "/repo",
      entry: {
        timestamp: "2026-12-11T12:00:00.000Z",
        work_item: "#18",
        stage: "checks",
        task: "checks",
        model: "none",
        tokens: { input: 0, output: 0 },
        outcome: "ok",
      },
    });
  });

  it("takes the optional fields", () => {
    const r = parseRecordArgs(
      [...BASE, "--name", "lint+types", "--cache-read", "5", "--cache-write", "6", "--context", "a.md, b.md", "--cost-usd", "0.5"],
      NOW,
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.entry).toMatchObject({
      task: "lint+types",
      tokens: { input: 0, output: 0, cache_read: 5, cache_write: 6 },
      context_loaded: ["a.md", "b.md"],
      cost_usd: 0.5,
    });
  });

  it("names every missing required flag", () => {
    expect(parseRecordArgs(["--task", "#18"])).toEqual({
      ok: false,
      error: "missing --stage, --model, --input, --output, --outcome",
    });
  });

  it("rejects non-integer token counts and unknown flags", () => {
    expect(parseRecordArgs([...BASE, "--input", "1.5"])).toMatchObject({ ok: false, error: "--input must be a whole number" });
    expect(parseRecordArgs([...BASE, "--bogus", "x"])).toMatchObject({ ok: false });
  });

  it("leaves contract checks to recordUsage, so CLI and library share one check", async () => {
    const r = parseRecordArgs(["--task", "18", "--stage", "nope", "--model", "m", "--input", "1", "--output", "1", "--outcome", "ok"]);
    if (!r.ok) throw new Error(r.error);
    const dir = await mkdtemp(join(tmpdir(), "usage-args-"));
    try {
      await expect(recordUsage(join(dir, "usage.jsonl"), r.entry, DEFAULT_CONFIG)).rejects.toThrow(/invalid usage entry/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseCheckArgs (#71)", () => {
  it("takes the work item and an optional repo root", () => {
    expect(parseCheckArgs(["--task", "#71", "/repo"])).toEqual({ ok: true, work_item: "#71", repoRoot: "/repo" });
    expect(parseCheckArgs(["--task", "#71"])).toEqual({ ok: true, work_item: "#71" });
  });

  it("rejects a missing or malformed work item", () => {
    expect(parseCheckArgs([]).ok).toBe(false);
    expect(parseCheckArgs(["--task", "71"]).ok).toBe(false);
    expect(parseCheckArgs(["--task", "#71", "a", "b"]).ok).toBe(false);
  });
});
