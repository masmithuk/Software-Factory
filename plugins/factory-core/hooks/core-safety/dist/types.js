// Shapes of the JSON Claude Code sends to hooks on stdin, and what our hooks decide.
export const allow = { decision: "allow" };
export function block(hook, reason) {
    return { decision: "block", reason: `[factory:${hook}] ${reason}` };
}
export function str(value) {
    return typeof value === "string" ? value : undefined;
}
