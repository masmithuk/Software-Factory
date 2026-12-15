// Secret guard: block tool calls that would write, run or send secret-like content.
import { checkTool, inputText, type ToolCheck } from "./tools.js";
import { allow, block, type HookInput, type HookResult } from "./types.js";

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

/**
 * The text an agent is about to write, run or send. Reading tools add nothing. An edit's `old_string`
 * is left out, so a secret that is already in a file can be removed.
 */
export function contentOf(call: ToolCheck & { ok: true }): string {
  return call.kind === "read" ? "" : inputText(call.input, call.kind === "write" ? ["old_string"] : []);
}

export function secretGuard(input: HookInput): HookResult {
  const call = checkTool(input.tool_name, input.tool_input);
  if (!call.ok) return block("secret-guard", call.reason);
  const hits = findSecrets(contentOf(call));
  if (hits.length === 0) return allow;
  return block(
    "secret-guard",
    `Blocked ${call.tool}: content looks like a secret (${hits.join(", ")}). ` +
      "Never add secrets, tokens or production connection strings. Read them from the environment " +
      "(e.g. process.env.NAME) or use an obvious placeholder.",
  );
}
