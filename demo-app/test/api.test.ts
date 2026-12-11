import { describe, expect, it } from "vitest";
import { GET as list } from "../src/app/api/applications/route.ts";
import { GET as getOne } from "../src/app/api/applications/[id]/route.ts";
import { formatAmount, formatDate, listApplications } from "../src/lib/applications.ts";
import type { Application } from "../src/lib/types.ts";

const call = (id: string) =>
  getOne(new Request(`http://localhost/api/applications/${id}`), { params: Promise.resolve({ id }) });

describe("GET /api/applications", () => {
  it("returns every application", async () => {
    const res = list();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Application[];
    expect(body).toEqual(listApplications());
  });
});

describe("GET /api/applications/[id]", () => {
  it("returns the matching application", async () => {
    const first = listApplications()[0]!;
    const res = await call(first.reference);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(first);
  });

  it("returns 404 for an unknown reference", async () => {
    const res = await call("CG-0000-0000");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Application not found" });
  });
});

describe("formatting", () => {
  it("formats pounds without pence", () => {
    expect(formatAmount(12500)).toBe("£12,500");
  });

  it("formats ISO dates in GOV.UK style", () => {
    expect(formatDate("2026-07-31")).toBe("31 July 2026");
  });
});
