// Pattern detectors for real-looking personal data (design §8).
// Rule: when unsure whether data is test or real, treat it as real.
// Letter-and-digit identifiers match in any case: exports are often lower-cased (#97).
// Only values that are guaranteed not to be real (reserved/documentation ranges,
// published test numbers) are skipped. Matched values are never returned or logged.
const digits = (s) => s.replace(/\D/g, "");
export function luhnValid(num) {
    const d = digits(num);
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
        let n = Number(d[d.length - 1 - i]);
        if (i % 2 === 1) {
            n *= 2;
            if (n > 9)
                n -= 9;
        }
        sum += n;
    }
    return d.length > 0 && sum % 10 === 0;
}
export function nhsValid(num) {
    const d = digits(num);
    if (d.length !== 10)
        return false;
    let sum = 0;
    for (let i = 0; i < 9; i++)
        sum += Number(d[i]) * (10 - i);
    const check = 11 - (sum % 11);
    if (check === 10)
        return false;
    return (check === 11 ? 0 : check) === Number(d[9]);
}
export function ibanValid(iban) {
    const s = iban.replace(/\s/g, "").toUpperCase();
    const rearranged = s.slice(4) + s.slice(0, 4);
    let remainder = 0;
    for (const ch of rearranged) {
        const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
        for (const c of v)
            remainder = (remainder * 10 + Number(c)) % 97;
    }
    return remainder === 1;
}
// Published test card numbers (card schemes / payment providers).
const TEST_CARDS = new Set([
    "4242424242424242", "4000056655665556", "4111111111111111", "4012888888881881",
    "5555555555554444", "2223003122003222", "5200828282828210", "5105105105105100",
    "378282246310005", "371449635398431", "6011111111111117", "3056930009020004",
]);
// Published example IBANs (ECBS / bank documentation).
const EXAMPLE_IBANS = new Set(["GB82WEST12345698765432", "GB29NWBK60161331926819"]);
// Ofcom ranges reserved for drama and documentation (digits, national format).
const OFCOM_DRAMA_PREFIXES = [
    "07700900", "01632960", "02079460", "01134960", "01144960", "01154960",
    "01164960", "01174960", "01184960", "01214960", "01314960", "01414960",
    "01514960", "01614960", "02890180", "02920180", "01914980", "08081570", "09098790",
];
function ukNational(phone) {
    const d = digits(phone);
    return d.startsWith("44") ? `0${d.slice(2)}` : d;
}
const RESERVED_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
function ipv4Reserved(ip) {
    const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
    return ((a === 192 && b === 0 && c === 2) || // TEST-NET-1
        (a === 198 && b === 51 && c === 100) || // TEST-NET-2
        (a === 203 && b === 0 && c === 113) || // TEST-NET-3
        a === 10 || a === 127 || a === 0 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 169 && b === 254) ||
        a >= 224 // multicast, reserved, broadcast
    );
}
const MAC = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i;
function ipv6Reserved(ip) {
    const s = ip.toLowerCase();
    return (s === "::1" || s === "::" ||
        s.startsWith("2001:db8:") || s.startsWith("2001:0db8:") || // documentation
        /^fe[89ab][0-9a-f]:/.test(s) || // link-local
        /^f[cd][0-9a-f]{2}:/.test(s) // unique local
    );
}
const DETECTORS = [
    {
        type: "ni-number",
        confidence: "high",
        // HMRC rules: no D,F,I,Q,U,V first; no D,F,I,O,Q,U,V second; banned prefixes.
        pattern: /\b(?!BG|GB|NK|KN|TN|NT|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/gi,
    },
    {
        type: "email",
        confidence: "high",
        pattern: /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g,
        accept: (m) => !RESERVED_EMAIL_DOMAIN.test(m[1] ?? ""),
    },
    {
        type: "uk-phone",
        confidence: "high",
        pattern: /(?<![\d+])(?:\+44\s?\(?0?\)?\s?|0)(?:7\d{3}\s?\d{3}\s?\d{3}|[1-3]\d{1,4}\s?\d{3,4}\s?\d{3,4}|8\d{2}\s?\d{3}\s?\d{4})(?!\d)/g,
        accept: (m) => {
            const n = ukNational(m[0]);
            return n.length >= 10 && n.length <= 11 && !OFCOM_DRAMA_PREFIXES.some((p) => n.startsWith(p));
        },
    },
    {
        type: "intl-phone",
        confidence: "uncertain",
        pattern: /(?<![\w+])\+(?!44)[1-9]\d{0,2}[\s-]?\(?\d{1,4}\)?(?:[\s-]?\d{2,4}){2,4}(?!\d)/g,
        accept: (m) => digits(m[0]).length >= 9,
    },
    {
        type: "uk-postcode",
        confidence: "high",
        pattern: /\b(?:GIR ?0AA|[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]? ?\d[ABD-HJLNP-UW-Z]{2})\b/gi,
    },
    {
        type: "vehicle-reg",
        confidence: "uncertain",
        // Current GB format: two letters, age identifier, three letters (no I, Q).
        pattern: /\b[A-HJ-PR-Y][A-HJ-PR-Y](?:0[2-9]|[1-6]\d|7[0-4]|5[1-9]|[6-9]\d) ?[A-HJ-PR-Z]{3}\b/gi,
    },
    {
        type: "card-number",
        confidence: "high",
        pattern: /(?<![\d-])[2-6]\d{3}(?:[ -]?\d){9,15}(?![\d-])/g,
        accept: (m) => {
            const d = digits(m[0]);
            return d.length >= 13 && d.length <= 19 && luhnValid(d) && !TEST_CARDS.has(d);
        },
    },
    {
        type: "bank-account",
        confidence: "uncertain",
        // Sort code with an 8-digit account number close by.
        pattern: /\b\d{2}-\d{2}-\d{2}\b[^\n]{0,40}?\b\d{8}\b|\b\d{8}\b[^\n]{0,40}?\b\d{2}-\d{2}-\d{2}\b/g,
    },
    {
        type: "iban",
        confidence: "high",
        pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/gi,
        accept: (m) => {
            const s = m[0].replace(/\s/g, "").toUpperCase();
            return ibanValid(s) && !EXAMPLE_IBANS.has(s);
        },
    },
    {
        type: "nhs-number",
        confidence: "high",
        // Issued ranges start 4, 6 or 7; 999 is the NHS test range (not matched).
        pattern: /(?<![\d-])[467]\d{2}[ -]?\d{3}[ -]?\d{4}(?![\d-])/g,
        accept: (m) => nhsValid(m[0]),
    },
    {
        type: "passport-number",
        confidence: "high",
        pattern: /passport[\w ]{0,15}?["']?\s*[:=]?\s*["']?[A-Z]{0,2}\d{7,9}\b/gi,
    },
    {
        type: "driving-licence",
        confidence: "high",
        pattern: /\b[A-Z9]{5}\d[0156]\d[0-3]\d\d[A-Z9]{2}\d[A-Z]{2}\b/gi,
    },
    {
        type: "date-of-birth",
        confidence: "high",
        pattern: /\b(?:dob|d\.o\.b|date[_ -]?of[_ -]?birth|birth[_ -]?date|birthday)["']?\s*[:=,]?\s*["']?\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}/gi,
    },
    {
        type: "ip-address",
        confidence: "uncertain",
        pattern: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g,
        accept: (m) => !ipv4Reserved(m[0]),
    },
    {
        type: "ip-address",
        confidence: "uncertain",
        pattern: /(?<![\w:])(?:[0-9a-f]{1,4}:){2,7}(?::|[0-9a-f]{1,4})(?::[0-9a-f]{1,4}){0,6}(?![\w:])/gi,
        accept: (m) => {
            const s = m[0];
            if (MAC.test(s) || ipv6Reserved(s))
                return false;
            // Avoid times like 12:30:45 — need a hex letter or "::" and 3+ colons.
            return (s.match(/:/g) ?? []).length >= 3 && (/[a-f]/i.test(s) || s.includes("::"));
        },
    },
    {
        type: "mac-address",
        confidence: "high",
        pattern: /\b[0-9A-Fa-f]{2}(?:([:-])[0-9A-Fa-f]{2})(?:\1[0-9A-Fa-f]{2}){4}\b/g,
        accept: (m) => {
            const s = m[0].toLowerCase().replace(/-/g, ":");
            return s !== "00:00:00:00:00:00" && s !== "ff:ff:ff:ff:ff:ff" && !s.startsWith("00:00:5e:00:53:");
        },
    },
    {
        type: "imei",
        confidence: "high",
        pattern: /\bimei["']?\s*[:=]?\s*["']?(\d{15})\b/gi,
        accept: (m) => luhnValid(m[1] ?? ""),
    },
    {
        type: "device-or-cookie-id",
        confidence: "uncertain",
        pattern: /\b(?:device[_-]?id|idfa|idfv|gaid|aaid|advertising[_-]?id|ad[_-]?id|cookie[_-]?id|visitor[_-]?id|client[_-]?id|_ga|_gid|_fbp)["']?\s*[:=]\s*["']?([A-Za-z0-9._-]{8,})/gi,
        accept: (m) => !/^[0.-]+$/.test(m[1] ?? ""),
    },
    {
        type: "gps-coordinates",
        confidence: "uncertain",
        pattern: /(?<![\d.])-?\d{1,2}\.\d{4,},\s*-?\d{1,3}\.\d{4,}(?![\d.])/g,
        accept: (m) => {
            const [lat = 999, lon = 999] = m[0].split(",").map((v) => Number(v.trim()));
            return Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
        },
    },
    {
        type: "gps-coordinates",
        confidence: "uncertain",
        pattern: /\b(?:lat|latitude|lng|lon|long|longitude)["']?\s*[:=]\s*["']?-?\d{1,3}\.\d{3,}/gi,
    },
];
// A name standing alone as a field (CSV cell, JSON string, list item).
const NAME_FIELD = /(?:^|[,\t;|"]|^\s*[-*]\s)\s*([A-Z][a-z]+(?:['-][A-Z]?[a-z]+)?(?: [A-Z][a-z]+(?:['-][A-Z]?[a-z]+)?){1,2})\s*(?=$|[,\t;|"])/gm;
export const NAME_LIST_THRESHOLD = 5;
function lineAt(text, index) {
    let line = 1;
    for (let i = 0; i < index; i++)
        if (text.charCodeAt(i) === 10)
            line++;
    return line;
}
export function scanText(text) {
    const findings = [];
    const seen = new Set();
    const add = (type, confidence, index) => {
        const line = lineAt(text, index);
        const key = `${type}:${line}`;
        if (seen.has(key))
            return;
        seen.add(key);
        findings.push({ type, confidence, line });
    };
    for (const det of DETECTORS) {
        det.pattern.lastIndex = 0;
        for (const m of text.matchAll(det.pattern)) {
            if (!det.accept || det.accept(m))
                add(det.type, det.confidence, m.index ?? 0);
        }
    }
    const names = new Map();
    for (const m of text.matchAll(NAME_FIELD)) {
        const name = m[1];
        if (name && !names.has(name))
            names.set(name, m.index ?? 0);
    }
    if (names.size >= NAME_LIST_THRESHOLD) {
        add("name-list", "uncertain", [...names.values()][0] ?? 0);
    }
    return findings.sort((a, b) => a.line - b.line);
}
// Files whose contents can't be scanned as text. Treated as live unless excluded.
export const MEDIA_EXTENSIONS = new Set([
    "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "svg",
    "mp4", "mov", "avi", "mkv", "webm", "m4v", "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus",
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "msg", "eml", "pst", "zip",
]);
