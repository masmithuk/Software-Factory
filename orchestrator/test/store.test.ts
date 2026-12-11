// All fixture data is synthetic. No live data.
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { newWorkItem, transition } from "../src/state.js";
import { STATE_DIR, loadWorkItem, saveWorkItem } from "../src/store.js";

const tmp = () => mkdtemp(join(tmpdir(), "factory-state-"));

describe("work-item store", () => {
  it("uses .factory/state by default", () => {
    expect(STATE_DIR).toBe(".factory/state");
  });

  it("returns undefined when nothing is stored", async () => {
    expect(await loadWorkItem(await tmp(), "#3")).toBeUndefined();
  });

  it("round-trips a work item to <n>.json, creating the folder", async () => {
    const dir = join(await tmp(), "nested", "state");
    const r = transition(newWorkItem("#3"), { type: "intake_checked", has_acceptance_criteria: true }, DEFAULT_CONFIG);
    if (!r.ok) throw new Error(r.error);
    await saveWorkItem(dir, r.item);
    expect(await readdir(dir)).toEqual(["3.json"]);
    expect(await loadWorkItem(dir, "#3")).toEqual(r.item);
  });

  it("keeps items separate per id", async () => {
    const dir = await tmp();
    await saveWorkItem(dir, newWorkItem("#3"));
    await saveWorkItem(dir, { ...newWorkItem("#5"), state: "planned" });
    expect((await loadWorkItem(dir, "#3"))?.state).toBe("intake");
    expect((await loadWorkItem(dir, "#5"))?.state).toBe("planned");
  });

  it("rejects a corrupt or mismatched file", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "3.json"), JSON.stringify({ ...newWorkItem("#3"), state: "done-ish" }));
    await expect(loadWorkItem(dir, "#3")).rejects.toThrow("not a valid work item");
    await writeFile(join(dir, "4.json"), JSON.stringify(newWorkItem("#3")));
    await expect(loadWorkItem(dir, "#4")).rejects.toThrow("not a valid work item");
  });
});
