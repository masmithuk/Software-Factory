// Secret guard: block writes and shell commands containing secret-like content.
import { allow, block, str, type HookInput, type HookResult } from "./types.js";

interface SecretRule {
  name: string;
  pattern: RegExp;
}

// A value that is clearly a reference, not a literal secret.
const PLACEHOLDER = /^(\$\{?[A-Za-z_]|<[^>]*>$|process\.env|os\.environ|env\(|\*+$|x+$|changeme$|example$|redacted$)/i;

export const SECRET_RULES: SecretRule[] = [
  { name: "private key", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { name: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { name: "AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI-style API key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/ },
  { name: "Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Stripe live key", pattern: /\b[rs]k_live_[0-9A-Za-z]{16,}/ },
  { name: "JSON web token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
];

// scheme://user:password@host  (credentials embedded in a connection string)
const CONN_STRING = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:([^\s@/'"]+)@/gi;

// password = "literal", apiKey: 'literal', etc.
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|client[_-]?secret|private[_-]?key)[A-Za-z0-9_]*)["']?\s*[:=]\s*["']([^"'\s]{8,})["']/gi;

export function findSecrets(text: string): string[] {
  const found = new Set<string>();
  for (const rule of SECRET_RULES) if (rule.pattern.test(text)) found.add(rule.name);
  for (const m of text.matchAll(CONN_STRING)) {
    if (!PLACEHOLDER.test(m[1] ?? "")) found.add("connection string with credentials");
  }
  for (const m of text.matchAll(ASSIGNMENT)) {
    if (!PLACEHOLDER.test(m[2] ?? "")) found.add(`hard-coded ${m[1]}`);
  }
  return [...found];
}

/** The text an agent is about to write or run, for the tools we guard. */
export function contentOf(input: HookInput): string {
  const ti = input.tool_input ?? {};
  switch (input.tool_name) {
    case "Write":
      return str(ti.content) ?? "";
    case "Edit":
      return str(ti.new_string) ?? "";
    case "MultiEdit":
      return Array.isArray(ti.edits)
        ? ti.edits.map((e) => str((e as Record<string, unknown>)?.new_string) ?? "").join("\n")
        : "";
    case "NotebookEdit":
      return str(ti.new_source) ?? "";
    case "Bash":
      return str(ti.command) ?? "";
    default:
      return "";
  }
}

export function secretGuard(input: HookInput): HookResult {
  const hits = findSecrets(contentOf(input));
  if (hits.length === 0) return allow;
  return block(
    "secret-guard",
    `Blocked ${input.tool_name}: content looks like a secret (${hits.join(", ")}). ` +
      "Never add secrets, tokens or production connection strings. Read them from the environment " +
      "(e.g. process.env.NAME) or use an obvious placeholder.",
  );
}
