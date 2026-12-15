import { describe, expect, it } from "vitest";
import { findSecrets, secretGuard } from "../src/secrets.js";
import { FAKE } from "./fake-secrets.js";

describe("findSecrets", () => {
  it.each(Object.entries(FAKE))("detects %s", (_name, value) => {
    expect(findSecrets(`const x = 1;\n${value}\n`).length).toBeGreaterThan(0);
  });

  it.each([
    'const password = process.env.DB_PASSWORD;',
    'password: "${DB_PASSWORD}"',
    "DATABASE_URL=postgres://user:${DB_PASS}@localhost/app",
    "postgres://localhost:5432/app",
    'const token = getToken();',
    'apiKey: "<your-api-key>"',
    "export const FACTORY_VERSION = \"0.1.0\";",
  ])("ignores non-secret: %s", (text) => {
    expect(findSecrets(text)).toEqual([]);
  });
});

describe("secretGuard", () => {
  it("blocks Write with a secret in content", () => {
    const r = secretGuard({ tool_name: "Write", tool_input: { file_path: "a.ts", content: FAKE.awsKeyId } });
    expect(r.decision).toBe("block");
    if (r.decision === "block") expect(r.reason).toContain("AWS access key id");
  });

  it("blocks Edit, MultiEdit and Bash", () => {
    expect(secretGuard({ tool_name: "Edit", tool_input: { new_string: FAKE.githubToken } }).decision).toBe("block");
    expect(
      secretGuard({ tool_name: "MultiEdit", tool_input: { edits: [{ new_string: "ok" }, { new_string: FAKE.anthropicKey }] } }).decision,
    ).toBe("block");
    expect(secretGuard({ tool_name: "Bash", tool_input: { command: `curl -H "x: ${FAKE.slackToken}"` } }).decision).toBe("block");
  });

  it("allows ordinary content and unrelated tools", () => {
    expect(secretGuard({ tool_name: "Write", tool_input: { file_path: "a.ts", content: "export const a = 1;" } }).decision).toBe("allow");
    expect(secretGuard({ tool_name: "Read", tool_input: { file_path: "x" } }).decision).toBe("allow");
  });
});
