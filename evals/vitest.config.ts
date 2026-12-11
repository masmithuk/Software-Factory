import { defineConfig } from "vitest/config";

// Fast, free tests: run in `npm test` and CI. The full bug run lives in vitest.eval.config.ts.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
