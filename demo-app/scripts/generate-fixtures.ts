// Regenerates fixtures/synthetic/applications.json from the fixed seed.
// Run: npm run fixtures
import { writeFileSync } from "node:fs";
import { generateApplications } from "../src/lib/generate.ts";

const out = new URL("../fixtures/synthetic/applications.json", import.meta.url);
writeFileSync(out, JSON.stringify(generateApplications(), null, 2) + "\n");
console.log("Wrote synthetic fixtures");
