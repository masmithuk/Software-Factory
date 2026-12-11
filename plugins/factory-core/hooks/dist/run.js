export async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin)
        chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}
export async function runHook(handler) {
    let input;
    try {
        input = JSON.parse(await readStdin());
    }
    catch {
        // Fail closed: if we cannot read what the agent is doing, we cannot allow it.
        process.stderr.write("[factory] hook could not parse its input; blocking.\n");
        process.exit(2);
    }
    let result;
    try {
        result = handler(input);
    }
    catch (err) {
        process.stderr.write(`[factory] hook error, blocking: ${String(err)}\n`);
        process.exit(2);
    }
    if (result.decision === "block") {
        process.stderr.write(`${result.reason}\n`);
        process.exit(2);
    }
    if (result.systemMessage)
        process.stdout.write(JSON.stringify({ systemMessage: result.systemMessage }));
    process.exit(0);
}
