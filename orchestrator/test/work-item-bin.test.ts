// `work-item`: how a person says which ticket a clone is on, now that the branch doesn't (#160, ADR 0018).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readActiveWorkItem, setActiveWorkItem, WORK_ITEM_FILE, writeWorkItemTier } from "../src/risk.js";

const clone = () => {
  const root = mkdtempSync(join(tmpdir(), "work-item-"));
  mkdirSync(join(root, ".git"));
  return root;
};
const file = (root: string) => JSON.parse(readFileSync(join(root, WORK_ITEM_FILE), "utf8")) as unknown;

describe("the clone's work item", () => {
  it("is none until set, and can be cleared", async () => {
    const root = clone();
    expect(await readActiveWorkItem(root)).toBeUndefined();
    await setActiveWorkItem(root, "#42");
    expect(await readActiveWorkItem(root)).toBe("#42");
    await setActiveWorkItem(root, undefined);
    expect(await readActiveWorkItem(root)).toBeUndefined();
    expect(file(root)).toEqual({});
  });

  it("keeps the tier for the same ticket, and drops it for another", async () => {
    const root = clone();
    await writeWorkItemTier(root, "high", "#42");
    await setActiveWorkItem(root, "#42");
    expect(file(root)).toEqual({ id: "#42", tier: "high" });
    await setActiveWorkItem(root, "#43");
    expect(file(root)).toEqual({ id: "#43" });
  });

  it("refuses an id that isn't a ticket, and a file it can't read", async () => {
    const root = clone();
    for (const bad of ["#0", "#042", "42"]) await expect(setActiveWorkItem(root, bad as "#1"), bad).rejects.toThrow(/invalid/);
    mkdirSync(join(root, ".factory/state"), { recursive: true });
    writeFileSync(join(root, WORK_ITEM_FILE), "{bad");
    await expect(setActiveWorkItem(root, "#42")).rejects.toThrow(/work-item\.json/);
    expect(readFileSync(join(root, WORK_ITEM_FILE), "utf8")).toBe("{bad");
  });
});
