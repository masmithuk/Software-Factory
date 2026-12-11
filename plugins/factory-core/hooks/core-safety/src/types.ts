// Shapes of the JSON Claude Code sends to hooks on stdin, and what our hooks decide.

export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  stop_hook_active?: boolean;
}

export type HookResult =
  | { decision: "allow"; systemMessage?: string }
  | { decision: "block"; reason: string };

export const allow: HookResult = { decision: "allow" };

export function block(hook: string, reason: string): HookResult {
  return { decision: "block", reason: `[factory:${hook}] ${reason}` };
}

/** Tools that write files, and the input field holding the target path. */
export const FILE_TOOLS: Record<string, string> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
