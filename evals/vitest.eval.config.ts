import { defineConfig } from "vitest/config";

// `npm run eval -w evals`: applies every seeded bug to a copy of demo-app and runs the checks.
// About a minute. Replays recorded reviewer replies; EVAL_LIVE=1 calls the model instead (spends tokens).
export default defineConfig({
  test: {
    include: ["run/**/*.eval.ts"],
    silent: false,
    testTimeout: 30 * 60 * 1000,
    hookTimeout: 5 * 60 * 1000,
  },
});
