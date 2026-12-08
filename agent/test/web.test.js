"use strict";
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const tools = require("../tools.js");

// Servidorzinho que ecoa o que recebe, para testar as ferramentas de web.
let server, base;
test.before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/pagina") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<html><head><style>b{color:red}</style><script>var x=1</script></head><body><h1>Olá</h1><p>Mundo &amp; cia</p></body></html>");
      }
      if (req.url === "/grande") {
        res.writeHead(200, { "content-type": "application/javascript" });
        return res.end("x".repeat(500 * 1024));
      }
      if (req.url === "/echo") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization || null, cookie: req.headers.cookie || null, ctype: req.headers["content-type"] || null, body: body || null }));
      }
      res.writeHead(404);
      res.end("nao");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

test("fetch_url: conteúdo cru e texto legível", async () => {
  const raw = await tools.runTool("fetch_url", { url: `${base}/pagina` });
  assert.match(raw, /200 OK · text\/html/);
  assert.match(raw, /<h1>Olá<\/h1>/);
  const txt = await tools.runTool("fetch_url", { url: `${base}/pagina`, as: "text" });
  assert.match(txt, /Olá\s+Mundo & cia/);
  assert.ok(!/<script>|<style>|<h1>/.test(txt), "texto não deve ter tags nem script/style");
});

test("fetch_url: save_to salva o arquivo e respeita max_kb", async () => {
  const dest = path.join(os.tmpdir(), `kira-web-${Date.now()}.js`);
  const out = await tools.runTool("fetch_url", { url: `${base}/grande`, save_to: dest, max_kb: 64 });
  assert.match(out, /truncado/);
  assert.equal(fs.statSync(dest).size, 64 * 1024);
  fs.rmSync(dest);
});

test("http_request: GET autenticado com header e cookies", async () => {
  const out = await tools.runTool("http_request", {
    url: `${base}/echo`,
    headers: { Authorization: "Bearer abc123" },
    cookies: { sessao: "xyz", tema: "escuro" },
  });
  const json = JSON.parse(out.split("--- corpo ---\n")[1]);
  assert.equal(json.method, "GET");
  assert.equal(json.auth, "Bearer abc123");
  assert.equal(json.cookie, "sessao=xyz; tema=escuro");
});

test("http_request: POST com corpo JSON", async () => {
  const out = await tools.runTool("http_request", { url: `${base}/echo`, method: "POST", json: { nome: "KIRA", n: 5 } });
  const json = JSON.parse(out.split("--- corpo ---\n")[1]);
  assert.equal(json.method, "POST");
  assert.equal(json.ctype, "application/json");
  assert.deepEqual(JSON.parse(json.body), { nome: "KIRA", n: 5 });
});

test("níveis de risco: GET é leitura, POST e save_to alteram", () => {
  assert.equal(tools.riskLevel("fetch_url", { url: "https://x" }), "read");
  assert.equal(tools.riskLevel("fetch_url", { url: "https://x", save_to: "~/a" }), "change");
  assert.equal(tools.riskLevel("http_request", { url: "https://x" }), "read");
  assert.equal(tools.riskLevel("http_request", { url: "https://x", method: "POST" }), "change");
  assert.equal(tools.riskLevel("http_request", { url: "https://x", method: "delete" }), "change");
});

test("rejeita protocolo que não é http/https", async () => {
  await assert.rejects(tools.runTool("fetch_url", { url: "file:///etc/passwd" }), /aceitos/);
  await assert.rejects(tools.runTool("http_request", { url: "ftp://x/y" }), /http/);
});

test("as novas ferramentas entram nas definições e no catálogo", () => {
  const names = tools.definitions().map((d) => d.name);
  assert.ok(names.includes("fetch_url") && names.includes("http_request"));
  const cat = tools.catalog().find((c) => c.name === "http_request");
  assert.equal(cat.readOnly, false);
  assert.ok(cat.label);
});
