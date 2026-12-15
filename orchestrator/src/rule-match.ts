// Path matching for rules that make a change stricter: high paths, gate config, never-paths (#152).
// A path counts if it matches as written, or once letter case, Unicode form and invisible characters are ignored,
// because some file systems treat such names as the same file. Use it only where a match raises the tier or
// refuses a change. Rules that lower the tier (`low`, `size_exclude`) use the exact `matchesGlob`.
import { matchesGlob } from "./glob.js";

/** One spelling for names that differ only by case, Unicode form or invisible characters. */
export const foldPath = (path: string): string =>
  path.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toUpperCase().toLowerCase().normalize("NFKC");

export const matchesStrictRule = (path: string, glob: string): boolean =>
  matchesGlob(path, glob) || matchesGlob(foldPath(path), foldPath(glob));
