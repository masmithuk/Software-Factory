// Reads a unified diff by its structure, never by how a line looks (#154, ADR 0015). Each hunk header says how many
// lines follow, so added or removed text that resembles a header stays text. A diff that doesn't add up throws:
// callers decide risk tiers and review scope from this, so a misread must stop the job, not lower the tier.

export interface DiffSection {
  /** Path before and after. The same unless git detected a rename or copy. */
  old_path: string;
  path: string;
  /** Text of each added line, without the leading `+`. */
  added: string[];
  /** The section exactly as it stands in the diff. */
  text: string;
}

const SECTION = "diff --git ";
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Decodes bytes as UTF-8, or throws. A path we can't read can't be matched against the path rules (#152). */
export function strictUtf8(bytes: Uint8Array, what: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${what} is not valid UTF-8, so it can't be checked against the path rules; rename it`);
  }
}

/** Undoes git's C-style quoting of one path. Unquoted input comes back as it is. */
function unquote(token: string): string {
  if (!token.startsWith('"')) return token;
  const bytes: Buffer[] = [];
  for (const m of token.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/gs)) {
    if (m[1] !== undefined) bytes.push(Buffer.from([parseInt(m[1], 8)]));
    else if (m[2] !== undefined) {
      const code = ESCAPES[m[2]];
      if (code === undefined) throw new Error(`diff: unknown escape in path ${token}`);
      bytes.push(Buffer.from([code]));
    } else bytes.push(Buffer.from(m[0], "utf8"));
  }
  return strictUtf8(Buffer.concat(bytes), `diff: path ${token}`);
}

/** `a/X b/X` → X, when both sides name the same path. Splitting by length works whatever X contains. */
function samePath(names: string): string | undefined {
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/s.exec(names);
  const half = (names.length - 1) / 2;
  const [a, b] = quoted ? [unquote(quoted[1]!), unquote(quoted[2]!)] : [names.slice(0, half), names.slice(half + 1)];
  if (!quoted && names[half] !== " ") return undefined;
  return a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2) ? a.slice(2) : undefined;
}

function sectionPaths(header: string[]): { old_path: string; path: string } {
  const value = (...prefixes: string[]): string | undefined => {
    for (const p of prefixes) {
      const line = header.find((l) => l.startsWith(p));
      if (line !== undefined) return unquote(line.slice(p.length).replace(/\t$/, ""));
    }
    return undefined;
  };
  const from = value("rename from ", "copy from ");
  const to = value("rename to ", "copy to ");
  if (from !== undefined && to !== undefined) return { old_path: from, path: to };
  const same = samePath(header[0]!.slice(SECTION.length));
  if (same !== undefined) return { old_path: same, path: same };
  throw new Error(`diff: can't read the file names in ${JSON.stringify(header[0])}`);
}

/** Splits a git diff into its file sections. Text before the first one (a commit message) is dropped. */
export function parseDiff(diff: string): DiffSection[] {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const sections: DiffSection[] = [];
  let i = lines.findIndex((l) => l.startsWith(SECTION));
  if (i < 0) return [];
  while (i < lines.length) {
    const start = i;
    const added: string[] = [];
    i++;
    while (i < lines.length && !lines[i]!.startsWith(SECTION) && !HUNK.test(lines[i]!)) i++;
    const paths = sectionPaths(lines.slice(start, i));
    while (i < lines.length && !lines[i]!.startsWith(SECTION)) {
      const hunk = HUNK.exec(lines[i]!);
      if (!hunk) {
        // Blank lines at the very end are harmless padding. Anything else is text no hunk accounts for.
        if (lines.slice(i).every((l) => l.trim() === "")) {
          i = lines.length;
          break;
        }
        throw new Error(`diff: unexpected text after a hunk in ${JSON.stringify(paths.path)} (line ${i + 1})`);
      }
      let before = Number(hunk[1] ?? 1);
      let after = Number(hunk[2] ?? 1);
      i++;
      while (before > 0 || after > 0) {
        const line = lines[i++];
        const mark = line === undefined ? undefined : line === "" ? " " : line[0];
        if (mark === " ") {
          before--;
          after--;
        } else if (mark === "-") before--;
        else if (mark === "+") {
          after--;
          added.push(line!.slice(1));
        } else if (mark !== "\\") before = -1;
        if (before < 0 || after < 0) throw new Error(`diff: a hunk in ${JSON.stringify(paths.path)} doesn't match its line counts`);
      }
      while (lines[i]?.startsWith("\\")) i++;
    }
    sections.push({ ...paths, added, text: `${lines.slice(start, i).join("\n")}\n` });
  }
  return sections;
}
