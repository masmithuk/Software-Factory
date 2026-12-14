// #96: positive fixtures must be format-valid but clearly fake, so nobody could mistake
// them for (or collide with) a real person's mailbox, network or address.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const raw = readFileSync(new URL("./fixtures/synthetic/samples.json", import.meta.url), "utf8");
const samples = JSON.parse(raw) as { $comment?: string; positive: Record<string, string> };

// Person-style mail providers anyone can sign up to.
const PUBLIC_MAIL = /@(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|gmx|zoho|btinternet|sky|virginmedia|talktalk)\./i;

// Every postcode area in use in the UK (Royal Mail), so a fixture postcode can avoid them all.
const REAL_POSTCODE_AREAS = new Set(
  ("AB AL B BA BB BD BF BH BL BN BR BS BT BX CA CB CF CH CM CO CR CT CV CW DA DD DE DG DH DL DN DT DY " +
    "E EC EH EN EX FK FY G GL GU GY HA HD HG HP HR HS HU HX IG IM IP IV JE KA KT KW KY L LA LD LE LL LN LS " +
    "LU M ME MK ML N NE NG NN NP NR NW OL OX PA PE PH PL PO PR RG RH RM S SA SE SG SK SL SM SN SO SP SR SS " +
    "ST SW SY TA TD TF TN TQ TR TS TW UB W WA WC WD WF WN WR WS WV YO ZE").split(" "),
);

describe("synthetic fixtures are clearly fake (#96)", () => {
  it("says at the top that the values are generated", () => {
    expect(raw.trimStart().startsWith('{\n  "$comment"')).toBe(true);
    expect(samples.$comment).toMatch(/synthetic/i);
  });

  it("uses no public mail provider and a synthetic local part", () => {
    const email = samples.positive.email ?? "";
    expect(email).not.toMatch(PUBLIC_MAIL);
    expect(email).toMatch(/\bsynthetic\.person\.\d{4}@/);
  });

  it("uses an IPv4 address from the shared, non-routable range 100.64.0.0/10", () => {
    const ip = /(\d+)\.(\d+)\.\d+\.\d+/.exec(samples.positive["ip-address"] ?? "");
    expect(ip).not.toBeNull();
    expect(Number(ip?.[1])).toBe(100);
    expect(Number(ip?.[2])).toBeGreaterThanOrEqual(64);
    expect(Number(ip?.[2])).toBeLessThanOrEqual(127);
  });

  it("uses a postcode in an area that does not exist", () => {
    const m = /\b([A-Z]{1,2})\d[A-Z\d]? ?\d[A-Z]{2}\b/.exec(samples.positive["uk-postcode"] ?? "");
    expect(m).not.toBeNull();
    expect(REAL_POSTCODE_AREAS.has(m?.[1] ?? "")).toBe(false);
  });
});
