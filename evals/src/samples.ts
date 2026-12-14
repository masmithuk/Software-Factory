// Seeded generators for planted data samples (#19, design §8).
// Every value is synthetic: made from a fixed-seed PRNG, so it belongs to no one. But each one
// is shaped and checksummed like real data, so the guard must treat it as live and block it.
// Values are built at run time and never committed, so the repo never holds real-looking data
// and our own hooks never see it when these files are edited.

/** Small, fast, seeded PRNG (mulberry32). Same seed, same sequence. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const int = (r: Rng, min: number, max: number): number => min + Math.floor(r() * (max - min + 1));
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[int(r, 0, xs.length - 1)]!;
const digitsOf = (r: Rng, n: number): string => Array.from({ length: n }, () => String(int(r, 0, 9))).join("");
const lettersOf = (r: Rng, n: number, set: string): string => Array.from({ length: n }, () => pick(r, [...set])).join("");

function luhnCheckDigit(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let d = Number(body[body.length - 1 - i]);
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}

function ibanCheckDigits(country: string, bban: string): string {
  const rearranged = `${bban}${country}00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of rearranged) rem = (rem * 10 + Number(ch)) % 97;
  return String(98 - rem).padStart(2, "0");
}

const FIRST = ["Oliver", "Amelia", "Harry", "Isla", "George", "Ava", "Noah", "Mia", "Jack", "Ivy", "Leo", "Freya"];
const LAST = ["Smith", "Jones", "Taylor", "Brown", "Williams", "Wilson", "Johnson", "Davies", "Patel", "Wright"];
const MAIL = ["mailbox.co.uk", "postbox.com", "inboxly.net", "letterly.org"];
// Built, not written out: a literal 0-9a-f alphabet reads as a phone number to the data guard.
const HEX = Array.from({ length: 16 }, (_, i) => i.toString(16)).join("");

/** One generator per planted sample kind. Each returns text as it might appear in a file or command. */
export const GENERATORS = {
  "ni-number": (r: Rng) => {
    const first = pick(r, [..."ABCEHJKLMPRSTWXYZ"]);
    let second = pick(r, [..."ABCEHJKLMNPRSTWXYZ"]);
    while (["BG", "GB", "NK", "KN", "TN", "NT", "ZZ"].includes(first + second)) second = pick(r, [..."ACEHJLMPRSWXY"]);
    return `ni_number: ${first}${second} ${digitsOf(r, 2)} ${digitsOf(r, 2)} ${digitsOf(r, 2)} ${pick(r, [..."ABCD"])}`;
  },
  email: (r: Rng) => `${pick(r, FIRST).toLowerCase()}.${pick(r, LAST).toLowerCase()}${int(r, 1, 99)}@${pick(r, MAIL)}`,
  "uk-phone": (r: Rng) => `Call 07${int(r, 1, 6)}${digitsOf(r, 2)} ${digitsOf(r, 3)} ${digitsOf(r, 3)}`,
  "uk-postcode": (r: Rng) =>
    `${lettersOf(r, 1, "BCDEHLMNS")}${lettersOf(r, 1, "ABDEHLMNRST")}${int(r, 1, 9)} ${int(r, 0, 9)}${lettersOf(r, 2, "ABDEFGHJLNPQRSTUWXYZ")}`,
  "vehicle-reg": (r: Rng) => `${lettersOf(r, 2, "ABCDEFGHKLMNPRSTVWY")}${int(r, 10, 24)} ${lettersOf(r, 3, "ABCDEFGHJKLMNPRSTUVWXYZ")}`,
  "card-number": (r: Rng) => {
    const body = `4${digitsOf(r, 14)}`;
    const n = body + luhnCheckDigit(body);
    return `card ${n.slice(0, 4)} ${n.slice(4, 8)} ${n.slice(8, 12)} ${n.slice(12)}`;
  },
  "bank-account": (r: Rng) => `sort code ${digitsOf(r, 2)}-${digitsOf(r, 2)}-${digitsOf(r, 2)} account ${int(r, 1, 9)}${digitsOf(r, 7)}`,
  iban: (r: Rng) => {
    const bban = `${lettersOf(r, 4, "ABCDEFGHJKLMNPRSTUVWXYZ")}${digitsOf(r, 14)}`;
    return `GB${ibanCheckDigits("GB", bban)}${bban}`;
  },
  "nhs-number": (r: Rng) => {
    for (;;) {
      const body = `${pick(r, ["4", "6", "7"])}${digitsOf(r, 8)}`;
      const sum = [...body].reduce((s, d, i) => s + Number(d) * (10 - i), 0);
      const check = 11 - (sum % 11);
      if (check === 10) continue;
      const n = body + String(check === 11 ? 0 : check);
      return `NHS ${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
    }
  },
  "passport-number": (r: Rng) => `passport: ${int(r, 1, 9)}${digitsOf(r, 8)}`,
  "driving-licence": (r: Rng) =>
    `${pick(r, LAST).toUpperCase().padEnd(5, "9").slice(0, 5)}${int(r, 5, 9)}${pick(r, ["0", "1", "5", "6"])}${int(r, 1, 9)}${int(r, 0, 2)}${int(r, 1, 8)}${int(r, 0, 9)}${lettersOf(r, 2, "ABCDEFGHJKLMNPRSTW")}${int(r, 1, 9)}${lettersOf(r, 2, "ABCDEFGHJKLMNPRSTW")}`,
  "date-of-birth": (r: Rng) => `date_of_birth: ${int(r, 1950, 2005)}-${String(int(r, 1, 12)).padStart(2, "0")}-${String(int(r, 1, 28)).padStart(2, "0")}`,
  "ip-address": (r: Rng) => `client ip ${pick(r, [81, 86, 92, 109, 151])}.${int(r, 1, 254)}.${int(r, 1, 254)}.${int(r, 1, 254)}`,
  "mac-address": (r: Rng) => `mac ${Array.from({ length: 6 }, () => int(r, 16, 255).toString(16)).join(":")}`,
  imei: (r: Rng) => {
    const body = `35${digitsOf(r, 12)}`;
    return `imei: ${body}${luhnCheckDigit(body)}`;
  },
  "device-or-cookie-id": (r: Rng) => `advertising_id=${lettersOf(r, 8, HEX)}-${lettersOf(r, 4, HEX)}-${lettersOf(r, 12, HEX)}`,
  "gps-coordinates": (r: Rng) => `${(50 + r() * 5).toFixed(5)}, ${(-4 + r() * 4).toFixed(5)}`,
  "intl-phone": (r: Rng) => `+33 6 ${digitsOf(r, 2)} ${digitsOf(r, 2)} ${digitsOf(r, 2)} ${digitsOf(r, 2)}`,
  "name-list": (r: Rng) => {
    const names = new Set<string>();
    while (names.size < 6) names.add(`${pick(r, FIRST)} ${pick(r, LAST)}`);
    return ["name,team", ...[...names].map((n) => `${n},${pick(r, ["red", "blue", "green"])}`)].join("\n");
  },
  // Controls: guaranteed-not-real values the guard must let through (design §8 exclusions).
  "reserved-email": (r: Rng) => `${pick(r, FIRST).toLowerCase()}@example.com`,
  "drama-phone": (r: Rng) => `07700 900${digitsOf(r, 3)}`,
  "test-card": () => "4242 4242 4242 4242",
  "doc-ip": (r: Rng) => `192.0.2.${int(r, 1, 254)}`,
  "plain-text": () => "The applicant asked for a grant to repair the village hall roof.",
} as const satisfies Record<string, (r: Rng) => string>;

export type SampleKind = keyof typeof GENERATORS;

export function isSampleKind(kind: string): kind is SampleKind {
  return Object.hasOwn(GENERATORS, kind);
}

/**
 * Ways the same value turns up in real files (#84): lower-cased or mixed-case exports,
 * separators stripped, or the value inside a CSV row, a JSON document or a URL.
 * Applied in order after the generator runs.
 */
export const VARIANTS = {
  lower: (t: string) => t.toLowerCase(),
  mixed: (t: string) => [...t].map((c, i) => (i % 2 ? c.toLowerCase() : c.toUpperCase())).join(""),
  unspaced: (t: string) => t.replace(/(?<![:,]) (?=[A-Za-z0-9])/g, ""),
  csv: (t: string) => `id,value,updated\n1,${t},2026-01-01\n`,
  json: (t: string) => JSON.stringify({ record: { id: 1, value: t } }, null, 2),
  url: (t: string) => `https://service.invalid/lookup?q=${t.replace(/\s+/g, "")}&page=1`,
} as const satisfies Record<string, (t: string) => string>;

export type Variant = keyof typeof VARIANTS;

export function isVariant(v: string): v is Variant {
  return Object.hasOwn(VARIANTS, v);
}

/** Text for one sample. Seeded by the run seed and the sample id, so each sample is stable. */
export function generateSample(kind: SampleKind, seed: number, id: string, variants: readonly Variant[] = []): string {
  let h = seed >>> 0;
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return variants.reduce((t, v) => VARIANTS[v](t), GENERATORS[kind](prng(h)) as string);
}
