// #85: templates/ holds every file design §12 says an app repo gets, including the agent rules
// (CLAUDE.md) and the plugin pin (.claude/settings.json). No live data.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

describe("templates/ (design §12)", () => {
  it.each([
    "CLAUDE.md",
    ".claude/settings.json",
    ".factory/config.yml",
    ".github/pull_request_template.md",
    ".github/workflows/factory.yml",
    ".github/workflows/factory-link.yml",
  ])("has %s", (file) => {
    expect(existsSync(join(REPO, "templates", file)), `templates/${file}`).toBe(true);
  });

  it("CLAUDE.md carries every Safety rule from the factory's own CLAUDE.md", () => {
    const section = (text: string, heading: string) =>
      (text.split(/^## /m).find((s) => s.startsWith(heading)) ?? "")
        .split("\n")
        .slice(1)
        .filter((l) => l.startsWith("- "));
    const rules = section(read("CLAUDE.md"), "Safety");
    expect(rules.length).toBeGreaterThan(0);
    const app = read("templates/CLAUDE.md");
    for (const rule of rules) expect(app, rule).toContain(rule);
    expect(app).toMatch(/Never push to `main`/);
  });

  it(".claude/settings.json pins factory-core to a release of this repo's marketplace", () => {
    const market = JSON.parse(read(".claude-plugin/marketplace.json")) as {
      name: string;
      metadata: { version: string };
      plugins: { name: string; version: string }[];
    };
    const settings = JSON.parse(read("templates/.claude/settings.json")) as {
      extraKnownMarketplaces: Record<string, { source: { source: string; repo: string; ref?: string }; autoUpdate?: boolean }>;
      enabledPlugins: Record<string, boolean>;
    };
    const workflow = parseYaml(read("templates/.github/workflows/factory.yml")) as { env: Record<string, string> };

    const entry = settings.extraKnownMarketplaces[market.name];
    expect(entry, `marketplace "${market.name}"`).toBeDefined();
    expect(entry!.source).toEqual({ source: "github", repo: workflow.env.FACTORY_REPO, ref: `v${market.metadata.version}` });
    expect(entry!.autoUpdate).toBe(false);
    const core = market.plugins.find((p) => p.name === "factory-core")!;
    expect(core.version).toBe(market.metadata.version);
    expect(settings.enabledPlugins).toEqual({ [`factory-core@${market.name}`]: true });
  });
});
