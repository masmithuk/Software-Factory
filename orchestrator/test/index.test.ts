import { describe as d, expect, it } from "vitest";
import { describe, FACTORY_VERSION } from "../src/index.js";

d("orchestrator scaffold", () => {
  it("reports version and edition", () => {
    expect(describe("lite")).toBe(`software-factory ${FACTORY_VERSION} (lite)`);
  });
});
