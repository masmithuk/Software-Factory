// The tools a session may use, and how each guard treats them (ADR 0016).
// Deny by default: a tool that isn't listed here is refused by every guard, so a new, renamed or
// MCP tool can't skip one. To allow a tool, work out what it can read, write, run or start, give it
// the kind whose checks cover that, and add a test. Names: code.claude.com/docs/en/tools-reference
// Keep identical copies in core-safety and data-guard (a test checks this). No imports.

export type ToolKind =
  /** Runs `command` in a POSIX shell, inside the OS sandbox. */
  | "shell"
  /** Writes one file, outside the sandbox. */
  | "write"
  /** Reads or searches files. */
  | "read"
  /** Starts or resumes a model run, so the cost cap applies. */
  | "dispatch"
  /** Sends its input to the web. */
  | "network"
  /** Session bookkeeping: no files, commands, network or model runs of its own. */
  | "session";

const TOOLS = new Map<string, ToolKind>([
  ["Bash", "shell"],
  ["Monitor", "shell"],
  ["Write", "write"],
  ["Edit", "write"],
  ["MultiEdit", "write"],
  ["NotebookEdit", "write"],
  ["Read", "read"],
  ["Grep", "read"],
  ["Glob", "read"],
  ["Agent", "dispatch"],
  ["Task", "dispatch"], // Agent's older name
  ["SendMessage", "dispatch"], // can resume a subagent
  ["Skill", "dispatch"], // a skill can run as a subagent
  ["WebFetch", "network"],
  ["WebSearch", "network"],
  ["AskUserQuestion", "session"],
  ["EnterPlanMode", "session"],
  ["ExitPlanMode", "session"],
  ["ListAgents", "session"],
  ["ReportFindings", "session"],
  ["SubagentHandback", "session"],
  ["TaskCreate", "session"],
  ["TaskGet", "session"],
  ["TaskList", "session"],
  ["TaskOutput", "session"],
  ["TaskStop", "session"],
  ["TaskUpdate", "session"],
  ["TodoWrite", "session"],
  ["ToolSearch", "session"],
  ["WaitForMcpServers", "session"],
]);

/** Tools left out on purpose, and why. They are refused like any other unlisted tool. */
const REFUSED = new Map<string, string>([
  ["PowerShell", "the guards can't read PowerShell commands; use Bash"],
  ["Workflow", "one call starts many model runs that the cost cap can't check one by one; use Agent"],
  ["CronCreate", "it starts model work later, when the cost cap may already be reached"],
  ["ScheduleWakeup", "it starts model work later, when the cost cap may already be reached"],
  ["RemoteTrigger", "it starts model work outside this session, where the guards don't run"],
  ["EnterWorktree", "factory sessions must run in a normal clone (ADR 0014)"],
  ["REPL", "the guards can't read what its code does"],
]);

export const toolsOfKind = (kind: ToolKind): string[] => [...TOOLS].filter(([, k]) => k === kind).map(([name]) => name);

const PATH_FIELD = new Map([["NotebookEdit", "notebook_path"]]);

/** The input field holding the path a `write` tool writes to. */
export const writePathField = (tool: string): string => PATH_FIELD.get(tool) ?? "file_path";

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

export type ToolCheck = { ok: true; tool: string; kind: ToolKind; input: Record<string, unknown> } | { ok: false; reason: string };

/**
 * What kind of tool call this is, or why no guard can vouch for it: the tool isn't listed, or the
 * part of its input the guards judge is missing. Every PreToolUse guard calls this first.
 */
export function checkTool(tool: unknown, toolInput: unknown): ToolCheck {
  const refuse = (why: string): ToolCheck => ({
    ok: false,
    reason: `Blocked ${isText(tool) ? tool : "a tool with no name"}: ${why}. Guards refuse what they can't check (ADR 0016). Do not work around this; tell a human if the tool is needed.`,
  });
  const kind = typeof tool === "string" ? TOOLS.get(tool) : undefined;
  if (typeof tool !== "string" || !kind) {
    return refuse(REFUSED.get(String(tool)) ?? "it is not on the factory's list of checked tools");
  }
  if (typeof toolInput !== "object" || toolInput === null || Array.isArray(toolInput)) return refuse("its input can't be read");
  const input = toolInput as Record<string, unknown>;
  if (kind === "shell" && !isText(input.command)) return refuse("it has no shell command to check");
  if (kind === "shell" && input.ws !== undefined) return refuse("only shell commands can be checked, not sockets");
  if (kind === "write" && !isText(input[writePathField(tool)])) return refuse("it doesn't say which file it writes");
  if (tool === "Read" && !isText(input.file_path)) return refuse("it doesn't say which file it reads");
  // A worktree or a remote machine is somewhere the sandbox settings or the guards don't reach (ADR 0014).
  if (kind === "dispatch" && input.isolation !== undefined) return refuse("an isolated agent runs where the guards can't cover it");
  return { ok: true, tool, kind, input };
}

/** Every string in a tool's input, one per line, leaving out the named fields at any depth. */
export function inputText(value: unknown, skip: readonly string[] = []): string {
  const parts: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!skip.includes(k)) walk(x);
  };
  walk(value);
  return parts.join("\n");
}
