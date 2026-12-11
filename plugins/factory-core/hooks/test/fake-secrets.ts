// Synthetic secret-shaped values, assembled at runtime so no literal token is ever committed
// (and so the secret guard itself never sees one when these files are edited).
const join = (...parts: string[]) => parts.join("");

export const FAKE = {
  githubToken: join("gh", "p_", "A".repeat(36)),
  githubPat: join("github", "_pat_", "B".repeat(30)),
  awsKeyId: join("AK", "IA", "Z".repeat(16)),
  anthropicKey: join("sk-", "ant-", "C".repeat(30)),
  slackToken: join("xo", "xb-", "1".repeat(12)),
  privateKeyHeader: join("-----BEGIN ", "RSA PRIVATE", " KEY-----"),
  connString: join("postgres://", "app_user", ":", "S3cretValue99", "@db.internal:5432/app"),
  hardcodedPassword: join("password", ' = "', "Hunter2Hunter2", '"'),
};
