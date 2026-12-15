// A tiny fake of GitHub's issue-comment API for the review job's tests (#132, #133). A separate process,
// because the Actions emulator runs steps synchronously. Usage: node fake-github.mjs <db.json>; prints its port.
// Comments are stored in <db.json> as { "<issue>": [{ id, body, user: { login } }] }, so tests can seed and read them.
// Everything it creates is by github-actions[bot], as with the real workflow token.
// Labels, issues and restarted runs (#138) live next to it in <db.json>.issues:
// { labels: { "<issue>": [name] }, issues: [{ number, body, user }], reran: [run], head: "<sha>", permission: "write" }.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const db = process.argv[2];
const load = () => (existsSync(db) ? JSON.parse(readFileSync(db, "utf8")) : {});
const extra = `${db}.issues`;
const loadExtra = () => ({ labels: {}, issues: [], reran: [], head: "1".repeat(40), permission: "write", ...(existsSync(extra) ? JSON.parse(readFileSync(extra, "utf8")) : {}) });
const saveExtra = (x) => writeFileSync(extra, JSON.stringify(x));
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
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const x = loadExtra();
    const bot = { login: "github-actions[bot]" };
    let m;
    if (path === "/issues/comments" && req.method === "GET") return send(200, Object.values(d).flat());
    if (path === "/issues" && req.method === "GET") {
      const label = url.searchParams.get("labels");
      return send(200, Object.entries(x.labels).filter(([, ls]) => ls.includes(label)).map(([number, ls]) => ({
        body: "", user: { login: "synthetic-dev" }, ...x.issues.find((i) => i.number === Number(number)), number: Number(number), labels: ls.map((name) => ({ name })),
      })));
    }
    if (path === "/issues" && req.method === "POST") {
      const i = JSON.parse(text);
      const number = 9000 + x.issues.length;
      x.issues.push({ number, title: i.title, body: i.body, user: bot });
      x.labels[number] = i.labels;
      saveExtra(x);
      return send(201, { number });
    }
    if ((m = /^\/issues\/(\d+)$/.exec(path)) && req.method === "PATCH") {
      Object.assign(x.issues.find((i) => i.number === Number(m[1])), JSON.parse(text));
      saveExtra(x);
      return send(200, {});
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(path)) && req.method === "POST") {
      x.labels[m[1]] = [...new Set([...(x.labels[m[1]] ?? []), ...JSON.parse(text).labels])];
      saveExtra(x);
      return send(200, []);
    }
    if ((m = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(path)) && req.method === "DELETE") {
      const name = decodeURIComponent(m[2]);
      if (!x.labels[m[1]]?.includes(name)) return send(404, {});
      x.labels[m[1]] = x.labels[m[1]].filter((l) => l !== name);
      saveExtra(x);
      return send(200, []);
    }
    if ((m = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path)) && req.method === "POST") {
      x.reran.push(Number(m[1]));
      saveExtra(x);
      return res.writeHead(201).end(); // the real one has an empty body
    }
    if (/^\/actions\/runs\/\d+$/.test(path)) return send(200, { head_sha: "1".repeat(40) });
    if (/^\/pulls\/\d+$/.test(path)) return send(200, { state: "open", head: { sha: x.head } });
    if (/^\/collaborators\/[^/]+\/permission$/.test(path)) return send(200, { permission: x.permission });
    return send(404, {});
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
