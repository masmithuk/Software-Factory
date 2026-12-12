// All fixture data is synthetic. No live data.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import {
  buildDigest,
  digestPath,
  isoWeek,
  isoWeekOf,
  loadDigestSources,
  parseWeek,
  renderDigest,
  weekLabel,
  type DigestPaths,
} from "../src/digest.js";

const FIX = join(import.meta.dirname, "fixtures/synthetic/digest");
const paths: DigestPaths = {
  stateDir: join(FIX, "state"),
  usageLog: join(FIX, "usage.jsonl"),
  fingerprints: join(FIX, "fingerprints.jsonl"),
  prevention: join(FIX, "prevention.jsonl"),
  provenanceDir: join(FIX, "provenance"),
};
const W50 = isoWeek(2026, 50);
const demo = async () => buildDigest(await loadDigestSources(paths), W50, DEFAULT_CONFIG);

describe("ISO weeks", () => {
  it("finds week bounds, including years whose week 1 starts in December", () => {
    expect(W50.start.toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(W50.end.toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(weekLabel(isoWeekOf(new Date("2025-12-29T12:00:00Z")))).toBe("2026-W01");
    expect(weekLabel(isoWeekOf(new Date("2027-01-01T00:00:00Z")))).toBe("2026-W53");
  });

  it("parses week text and names the report file", () => {
    expect(parseWeek("2026-W50")?.start).toEqual(W50.start);
    expect(parseWeek("2026-50")?.week).toBe(50);
    expect(parseWeek("2025-W53")).toBeUndefined();
    expect(parseWeek("next week")).toBeUndefined();
    expect(digestPath(isoWeek(2027, 3))).toBe("reports/weekly-2027-03.md");
  });
});

describe("weekly digest for the demo week", () => {
  it("lists only work merged inside the week, with provenance", async () => {
    const d = await demo();
    expect(d.shipped.map((s) => s.work_item)).toEqual(["#21", "#23"]);
    expect(d.shipped[0]).toMatchObject({ tier: "medium", owner: "@demo-frontend-owner" });
  });

  it("splits agent, orchestrator and human actions", async () => {
    const d = await demo();
    expect(d.agentRuns.total).toBe(10);
    expect(d.humanActions.map((h) => h.action)).toEqual([
      "plan approved by @demo-frontend-owner",
      "merged by @demo-frontend-owner",
      "plan approved by @demo-maintainer",
      "resumed by @demo-maintainer (fix rounds keep): scope trimmed, cap is fine for the rest",
      "merged by @demo-maintainer",
    ]);
  });

  it("reports escalations with their outcome", async () => {
    const d = await demo();
    expect(d.escalations.map((e) => [e.work_item, e.reason, e.outcome])).toEqual([
      ["#22", "fix-round-cap", "still blocked"],
      ["#23", "cost-cap", "resumed 2026-12-10"],
    ]);
  });

  it("reports recurrences seen this week and flags the one past the threshold", async () => {
    const d = await demo();
    expect(d.recurrences.map((r) => [r.category, r.this_week, r.total, r.action])).toEqual([
      ["null-handling", 2, 3, "prevention"],
      ["a11y-label", 1, 1, "log"],
    ]);
  });

  it("sums cost for the week only", async () => {
    const d = await demo();
    expect(d.cost).toMatchObject({ runs: 10, capHits: 1, runsWithoutCost: 1, cost_usd: 1.9 });
    expect(d.cost.byWorkItem.map((l) => l.work_item)).toEqual(["#21", "#22", "#23", "#25"]);
  });

  it("lists open risks: blocked, open high risk, recurrence, deferred", async () => {
    const d = await demo();
    expect(d.risks).toHaveLength(4);
    expect(d.risks[0]).toMatch(/^#22 is blocked \(fix-round-cap\)/);
    expect(d.risks[1]).toMatch(/^#25 is high risk and still open/);
    expect(d.risks[2]).toMatch(/^null-handling in demo-app keeps recurring/);
    expect(d.risks[3]).toMatch(/^#21 deferred:/);
  });

  it("renders the committed demo report", async () => {
    await expect(renderDigest(await demo())).toMatchFileSnapshot(join(FIX, "expected/weekly-2026-50.md"));
  });

  it("renders an empty week without failing", () => {
    const d = buildDigest({ workItems: [], usage: [], fingerprints: [], prevention: [], provenance: [] }, W50, DEFAULT_CONFIG);
    const text = renderDigest(d);
    expect(text).toContain("Nothing merged this week.");
    expect(text).toContain("None recorded.");
  });
});
