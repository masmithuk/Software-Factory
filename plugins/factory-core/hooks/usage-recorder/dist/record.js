// Stop / SubagentStop: turn the finished run's transcript usage into usage-entry rows (#52, design §11)
// and append them to the usage log, outside the project (usage-log.ts, #142). Rows hold numbers and ids only, never content.
// Cap checks and work-item state stay with the orchestrator, which reads the same log.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readTranscriptUsage } from "./transcript.js";
import { factoryHome, usageLogFile } from "./usage-log.js";
import { activeWorkItem, findRepoRoot } from "./work-item.js";
export const STAGES = ["intake", "plan", "build", "checks", "risk", "review", "fix", "gate", "provenance", "digest", "other"];
/** factory-core subagents and the stage their runs count as; anything else is `other`. */
const AGENT_STAGES = { reviewer: "review", fixer: "fix", planner: "plan", builder: "build" };
/** Message ids already recorded per transcript. They decide which runs are logged, so they live beside the log. */
export function fileIdStore(dir = join(factoryHome(), "recorded")) {
    const file = (key) => join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
    return {
        load: (key) => {
            try {
                const ids = JSON.parse(readFileSync(file(key), "utf8"));
                return new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === "string") : []);
            }
            catch {
                return new Set();
            }
        },
        save: (key, ids) => {
            mkdirSync(dir, { recursive: true });
            writeFileSync(file(key), JSON.stringify([...ids]));
        },
    };
}
export const defaultDeps = () => ({
    now: () => new Date(),
    store: fileIdStore(),
    readFile: (p) => readFileSync(p, "utf8"),
    env: process.env,
});
/** An agent type as a safe, short identifier (e.g. "factory-core:reviewer" -> "reviewer"). */
function agentName(agentType) {
    const name = agentType?.split(":").pop()?.trim();
    return name && /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : undefined;
}
function stageFor(input, env) {
    const fromEnv = env.FACTORY_STAGE;
    if (fromEnv && STAGES.includes(fromEnv))
        return fromEnv;
    const agent = agentName(input.agent_type)?.toLowerCase();
    return (agent && AGENT_STAGES[agent]) || "other";
}
/** Works out the rows for one finished run. Pure apart from `deps`; writes nothing. */
export function planRows(input, deps) {
    const flags = [];
    // The same repo the cost-cap hook checks, even if the session has moved into another one.
    const root = findRepoRoot(deps.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
    if (!root)
        return { rows: [], flags: ["No git repository found from the hook's working folder; usage not recorded."] };
    const workItem = activeWorkItem(root);
    if (!workItem) {
        return {
            root,
            rows: [],
            flags: ["Could not tell which work item this run belongs to (no id in .factory/state/work-item.json, no number in the branch name); usage not recorded."],
        };
    }
    const subagent = input.hook_event_name === "SubagentStop";
    const name = agentName(input.agent_type);
    const base = {
        timestamp: deps.now().toISOString(),
        work_item: workItem,
        stage: stageFor(input, deps.env),
        task: subagent ? (name ?? "subagent") : "session",
    };
    const unknown = (why) => {
        flags.push(`${why} Recorded as usage_unknown.`);
        return { ...base, model: "unknown", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, outcome: "usage_unknown" };
    };
    // A subagent's run lives in its own transcript; without it we can't separate it from the main session.
    const path = subagent ? input.agent_transcript_path : input.transcript_path;
    if (!path)
        return { root, rows: [unknown(subagent ? "SubagentStop gave no agent transcript path." : "Stop gave no transcript path.")], flags };
    let text;
    try {
        text = deps.readFile(path);
    }
    catch {
        return { root, rows: [unknown("Could not read the transcript.")], flags };
    }
    // Stop fires after every turn and the main transcript keeps growing, so skip messages already recorded.
    const key = `${input.session_id ?? ""}\n${path}`;
    const seen = deps.store.load(key);
    const usage = readTranscriptUsage(text, { skipIds: seen, includeSidechain: subagent });
    const rows = usage.byModel.map(({ model, ...tokens }) => ({ ...base, model, tokens, outcome: "ok" }));
    if (usage.unreadable > 0)
        rows.push(unknown(`${usage.unreadable} message(s) in the transcript had no readable usage.`));
    if (usage.ids.length === 0 && seen.size === 0)
        rows.push(unknown("The transcript held no assistant messages."));
    return { root, rows, flags, commit: { key, ids: new Set([...seen, ...usage.ids]) } };
}
/** Appends the planned rows (one JSON line each) and remembers which messages are done. */
export function writePlan(plan, store) {
    if (!plan.root || plan.rows.length === 0) {
        if (plan.commit)
            store.save(plan.commit.key, plan.commit.ids);
        return;
    }
    const file = usageLogFile(plan.root);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, plan.rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
    if (plan.commit)
        store.save(plan.commit.key, plan.commit.ids);
}
