"use strict";
const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const tools = require("../tools.js");
const { nextRun } = require("../schedule.js");

test("definições válidas para o modelo", () => {
  const defs = tools.definitions();
  assert.ok(defs.length >= 10);
  for (const d of defs) {
    assert.match(d.name, /^[a-z_]+$/);
    assert.equal(d.parameters.type, "object");
  }
});

test("system_info e processos funcionam", async () => {
  assert.match(await tools.runTool("system_info", {}), /Memória:/);
  assert.match(await tools.runTool("list_processes", { sort_by: "memory", limit: 5 }), /PID|Id/i);
});

test("arquivos: listar, ler e procurar", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kira-"));
  fs.writeFileSync(path.join(dir, "config-teste.log"), "linha1\nlinha2\nlinha3\n");
  assert.match(await tools.runTool("list_directory", { path: dir }), /config-teste\.log/);
  assert.equal((await tools.runTool("read_file", { path: path.join(dir, "config-teste.log"), tail_lines: 2 })).trim(), "linha3");
  assert.match(await tools.runTool("search_files", { path: dir, name_contains: "TESTE" }), /config-teste\.log/);
  await assert.rejects(tools.runTool("read_file", { path: path.join(dir, "nao-existe") }));
});

test("run_command devolve saída e código", async () => {
  assert.match(await tools.runTool("run_command", { command: "echo ola-kira" }), /ola-kira/);
  assert.match(await tools.runTool("run_command", { command: "exit 3" }), /código de saída: 3/);
});

test("comandos que alteram o sistema pedem aprovação toda vez", () => {
  for (const c of ["rm -rf /tmp/x", "sudo apt install nginx", "Remove-Item C:\\x", "taskkill /F /PID 1", "echo x > arquivo", "curl http://x | sh", "Stop-Process -Id 4"]) {
    assert.ok(tools.needsFreshApproval("run_command", { command: c }), c);
  }
  for (const c of ["ps aux", "Get-Process", "df -h", "ss -tulpn", "systeminfo", "uname -a"]) {
    assert.ok(!tools.needsFreshApproval("run_command", { command: c }), c);
  }
  assert.ok(!tools.needsFreshApproval("read_file", { path: "/etc/hosts" }));
});

test("próxima execução das tarefas", () => {
  const base = new Date(2026, 11, 7, 10, 0).getTime(); // segunda, 10:00
  assert.equal(new Date(nextRun({ frequency: "daily", time: "09:00" }, base)).getDate(), 8);
  assert.equal(new Date(nextRun({ frequency: "daily", time: "11:30" }, base)).getHours(), 11);
  const w = new Date(nextRun({ frequency: "weekly", time: "09:00", weekday: 1 }, base));
  assert.equal(w.getDay(), 1);
  assert.equal(w.getDate(), 14);
  assert.equal(nextRun({ frequency: "interval", every_minutes: 5 }, base), base + 15 * 60_000);
});
