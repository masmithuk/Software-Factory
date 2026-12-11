// Checks the marketplace and plugin manifests are well-formed and consistent.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const fail = (msg) => { console.error(`✗ ${msg}`); process.exitCode = 1; };
const read = (p) => JSON.parse(readFileSync(p, "utf8"));

const market = read(".claude-plugin/marketplace.json");
if (!market.name || !market.owner?.name) fail("marketplace needs name and owner.name");
if (!Array.isArray(market.plugins) || market.plugins.length === 0) fail("marketplace has no plugins");

for (const entry of market.plugins ?? []) {
  const manifest = join(entry.source, ".claude-plugin", "plugin.json");
  if (!existsSync(manifest)) { fail(`${entry.name}: missing ${manifest}`); continue; }
  const plugin = read(manifest);
  if (plugin.name !== entry.name) fail(`${entry.name}: name mismatch (${plugin.name})`);
  if (plugin.version !== entry.version) fail(`${entry.name}: version mismatch (${plugin.version} vs ${entry.version})`);
  if (!/^\d+\.\d+\.\d+$/.test(plugin.version ?? "")) fail(`${entry.name}: version must be semver`);
}
if (!process.exitCode) console.log(`✓ ${market.plugins.length} plugins valid`);
