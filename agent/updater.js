// Atualização dentro do app: confere a versão mais nova no site do KIRA, baixa o instalador certo
// para este computador (conferindo o SHA-256 publicado no GitHub) e instala.
//   Windows  → roda o instalador em modo silencioso e reabre o app.
//   macOS    → depois que o app fecha, troca o "KIRA Agent.app" pelo novo e reabre.
//   Linux    → AppImage: troca o arquivo e reabre; .deb: instala com pkexec (pede a senha) e reabre.
"use strict";

// Carregado sob demanda: assim isNewer/updateKind podem ser testados fora do Electron.
const electron = () => require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");

const SERVER = "https://kira-cb0.pages.dev";

// Qual instalador serve para este computador.
function updateKind() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "mac";
  const arm = process.arch === "arm64";
  if (process.env.APPIMAGE) return arm ? "linuxAppImageArm64" : "linuxAppImageAmd64";
  return arm ? "linuxDebArm64" : "linuxDebAmd64";
}

// "1.10.0" > "1.9.3"
function isNewer(candidate, current) {
  const a = String(candidate).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const b = String(current).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

async function check() {
  const current = electron().app.getVersion();
  const res = await fetch(`${SERVER}/api/downloads`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error("O site do KIRA não respondeu. Tente de novo mais tarde.");
  const data = await res.json();
  const kind = updateKind();
  const file = data.files?.[kind];
  if (!file || !isNewer(file.version, current)) return { available: false, current };
  return { available: true, current, version: file.version, size: file.size, kind, canInstall: electron().app.isPackaged };
}

async function download(file, kind, onProgress) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kira-update-"));
  const dest = path.join(dir, file.name);
  const res = await fetch(`${SERVER}/baixar/arquivo/${kind}`, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`Não consegui baixar a atualização (HTTP ${res.status}).`);
  const total = Number(res.headers.get("content-length")) || file.size || 0;
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(dest);
  let got = 0;
  let last = 0;
  for await (const chunk of Readable.fromWeb(res.body)) {
    hash.update(chunk);
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    const pct = total ? Math.floor((got / total) * 100) : 0;
    if (pct !== last) {
      last = pct;
      onProgress({ phase: "download", pct, got, total });
    }
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  if (total && got !== total) throw new Error("O download veio incompleto. Tente de novo.");
  const digest = String(file.digest || "");
  if (digest.startsWith("sha256:") && digest.slice(7) !== hash.digest("hex")) {
    throw new Error("O arquivo baixado não confere com o publicado (SHA-256). A atualização foi cancelada.");
  }
  return dest;
}

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: "ignore", ...opts });
    p.on("error", () => resolve(127));
    p.on("exit", (code) => resolve(code ?? 1));
  });

// Instala e reinicia. quit() fecha o app de verdade (não só esconde a janela).
async function install(file, kind, dest, quit) {
  if (process.platform === "win32") {
    const script = path.join(path.dirname(dest), "atualizar.cmd");
    fs.writeFileSync(script, '@echo off\r\nstart "" /wait "%KIRA_INSTALLER%" /S --updated\r\nstart "" "%KIRA_APP%"\r\n');
    spawn("cmd.exe", ["/c", script], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, KIRA_INSTALLER: dest, KIRA_APP: process.execPath },
    }).unref();
    quit();
    return;
  }

  if (process.platform === "darwin") {
    // .../KIRA Agent.app/Contents/MacOS/KIRA Agent → .../KIRA Agent.app
    const bundle = path.resolve(process.execPath, "..", "..", "..");
    if (!bundle.endsWith(".app")) throw new Error("Não encontrei o app instalado.");
    try {
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    } catch {
      // Sem permissão para trocar o app (pasta do sistema): abre o instalador para o usuário arrastar.
      await electron().shell.openPath(dest);
      return "manual";
    }
    const script = [
      'while kill -0 "$KIRA_PID" 2>/dev/null; do sleep 0.5; done',
      'MNT="$(mktemp -d)"',
      'hdiutil attach -nobrowse -noautoopen -quiet -mountpoint "$MNT" "$KIRA_DMG" || exit 1',
      'NEW="$(ls -d "$MNT"/*.app | head -n 1)"',
      'if [ -n "$NEW" ]; then',
      '  mv "$KIRA_APP" "$KIRA_APP.old" && ditto "$NEW" "$KIRA_APP" && rm -rf "$KIRA_APP.old" || { rm -rf "$KIRA_APP"; mv "$KIRA_APP.old" "$KIRA_APP"; }',
      '  xattr -cr "$KIRA_APP" 2>/dev/null',
      "fi",
      'hdiutil detach "$MNT" -quiet',
      'open "$KIRA_APP"',
    ].join("\n");
    spawn("/bin/sh", ["-c", script], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, KIRA_PID: String(process.pid), KIRA_DMG: dest, KIRA_APP: bundle },
    }).unref();
    quit();
    return;
  }

  // Linux
  if (process.env.APPIMAGE) {
    const target = process.env.APPIMAGE;
    const next = `${target}.novo`;
    fs.copyFileSync(dest, next);
    fs.chmodSync(next, 0o755);
    fs.renameSync(next, target);
    spawn(target, [], { detached: true, stdio: "ignore" }).unref();
    quit();
    return;
  }
  // .deb: o pkexec mostra a janela de senha do sistema.
  const code = await run("pkexec", ["/usr/bin/apt-get", "install", "-y", "--allow-downgrades", dest]);
  if (code === 126 || code === 127) {
    // Cancelado ou sem pkexec: deixa o arquivo à mão para instalar pelo terminal.
    electron().shell.showItemInFolder(dest);
    throw new Error(`Instalação cancelada. Para instalar pelo terminal: sudo apt install "${dest}"`);
  }
  if (code !== 0) throw new Error(`O apt não conseguiu instalar a atualização (código ${code}).`);
  electron().app.relaunch();
  quit();
}

let busy = false;
async function update(onProgress, quit) {
  if (busy) throw new Error("A atualização já está em andamento.");
  if (!electron().app.isPackaged) throw new Error("Atualização automática só funciona no app instalado.");
  busy = true;
  try {
    const res = await fetch(`${SERVER}/api/downloads`, { signal: AbortSignal.timeout(20_000) });
    const kind = updateKind();
    const file = (await res.json()).files?.[kind];
    if (!file || !isNewer(file.version, electron().app.getVersion())) throw new Error("Você já está na versão mais nova.");
    const dest = await download(file, kind, onProgress);
    onProgress({ phase: "install" });
    return (await install(file, kind, dest, quit)) || "ok";
  } finally {
    busy = false;
  }
}

module.exports = { check, update, isNewer, updateKind, download };
