// Reads token usage from a Claude Code session transcript (JSONL, one event per line).
// Only numbers, model ids and message ids are read; message content is never touched.
//
// Assistant events carry `message.id`, `message.model` and `message.usage`
// (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`).
// One API message can span several lines (one per content block) repeating the same usage,
// so lines are merged per message id, keeping the largest value of each field.
/** Placeholder model Claude Code uses for locally generated messages (errors, interrupts); never billed. */
const SYNTHETIC_MODEL = "<synthetic>";
const count = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
function readTokens(usage) {
    if (!usage || typeof usage !== "object")
        return undefined;
    const u = usage;
    const input = count(u.input_tokens);
    const output = count(u.output_tokens);
    if (input === undefined || output === undefined)
        return undefined;
    return {
        input,
        output,
        cache_read: count(u.cache_read_input_tokens) ?? 0,
        cache_write: count(u.cache_creation_input_tokens) ?? 0,
    };
}
const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
export function readTranscriptUsage(text, options = {}) {
    const skip = options.skipIds ?? new Set();
    const messages = new Map();
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim())
            continue;
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            continue; // a torn final line or a non-JSON line is not an assistant message
        }
        if (!event || typeof event !== "object" || event.type !== "assistant")
            continue;
        if (event.isSidechain === true && !options.includeSidechain)
            continue;
        const msg = (event.message && typeof event.message === "object" ? event.message : {});
        const model = str(msg.model) ?? "unknown";
        if (model === SYNTHETIC_MODEL)
            continue;
        const id = str(msg.id) ?? str(event.requestId) ?? str(event.uuid);
        if (!id || skip.has(id))
            continue;
        const tokens = readTokens(msg.usage);
        const seen = messages.get(id);
        if (!seen) {
            messages.set(id, { model, ...(tokens ? { tokens } : {}) });
        }
        else if (tokens) {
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
    const byModel = new Map();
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
