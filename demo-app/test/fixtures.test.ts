import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateApplications } from "../src/lib/generate.ts";
import { parseApplications } from "../src/lib/applications.ts";

const fixtureDir = new URL("../fixtures/synthetic/", import.meta.url);
const committed: unknown = JSON.parse(readFileSync(new URL("applications.json", fixtureDir), "utf8"));

describe("synthetic fixtures", () => {
  it("live in a folder with a .synthetic marker", () => {
    expect(existsSync(new URL(".synthetic", fixtureDir))).toBe(true);
  });

  it("match the seeded generator exactly (run `npm run fixtures` if this fails)", () => {
    expect(committed).toEqual(generateApplications());
  });

  it("are the same on every run of the generator", () => {
    expect(generateApplications(18)).toEqual(generateApplications(18));
    expect(generateApplications(18)).not.toEqual(generateApplications(19));
  });

  it("parse as valid applications with unique references", () => {
    const apps = parseApplications(committed);
    expect(apps.length).toBeGreaterThan(0);
    expect(new Set(apps.map((a) => a.reference)).size).toBe(apps.length);
  });

  // Mirrors the data guard's "guaranteed not real" exclusions (design §8), so nothing here
  // could be someone's real contact details even outside the synthetic folder.
  it("use only reserved contact details and no postcodes", () => {
    const apps = parseApplications(committed);
    for (const a of apps) {
      expect(a.contactEmail).toMatch(/^[a-z0-9-]+@example\.com$/);
      expect(a.contactPhone).toMatch(/^07700 900\d{3}$/);
    }
    const text = JSON.stringify(committed);
    expect(text).not.toMatch(/\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/); // UK postcode shape
  });
});
