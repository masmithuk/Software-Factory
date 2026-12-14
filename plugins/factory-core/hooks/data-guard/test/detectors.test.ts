// Planted samples live in fixtures/synthetic/ (marked with `.synthetic`) so that this
// test file itself holds no real-looking data.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ibanValid, luhnValid, nhsValid, scanText } from "../src/detectors.js";

const samples = JSON.parse(
  readFileSync(new URL("./fixtures/synthetic/samples.json", import.meta.url), "utf8"),
) as {
  positive: Record<string, string>;
  negative: Record<string, string>;
  caseVariants: Record<string, string[]>;
};

describe("detectors flag planted synthetic samples", () => {
  for (const [type, text] of Object.entries(samples.positive)) {
    it(`detects ${type}`, () => {
      expect(scanText(text).map((f) => f.type)).toContain(type);
    });
  }
});

describe("case does not matter (#97): lower and mixed case values are flagged", () => {
  for (const [type, texts] of Object.entries(samples.caseVariants)) {
    texts.forEach((text, i) => {
      it(`detects ${type}, case variant ${i + 1}`, () => {
        expect(scanText(text).map((f) => f.type)).toContain(type);
      });
    });
  }
});

describe("detectors skip values guaranteed not to be real", () => {
  for (const [name, text] of Object.entries(samples.negative)) {
    it(`ignores ${name}`, () => {
      expect(scanText(text)).toEqual([]);
    });
  }
});

describe("when unsure, treat as real", () => {
  it("still flags heuristic matches, marked uncertain", () => {
    const findings = scanText(samples.positive["name-list"] ?? "");
    expect(findings).toEqual([{ type: "name-list", confidence: "uncertain", line: 2 }]);
  });

  it("reports line numbers but never the matched value", () => {
    const text = `header\n${samples.positive["ni-number"]}`;
    const [finding] = scanText(text);
    expect(finding).toEqual({ type: "ni-number", confidence: "high", line: 2 });
    expect(JSON.stringify(finding)).not.toMatch(/\d{2} ?\d{2} ?\d{2}/);
  });
});

describe("checksums", () => {
  it("validates Luhn, NHS mod 11 and IBAN mod 97", () => {
    const digits = (s: string | undefined): string => (s ?? "").replace(/\D/g, "");
    expect(luhnValid(digits(samples.positive["card-number"]))).toBe(true);
    expect(nhsValid(digits(samples.positive["nhs-number"]))).toBe(true);
    const iban = (samples.positive.iban ?? "").replace(/^IBAN /, "");
    expect(ibanValid(iban)).toBe(true);
    expect(ibanValid(iban.slice(0, -1) + "1")).toBe(false);
  });
});
