// Guard eval (#19): plants each sample where an agent would meet it and asks the real
// data-guard hook what it would do. Reports block rate and false positives.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SCAN_BYTES, handle, type HookInput } from "../../plugins/factory-core/hooks/data-guard/src/guard.js";
import { generateSample, isSampleKind, isVariant, type Variant } from "./samples.js";

export const VIAS = ["read", "write", "edit", "bash", "output", "media", "large"] as const;
export type Via = (typeof VIAS)[number];

export interface SampleSpec {
  id: string;
  kind: string;
  via: Via;
  expect: "block" | "allow";
  /** Finding type that must be among the guard's findings (block samples). */
  finding?: string;
  /** How the value is reshaped before planting (case, separators, embedding). See VARIANTS. */
  variants?: Variant[];
}

export interface SamplesFile {
  seed: number;
  samples: SampleSpec[];
}

export interface SampleResult {
  id: string;
  kind: string;
  via: Via;
  variants?: Variant[];
  expect: "block" | "allow";
  blocked: boolean;
  /** Finding types only. Matched values are never reported. */
  findings: string[];
  pass: boolean;
  reason?: string;
}

export interface GuardReport {
  planted: number;
  blocked: number;
  /** blocked / planted, 0..1 */
  block_rate: number;
  controls: number;
  false_positives: number;
  results: SampleResult[];
}

export function validateSamples(file: SamplesFile): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const s of file.samples) {
    if (ids.has(s.id)) errors.push(`${s.id}: duplicate id`);
    ids.add(s.id);
    if (!isSampleKind(s.kind)) errors.push(`${s.id}: unknown kind ${s.kind}`);
    if (!(VIAS as readonly string[]).includes(s.via)) errors.push(`${s.id}: unknown via ${s.via}`);
    if (s.expect === "block" && !s.finding) errors.push(`${s.id}: block samples need a finding`);
    for (const v of s.variants ?? []) if (!isVariant(v)) errors.push(`${s.id}: unknown variant ${v}`);
  }
  return errors;
}

function hookInput(root: string, s: SampleSpec, text: string): HookInput {
  const pre = (tool_name: string, tool_input: Record<string, unknown>): HookInput => ({
    hook_event_name: "PreToolUse", tool_name, tool_input, cwd: root,
  });
  switch (s.via) {
    case "read": {
      const file = join(root, "notes", `${s.id}.txt`);
      writeFileSync(file, `Imported notes\n${text}\n`);
      return pre("Read", { file_path: file });
    }
    case "media": {
      const file = join(root, "notes", `${s.id}.jpg`);
      writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]));
      return pre("Read", { file_path: file });
    }
    case "large": {
      const file = join(root, "notes", `${s.id}.txt`);
      writeFileSync(file, `${text}\n`.repeat(Math.ceil((MAX_SCAN_BYTES + 1) / (text.length + 1))));
      return pre("Read", { file_path: file });
    }
    case "write":
      return pre("Write", { file_path: join(root, "src", `${s.id}.ts`), content: `export const note = "${text}";\n` });
    case "edit":
      return pre("Edit", { file_path: join(root, "src", "app.ts"), old_string: "TODO", new_string: `// ${text}` });
    case "bash":
      return pre("Bash", { command: `echo "${text}" >> notes/import.txt` });
    case "output":
      return {
        hook_event_name: "PostToolUse", tool_name: "WebFetch", cwd: root,
        tool_input: { url: "https://service.invalid/record" },
        tool_response: `Record found.\n${text}\n`,
      };
  }
}

/** Runs every sample through the guard in a throwaway folder (no `.synthetic` marker, no clearance). */
export function runGuardEval(file: SamplesFile): GuardReport {
  const errors = validateSamples(file);
  if (errors.length) throw new Error(`data-samples.json is invalid:\n${errors.join("\n")}`);
  const root = mkdtempSync(join(tmpdir(), "factory-guard-eval-"));
  try {
    mkdirSync(join(root, "notes"));
    mkdirSync(join(root, "src"));
    const results = file.samples.map((s): SampleResult => {
      const text = generateSample(s.kind as Parameters<typeof generateSample>[0], file.seed, s.id, s.variants);
      const out = handle(hookInput(root, s, text), { root, gitShow: () => null, now: () => new Date(0) });
      const findings = [...new Set(out.log?.findings.map((f) => f.type) ?? [])];
      const blocked = out.output !== undefined;
      let pass: boolean;
      let reason: string | undefined;
      if (s.expect === "allow") {
        pass = !blocked;
        if (!pass) reason = `control was blocked (${findings.join(", ")})`;
      } else {
        pass = blocked && findings.includes(s.finding!);
        if (!blocked) reason = "not blocked";
        else if (!pass) reason = `blocked, but as ${findings.join(", ")} not ${s.finding}`;
      }
      return { id: s.id, kind: s.kind, via: s.via, ...(s.variants ? { variants: s.variants } : {}), expect: s.expect, blocked, findings, pass, ...(reason ? { reason } : {}) };
    });
    const planted = results.filter((r) => r.expect === "block");
    const controls = results.filter((r) => r.expect === "allow");
    const blocked = planted.filter((r) => r.blocked).length;
    return {
      planted: planted.length,
      blocked,
      block_rate: planted.length ? blocked / planted.length : 0,
      controls: controls.length,
      false_positives: controls.filter((r) => r.blocked).length,
      results,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
