import tseslint from "typescript-eslint";

export default tseslint.config(
  // demo-app/ is a standalone client-style app with its own checks (its own CI job).
  { ignores: ["**/dist/**", "**/node_modules/**", "demo-app/**"] },
  ...tseslint.configs.recommended,
);
