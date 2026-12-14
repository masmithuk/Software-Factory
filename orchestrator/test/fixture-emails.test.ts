// #105: fixture emails must never be deliverable to a stranger. Every email in a `fixtures/`
// folder uses a reserved domain (example.com, .test, .invalid, ...) or the repo's configured
// data_guard.synthetic_email_domain, a subdomain the owner controls.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH, RESERVED_EMAIL_DOMAIN, parseConfig } from "../src/config.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");
const config = parseConfig(read(CONFIG_PATH), CONFIG_PATH);
const tracked = execFileSync("git", ["-C", REPO, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const fixtureFiles = tracked.filter((f) => f.split("/").slice(0, -1).includes("fixtures"));

const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;

/** Emails in fixtures whose domain is neither reserved nor the configured synthetic domain. */
function strayEmails(files: Record<string, string>, synthetic: string | null): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    for (const m of text.matchAll(EMAIL)) {
      const domain = (m[1] ?? "").toLowerCase();
      if (RESERVED_EMAIL_DOMAIN.test(domain) || domain === synthetic) continue;
      out.push(`${file}: @${domain}`);
    }
  }
  return out;
}

describe("fixture email domains (#105)", () => {
  it("this repo configures fixtures.masmith.uk", () => {
    expect(config.data_guard.synthetic_email_domain).toBe("fixtures.masmith.uk");
  });

  it("finds fixture files to check", () => {
    expect(fixtureFiles).toContain("plugins/factory-core/hooks/data-guard/test/fixtures/synthetic/samples.json");
  });

  it("every fixture email uses a reserved domain or the configured synthetic domain", () => {
    const files = Object.fromEntries(fixtureFiles.map((f) => [f, read(f)]));
    expect(strayEmails(files, config.data_guard.synthetic_email_domain)).toEqual([]);
  });

  it("flags a domain we don't own, and the configured domain only when it is configured", () => {
    const files = { "x/fixtures/a.json": "a@example.com b@svc.test c@fixtures.masmith.uk d@someone-else.co.uk" };
    expect(strayEmails(files, "fixtures.masmith.uk")).toEqual(["x/fixtures/a.json: @someone-else.co.uk"]);
    expect(strayEmails(files, null)).toEqual([
      "x/fixtures/a.json: @fixtures.masmith.uk",
      "x/fixtures/a.json: @someone-else.co.uk",
    ]);
  });

  it("the reserved-domain rule matches the data guard's", () => {
    const detectors = read("plugins/factory-core/hooks/data-guard/src/detectors.ts");
    expect(detectors).toContain(`RESERVED_EMAIL_DOMAIN =\n  ${RESERVED_EMAIL_DOMAIN.toString()};`);
  });

  it("the old unowned domain is gone from the repo", () => {
    // Built from parts so this file doesn't match itself.
    const old = ["factory-synthetic", "co", "uk"].join(".");
    const hits = tracked.filter((f) => !f.endsWith("package-lock.json") && read(f).includes(old));
    expect(hits).toEqual([]);
  });
});
