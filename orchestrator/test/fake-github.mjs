// A tiny fake of GitHub's issue-comment API for the review job's tests (#132, #133). A separate process,
// because the Actions emulator runs steps synchronously. Usage: node fake-github.mjs <db.json>; prints its port.
// Comments are stored in <db.json> as { "<issue>": [{ id, body, user: { login } }] }, so tests can seed and read them.
// Everything it creates is by github-actions[bot], as with the real workflow token.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const db = process.argv[2];
const load = () => (existsSync(db) ? JSON.parse(readFileSync(db, "utf8")) : {});
const save = (d) => writeFileSync(db, JSON.stringify(d));

const server = createServer((req, res) => {
  let text = "";
  req.on("data", (c) => (text += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://localhost");
    const send = (code, v) => res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    const d = load();
    const list = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(url.pathname);
    const one = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(url.pathname);
    if (list && req.method === "GET") {
      const size = Number(url.searchParams.get("per_page") ?? 30);
      const page = Number(url.searchParams.get("page") ?? 1);
      return send(200, (d[list[1]] ?? []).slice((page - 1) * size, page * size));
    }
    if (list && req.method === "POST") {
      const comment = { id: 1 + Object.values(d).flat().length, body: JSON.parse(text).body, user: { login: "github-actions[bot]" } };
      (d[list[1]] ??= []).push(comment);
      save(d);
      return send(201, comment);
    }
    if (one && req.method === "PATCH") {
      const comment = Object.values(d).flat().find((c) => c.id === Number(one[1]));
      if (!comment) return send(404, {});
      comment.body = JSON.parse(text).body;
      save(d);
      return send(200, comment);
    }
    return send(404, {});
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
