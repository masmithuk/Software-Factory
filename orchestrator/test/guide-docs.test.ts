// The user guide (#131) must keep matching the code: every config setting with its real default, and no dead links.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const GUIDE = join(REPO, "docs/guide");
const pages = readdirSync(GUIDE).filter((f) => f.endsWith(".md"));
const read = (f: string) => readFileSync(f, "utf8");

/** `[dotted path, default]` for every setting. A check in `checks.run` is one row, as in the page. */
function settings(node: object, prefix = ""): [string, unknown][] {
  return Object.entries(node).flatMap(([key, value]): [string, unknown][] => {
    const path = prefix ? `${prefix}.${key}` : key;
    const isSection = typeof value === "object" && value !== null && !Array.isArray(value) && prefix !== "checks.run";
    return isSection ? settings(value as object, path) : [[path, value]];
  });
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
const anchors = (markdown: string) =>
  markdown
    .replace(/^```[\s\S]*?^```/gm, "")
    .split("\n")
    .filter((l) => /^#{1,6} /.test(l))
    .map((l) => l.replace(/^#+ /, "").toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/ /g, "-"));

describe("docs/guide", () => {
  const rows = read(join(GUIDE, "configuration.md")).split("\n");

  it.each(settings(DEFAULT_CONFIG))("configuration.md documents %s with its default", (path, value) => {
    const row = rows.find((l) => l.startsWith(`| \`${path}\` |`));
    expect(row, `no table row for ${path}`).toBeDefined();
    if (path.startsWith("checks.run.")) {
      const c = value as { enabled: boolean; format: string; command: string };
      for (const part of [String(c.enabled), c.format, c.command]) expect(row).toContain(`\`${part}\``);
    } else {
      const shown = Array.isArray(value) ? `[${value.map((v) => JSON.stringify(v)).join(", ")}]` : String(value);
      expect(row).toContain(`| \`${shown}\` |`);
    }
  });

  it.each([...pages.map((p) => join("docs/guide", p)), "README.md", "docs/INDEX.md"])("%s has no dead links", (page) => {
    const file = join(REPO, page);
    const dead = [...read(file).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)]
      .map((m) => m[1]!)
      .filter((link) => {
        const [path = "", anchor] = link.split("#");
        const target = path ? resolve(dirname(file), path) : file;
        if (!existsSync(target)) return true;
        return anchor !== undefined && !anchors(read(target)).includes(anchor);
      });
    expect(dead).toEqual([]);
  });

  it.each(["README.md", "docs/INDEX.md"])("%s links every guide page", (page) => {
    for (const p of pages) expect(read(join(REPO, page))).toContain(`guide/${p})`);
  });
});
