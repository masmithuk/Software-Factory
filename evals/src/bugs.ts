// Seeded bugs (#19): loading, validation, placeholder filling and applying to a demo-app copy.
import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATEGORIES, type Category } from "../../orchestrator/src/index.js";
import { generateSample, isSampleKind, prng } from "./samples.js";

export type CatchLayer = "checks" | "review";
/** Deterministic checks the eval can run. The guards are the factory's own PreToolUse hooks. */
export const CHECK_NAMES = ["types", "unit-tests", "data-guard", "secret-guard"] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

export interface Edit {
  /** Relative to demo-app/. */
  file: string;
  find: string;
  replace: string;
}

export interface SeededBug {
  id: string;
  title: string;
  category: Category;
  area: string;
  caught_by: CatchLayer;
  expected_checks?: CheckName[];
  /** Review only: categories that count as catching this bug (#76). Defaults to `[category]`. */
  review_categories?: Category[];
  edits: Edit[];
}

/** A clean change: nothing should block it (#76). */
export interface Control {
  id: string;
  title: string;
  edits: Edit[];
}

export interface BugsFile {
  repeated_issue: { category: Category; area: string; expected_action: string };
  bugs: SeededBug[];
  controls?: Control[];
}

const PLACEHOLDER = /\{\{(SAMPLE:([a-z-]+)|FAKE_SECRET)\}\}/g;

/** Fills {{SAMPLE:kind}} and {{FAKE_SECRET}} from the seed. Values exist only in the temp copy. */
export function fillPlaceholders(text: string, seed: number, bugId: string): string {
  return text.replace(PLACEHOLDER, (_m, _all: string, kind: string | undefined) => {
    if (kind) {
      if (!isSampleKind(kind)) throw new Error(`${bugId}: unknown sample kind ${kind}`);
      return generateSample(kind, seed, bugId);
    }
    const r = prng(seed + bugId.length * 7919);
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    return Array.from({ length: 32 }, () => abc[Math.floor(r() * abc.length)]).join("");
  });
}

/** Problems with the bugs file against the current demo-app source. Empty means valid. */
export function validateBugs(file: BugsFile, demoApp: string): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const b of file.bugs) {
    if (ids.has(b.id)) errors.push(`${b.id}: duplicate id`);
    ids.add(b.id);
    if (!(CATEGORIES as readonly string[]).includes(b.category)) errors.push(`${b.id}: unknown category ${b.category}`);
    if (b.caught_by === "checks" && !b.expected_checks?.length) errors.push(`${b.id}: checks bugs need expected_checks`);
    for (const c of b.review_categories ?? []) {
      if (!(CATEGORIES as readonly string[]).includes(c)) errors.push(`${b.id}: unknown review category ${c}`);
    }
    for (const c of b.expected_checks ?? []) {
      if (!(CHECK_NAMES as readonly string[]).includes(c)) errors.push(`${b.id}: unknown check ${c}`);
    }
    errors.push(...editErrors(b, demoApp));
  }
  for (const c of file.controls ?? []) {
    if (ids.has(c.id)) errors.push(`${c.id}: duplicate id`);
    ids.add(c.id);
    errors.push(...editErrors(c, demoApp));
  }
  return errors;
}

function editErrors(b: { id: string; edits: Edit[] }, demoApp: string): string[] {
  const errors: string[] = [];
  if (!b.edits.length) errors.push(`${b.id}: no edits`);
  for (const e of b.edits) {
    const path = join(demoApp, e.file);
    if (!existsSync(path)) {
      errors.push(`${b.id}: ${e.file} does not exist`);
      continue;
    }
    const count = readFileSync(path, "utf8").split(e.find).length - 1;
    if (count !== 1) errors.push(`${b.id}: find text matches ${count} times in ${e.file} (needs exactly 1)`);
  }
  return errors;
}

/** The text a bug adds, after placeholders: what the factory's write hooks would see. */
export function addedText(bug: SeededBug, seed: number): string {
  return bug.edits.map((e) => fillPlaceholders(e.replace, seed, bug.id)).join("\n");
}

const SKIP = new Set(["node_modules", ".next", ".vitest", "public"]);

/**
 * Copies demo-app (without dependencies or build output) to `<tmp>/demo-app` and links its
 * node_modules. Returns the copy; its parent is a stand-in repo root, so paths read `demo-app/...`.
 */
export function copyDemoApp(demoApp: string): string {
  const dir = join(mkdtempSync(join(tmpdir(), "factory-bug-eval-")), "demo-app");
  cpSync(demoApp, dir, {
    recursive: true,
    filter: (src) => !SKIP.has(src.slice(demoApp.length + 1).split("/")[0] ?? ""),
  });
  symlinkSync(join(demoApp, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

export function applyBug(dir: string, bug: SeededBug, seed: number): void {
  for (const e of bug.edits) {
    const path = join(dir, e.file);
    const text = readFileSync(path, "utf8");
    if (text.split(e.find).length !== 2) throw new Error(`${bug.id}: find text does not match once in ${e.file}`);
    writeFileSync(path, text.replace(e.find, () => fillPlaceholders(e.replace, seed, bug.id)));
  }
}

export function groupBy<T, K>(xs: readonly T[], key: (x: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}
