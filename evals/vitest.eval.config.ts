import { defineConfig } from "vitest/config";

// `npm run eval -w evals`: applies every seeded bug to a copy of demo-app and runs the checks.
// Slow (a few minutes). Add EVAL_LIVE=1 to also run the model reviewer, which spends tokens.
export default defineConfig({
  test: {
    include: ["run/**/*.eval.ts"],
    silent: false,
    testTimeout: 30 * 60 * 1000,
    hookTimeout: 5 * 60 * 1000,
  },
});
