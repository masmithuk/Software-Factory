// Shapes of the JSON Claude Code sends to hooks on stdin, and what our hooks decide.
export const allow = { decision: "allow" };
export function block(hook, reason) {
    return { decision: "block", reason: `[factory:${hook}] ${reason}` };
}
/** Tools that write files, and the input field holding the target path. */
export const FILE_TOOLS = {
    Write: "file_path",
    Edit: "file_path",
    MultiEdit: "file_path",
    NotebookEdit: "notebook_path",
};
export function str(value) {
    return typeof value === "string" ? value : undefined;
}
