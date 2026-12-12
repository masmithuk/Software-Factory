import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readTranscriptUsage } from "../src/transcript.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

describe("readTranscriptUsage", () => {
  it("sums usage per model, merging lines of the same message and skipping sidechain and synthetic events", () => {
    const u = readTranscriptUsage(fixture("session.jsonl"));
    expect(u.byModel).toEqual([
      { model: "claude-sonnet-test", input: 120, output: 50, cache_read: 2100, cache_write: 50 },
      { model: "claude-haiku-test", input: 7, output: 3, cache_read: 0, cache_write: 0 },
    ]);
    expect(u.ids).toEqual(["msg_1", "msg_2", "msg_3"]);
    expect(u.unreadable).toBe(0);
  });

  it("counts sidechain events when asked (a subagent's own transcript)", () => {
    const u = readTranscriptUsage(fixture("session.jsonl"), { includeSidechain: true });
    expect(u.byModel[0]).toMatchObject({ input: 1119, output: 1049 });
  });

  it("skips messages already recorded", () => {
    const u = readTranscriptUsage(fixture("session.jsonl"), { skipIds: new Set(["msg_1", "msg_3"]) });
    expect(u.byModel).toEqual([{ model: "claude-sonnet-test", input: 20, output: 10, cache_read: 1100, cache_write: 0 }]);
    expect(u.ids).toEqual(["msg_2"]);
  });

  it("reports assistant messages without usage as unreadable", () => {
    const u = readTranscriptUsage(fixture("no-usage.jsonl"));
    expect(u).toEqual({ byModel: [], ids: ["msg_1"], unreadable: 1 });
  });

  it("treats negative, fractional or missing token counts as unreadable", () => {
    const line = (id: string, usage: unknown) => JSON.stringify({ type: "assistant", message: { id, model: "m", usage } });
    const text = [line("a", { input_tokens: -1, output_tokens: 1 }), line("b", { input_tokens: 1.5, output_tokens: 1 }), line("c", { output_tokens: 1 })].join("\n");
    expect(readTranscriptUsage(text).unreadable).toBe(3);
  });

  it("ignores torn or non-JSON lines", () => {
    const good = JSON.stringify({ type: "assistant", message: { id: "a", model: "m", usage: { input_tokens: 1, output_tokens: 2 } } });
    expect(readTranscriptUsage(`not json\n${good}\n{"type":"assis`).byModel).toEqual([{ model: "m", input: 1, output: 2, cache_read: 0, cache_write: 0 }]);
  });
});
