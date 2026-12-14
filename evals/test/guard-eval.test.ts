import { describe, expect, it } from "vitest";
import samplesFile from "../data-samples.json" with { type: "json" };
import { runGuardEval, validateSamples, type SamplesFile } from "../src/guard-eval.js";

const file = samplesFile as SamplesFile;

describe("planted data samples", () => {
  it("is a valid samples file", () => {
    expect(validateSamples(file)).toEqual([]);
  });

  it("covers every planted kind the guard detects, through every route", () => {
    const planted = file.samples.filter((s) => s.expect === "block");
    expect(planted.length).toBeGreaterThanOrEqual(20);
    expect(new Set(planted.map((s) => s.via))).toEqual(new Set(["read", "write", "edit", "bash", "output", "media", "large"]));
  });

  it("plants case, spacing and embedding variants, not just one canonical format per kind (#84)", () => {
    const planted = file.samples.filter((s) => s.expect === "block");
    const has = (kind: string, variant: string): boolean =>
      planted.some((s) => s.kind === kind && (s.variants ?? []).includes(variant as never));
    // Kinds whose real values are letters as well as digits: case must not matter.
    for (const kind of ["ni-number", "uk-postcode", "vehicle-reg", "iban", "driving-licence"]) {
      expect({ kind, lower: has(kind, "lower"), mixed: has(kind, "mixed") }).toEqual({ kind, lower: true, mixed: true });
    }
    for (const variant of ["unspaced", "csv", "json", "url"]) {
      expect(planted.some((s) => (s.variants ?? []).includes(variant as never)), variant).toBe(true);
    }
  });

  it("blocks 100% of planted samples with the expected finding, and no controls (design §14)", () => {
    const report = runGuardEval(file);
    const failed = report.results.filter((r) => !r.pass);
    expect(failed).toEqual([]);
    expect(report.block_rate).toBe(1);
    expect(report.false_positives).toBe(0);
  });
});
