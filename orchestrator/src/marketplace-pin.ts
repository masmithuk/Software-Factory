// Does an app repo's .claude/settings.json take the factory plugin from the pinned release (#147, ADR 0018)?
// Every marketplace is compared, however its source is written. What can't be read, or could mean two things, is
// refused. Pure: `bin/marketplace-pin.ts` reads the file. It was jq in the workflows, until two versions of jq read
// the same filter differently (#165).

/** The release the workflow's pin check verified. */
export interface FactoryPin {
  /** `owner/name` */
  repo: string;
  /** FACTORY_REF: a release tag, or the full commit SHA of one. */
  ref: string;
  /** The release's commit. */
  sha: string;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** The source kinds Claude Code can fetch a marketplace from. */
const KINDS = ["github", "git", "url", "npm", "file", "directory", "settings"];
const FACTORY_PLUGIN = /^factory-(?:core|enterprise)(?:@|$)/i;
/** `owner/name` as GitHub allows it. It doesn't allow a name that ends in .git. */
const REPO = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)(?!.*\.git$)[a-z0-9._-]+$/i;
/** The three plain ways to write a GitHub repo's address. */
const GITHUB_URL = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/;
/** An address another program may read differently: escapes, spaces, non-ASCII, backslashes, `//` or dot segments in the path. */
const UNCLEAR = /[^!-~]|[%\\]|[^:]\/\/|\/\.{1,2}(?:\/|$)/;

/** Every string inside a value. */
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return typeof v === "object" && v !== null ? Object.values(v).flatMap(strings) : [];
}

/** Whether any text in it names the repo, with every separator read as "/". */
function names(v: unknown, repo: string): boolean {
  return strings(v).some((s) => {
    const path = `/${s.toLowerCase().replace(/[^a-z0-9._-]+/g, "/")}/`;
    return path.includes(`/${repo}/`) || path.includes(`/${repo}.git/`);
  });
}

type Verdict = "pinned" | "unrelated" | { problem: string };

/** One marketplace: the factory at the pin, nothing to do with the factory, or a problem. */
function judge(name: string, entry: unknown, pin: FactoryPin): Verdict {
  const repo = pin.repo.toLowerCase();
  const unreadable: Verdict = { problem: `has a marketplace ${name} whose source can not be read.` };
  const unclear: Verdict = { problem: `gives marketplace ${name} an address that can not be compared with the pin. Write it plainly.` };
  if (!isObject(entry) || !isObject(entry.source)) return unreadable;
  const s = entry.source;
  if (typeof s.source !== "string" || !KINDS.includes(s.source)) return unreadable;

  let at: string | undefined;
  if (s.source === "github") {
    if (typeof s.repo !== "string") return unreadable;
    if (!REPO.test(s.repo)) return unclear;
    at = s.repo.toLowerCase();
  } else if (s.source === "git" || s.source === "url") {
    if (typeof s.url !== "string" || s.url === "") return unreadable;
    if (UNCLEAR.test(s.url)) return unclear;
    if (s.source === "git") {
      at = GITHUB_URL.exec(s.url.toLowerCase())?.[1];
      if (at !== undefined && !REPO.test(at)) return unclear;
    }
  }
  if (at !== repo) {
    return names(entry, repo)
      ? { problem: `names the factory repo in marketplace ${name} in a form that can not be pinned. Use source github, repo and ref.` }
      : "unrelated";
  }
  if (s.ref !== pin.ref) {
    const ref = typeof s.ref === "string" && s.ref ? s.ref : "(none)";
    return { problem: `pins the factory plugin to ${ref} in marketplace ${name}, but FACTORY_REF is ${pin.ref}. Pin both to the same release.` };
  }
  if (s.sha !== undefined && s.sha !== pin.sha) return { problem: `pins marketplace ${name} to a commit that is not release ${pin.ref}.` };
  return "pinned";
}

/** Why these settings may not be used with the pin. Empty: they may. Throws if the pin itself isn't one. */
export function marketplacePinProblems(settings: unknown, pin: FactoryPin): string[] {
  if (!REPO.test(pin.repo)) throw new Error("the factory repo must look like owner/name");
  if (!/^(?:v\d+\.\d+\.\d+|[0-9a-f]{40})$/.test(pin.ref)) throw new Error("the pinned ref must be vX.Y.Z or a full commit SHA");
  if (!/^[0-9a-f]{40}$/.test(pin.sha)) throw new Error("the pinned commit must be a full SHA");

  if (!isObject(settings)) return ["is not a settings object."];
  const { extraKnownMarketplaces: markets = {}, enabledPlugins: plugins = {} } = settings;
  if (!isObject(markets)) return ["has an extraKnownMarketplaces that can not be read."];
  if (!isObject(plugins)) return ["has an enabledPlugins that can not be read."];

  const problems: string[] = [];
  const pinned = new Set<string>();
  for (const [name, entry] of Object.entries(markets)) {
    const v = judge(name, entry, pin);
    if (v === "pinned") pinned.add(name);
    else if (v !== "unrelated") problems.push(v.problem);
  }
  // A plugin names its marketplace: `factory-core@<name>`. That name must be one just found to be pinned.
  for (const [key, on] of Object.entries(plugins)) {
    if (on === false || !FACTORY_PLUGIN.test(key)) continue;
    const name = key.split("@").slice(1).join("@");
    if (!pinned.has(name)) problems.push(`enables ${key}, but marketplace ${name || "(none)"} is not the factory repo at the pinned release.`);
  }
  return problems;
}

/** JSON in which no object has the same key twice: which one counts depends on the reader. Throws otherwise. */
export function parseStrictJson(text: string): unknown {
  const data: unknown = JSON.parse(text);
  // It parses, so the tokens are well formed. Each open object has a set of its keys; an array has none.
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g) ?? [];
  const open: (Set<string> | undefined)[] = [];
  tokens.forEach((t, i) => {
    if (t === "{") open.push(new Set());
    else if (t === "[") open.push(undefined);
    else if (t === "}" || t === "]") open.pop();
    else if (t !== ":" && tokens[i + 1] === ":") {
      const key = JSON.parse(t) as string;
      if (open.at(-1)!.has(key)) throw new Error("a key is given twice");
      open.at(-1)!.add(key);
    }
  });
  return data;
}
