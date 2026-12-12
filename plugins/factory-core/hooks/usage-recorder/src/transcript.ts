// Reads token usage from a Claude Code session transcript (JSONL, one event per line).
// Only numbers, model ids and message ids are read; message content is never touched.
//
// Assistant events carry `message.id`, `message.model` and `message.usage`
// (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`).
// One API message can span several lines (one per content block) repeating the same usage,
// so lines are merged per message id, keeping the largest value of each field.

export interface Tokens {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface ModelUsage extends Tokens {
  model: string;
}

export interface TranscriptUsage {
  /** Usage per model for messages not seen before, in first-seen order. */
  byModel: ModelUsage[];
  /** Ids of every new assistant message, with or without usage, to skip next time. */
  ids: string[];
  /** New assistant messages whose usage could not be read. */
  unreadable: number;
}

export interface ReadOptions {
  /** Message ids already recorded by an earlier Stop in the same session. */
  skipIds?: ReadonlySet<string>;
  /** Count sidechain (subagent) events. Off for the main session: subagents record their own runs. */
  includeSidechain?: boolean;
}

/** Placeholder model Claude Code uses for locally generated messages (errors, interrupts); never billed. */
const SYNTHETIC_MODEL = "<synthetic>";

const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;

function readTokens(usage: unknown): Tokens | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const input = count(u.input_tokens);
  const output = count(u.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    cache_read: count(u.cache_read_input_tokens) ?? 0,
    cache_write: count(u.cache_creation_input_tokens) ?? 0,
  };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

export function readTranscriptUsage(text: string, options: ReadOptions = {}): TranscriptUsage {
  const skip = options.skipIds ?? new Set<string>();
  const messages = new Map<string, { model: string; tokens?: Tokens }>();

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a torn final line or a non-JSON line is not an assistant message
    }
    if (!event || typeof event !== "object" || event.type !== "assistant") continue;
    if (event.isSidechain === true && !options.includeSidechain) continue;
    const msg = (event.message && typeof event.message === "object" ? event.message : {}) as Record<string, unknown>;
    const model = str(msg.model) ?? "unknown";
    if (model === SYNTHETIC_MODEL) continue;
    const id = str(msg.id) ?? str(event.requestId) ?? str(event.uuid);
    if (!id || skip.has(id)) continue;

    const tokens = readTokens(msg.usage);
    const seen = messages.get(id);
    if (!seen) {
      messages.set(id, { model, ...(tokens ? { tokens } : {}) });
    } else if (tokens) {
      seen.tokens = seen.tokens
        ? {
            input: Math.max(seen.tokens.input, tokens.input),
            output: Math.max(seen.tokens.output, tokens.output),
            cache_read: Math.max(seen.tokens.cache_read, tokens.cache_read),
            cache_write: Math.max(seen.tokens.cache_write, tokens.cache_write),
          }
        : tokens;
    }
  }

  const byModel = new Map<string, ModelUsage>();
  let unreadable = 0;
  for (const { model, tokens } of messages.values()) {
    if (!tokens) {
      unreadable += 1;
      continue;
    }
    const m = byModel.get(model) ?? { model, input: 0, output: 0, cache_read: 0, cache_write: 0 };
    m.input += tokens.input;
    m.output += tokens.output;
    m.cache_read += tokens.cache_read;
    m.cache_write += tokens.cache_write;
    byModel.set(model, m);
  }
  return { byModel: [...byModel.values()], ids: [...messages.keys()], unreadable };
}
