// Ver e controlar a tela (ferramenta "computer"): print da tela, mouse e teclado, como uma pessoa.
// Sem dependências nativas: cada sistema usa o que já tem.
//   macOS   → print pelo Electron; mouse via CoreGraphics (JavaScript for Automation); teclado via System Events.
//   Windows → print pelo Electron; mouse via user32.dll (PowerShell); teclado via SendKeys.
//   Linux   → print pelo Electron; mouse e teclado via xdotool (X11).
// Coordenadas: o modelo usa pixels do último print; aqui viram coordenadas da tela.
"use strict";

const { desktopCapturer, screen, systemPreferences, shell, clipboard } = require("electron");
const { execFile } = require("node:child_process");

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const MAX_SIDE = 1280; // lado maior do print enviado ao modelo
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, env = {}, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || "falhou").trim().slice(0, 400)));
      else resolve(String(stdout));
    });
  });
}

// ---------------- Permissões do macOS ----------------

async function ensureScreenPermission() {
  if (!IS_MAC || systemPreferences.getMediaAccessStatus("screen") === "granted") return;
  // A primeira tentativa de captura coloca o KIRA na lista de Gravação de Tela.
  await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
  shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
  throw new Error(
    "O macOS ainda não deixou o KIRA ver a tela. Abri os Ajustes: em Privacidade e Segurança → Gravação de Tela, ative o KIRA Agent e reabra o app.",
  );
}

function ensureControlPermission() {
  if (!IS_MAC || systemPreferences.isTrustedAccessibilityClient(false)) return;
  systemPreferences.isTrustedAccessibilityClient(true); // mostra o pedido do sistema
  throw new Error(
    "O macOS ainda não deixou o KIRA usar o mouse e o teclado. Em Ajustes → Privacidade e Segurança → Acessibilidade, ative o KIRA Agent e tente de novo.",
  );
}

async function ensureLinuxTools() {
  if (IS_MAC || IS_WIN) return;
  try {
    await run("xdotool", ["version"]);
  } catch {
    throw new Error("Para controlar o mouse e o teclado no Linux, instale o xdotool: sudo apt install xdotool");
  }
  if (process.env.XDG_SESSION_TYPE === "wayland") {
    throw new Error("A sessão está em Wayland, que bloqueia o controle por xdotool. Entre numa sessão X11 (Xorg) na tela de login para usar o controle da tela.");
  }
}

// ---------------- Print ----------------

let lastShot = null; // { w, h, display } do último print, para converter coordenadas

async function screenshot() {
  await ensureScreenPermission();
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.size;
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const target = { width: Math.round(width * scale), height: Math.round(height * scale) };
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: target });
  const src = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error("Não consegui capturar a tela.");
  const img = src.thumbnail;
  const size = img.getSize();
  lastShot = { w: size.width, h: size.height, display };
  return {
    image: `data:image/jpeg;base64,${img.toJPEG(70).toString("base64")}`,
    thumb: `data:image/jpeg;base64,${img.resize({ width: 360 }).toJPEG(60).toString("base64")}`,
    w: size.width,
    h: size.height,
  };
}

// Pixels do print → coordenadas da tela (pontos no macOS/Windows; pixels físicos no Linux).
function toScreen(x, y) {
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw new Error("Informe x e y (em pixels do último print).");
  const d = lastShot?.display || screen.getPrimaryDisplay();
  const w = lastShot?.w || d.size.width;
  const h = lastShot?.h || d.size.height;
  if (nx < 0 || ny < 0 || nx > w || ny > h) throw new Error(`Coordenada fora da tela: o print tem ${w}x${h}.`);
  let px = d.bounds.x + (nx * d.size.width) / w;
  let py = d.bounds.y + (ny * d.size.height) / h;
  if (!IS_MAC && !IS_WIN) {
    px *= d.scaleFactor;
    py *= d.scaleFactor;
  }
  return { x: Math.round(px), y: Math.round(py) };
}

// ---------------- macOS ----------------

// Mouse pelo CoreGraphics. Parâmetros por variável de ambiente (nada é montado em texto de script).
const MAC_MOUSE = `
ObjC.import("CoreGraphics");
const env = $.NSProcessInfo.processInfo.environment;
const g = (k) => { const v = env.objectForKey(k); return v.isNil() ? "" : ObjC.unwrap(v); };
const act = g("KACT"), right = g("KBTN") === "right";
const p = (x, y) => $.CGPointMake(Number(x), Number(y));
const post = (type, pt, btn, clicks) => {
  const e = $.CGEventCreateMouseEvent(null, type, pt, btn);
  if (clicks) $.CGEventSetIntegerValueField(e, 1, clicks);
  $.CGEventPost(0, e);
};
const a = p(g("KX"), g("KY"));
if (act === "move") post(5, a, 0);
else if (act === "click") { const n = Number(g("KCLICKS") || 1); post(5, a, 0); for (let i = 1; i <= n; i++) { post(right ? 3 : 1, a, right ? 1 : 0, i); post(right ? 4 : 2, a, right ? 1 : 0, i); } }
else if (act === "drag") { const b = p(g("KX2"), g("KY2")); post(5, a, 0); post(1, a, 0, 1); delay(0.1); post(6, b, 0, 1); delay(0.1); post(2, b, 0, 1); }
else if (act === "scroll") { post(5, a, 0); const e = $.CGEventCreateScrollWheelEvent(null, 1, 1, Number(g("KDY"))); $.CGEventPost(0, e); }
`;

const MAC_KEYCODES = {
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 117, esc: 53, escape: 53,
  left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};
const MAC_MODS = { cmd: "command down", command: "command down", meta: "command down", super: "command down", ctrl: "control down", control: "control down", alt: "option down", option: "option down", shift: "shift down" };

async function macMouse(env) {
  ensureControlPermission();
  await run("osascript", ["-l", "JavaScript", "-e", MAC_MOUSE], env);
}

async function macKey(combo) {
  ensureControlPermission();
  const parts = combo.toLowerCase().split("+").map((s) => s.trim()).filter(Boolean);
  const key = parts.pop();
  const mods = parts.map((m) => MAC_MODS[m]).filter(Boolean);
  const using = mods.length ? ` using {${mods.join(", ")}}` : "";
  const press =
    MAC_KEYCODES[key] !== undefined
      ? `key code ${MAC_KEYCODES[key]}${using}`
      : key.length === 1
        ? `keystroke "${key.replace(/["\\]/g, "\\$&")}"${using}`
        : null;
  if (!press) throw new Error(`Tecla desconhecida: ${key}`);
  await run("osascript", ["-e", `tell application "System Events" to ${press}`]);
}

// ---------------- Windows ----------------

const WIN_PRELUDE = `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class KiraIn {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, UIntPtr e);
}
"@
`;
const WIN_MOUSE = `${WIN_PRELUDE}
$a = $env:KACT; $x = [int]$env:KX; $y = [int]$env:KY; $right = $env:KBTN -eq "right"
$down = if ($right) { 0x08 } else { 0x02 }; $up = if ($right) { 0x10 } else { 0x04 }
[KiraIn]::SetCursorPos($x, $y) | Out-Null
if ($a -eq "click") { for ($i = 0; $i -lt [int]$env:KCLICKS; $i++) { [KiraIn]::mouse_event($down,0,0,0,[UIntPtr]::Zero); [KiraIn]::mouse_event($up,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60 } }
elseif ($a -eq "drag") { [KiraIn]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 100; [KiraIn]::SetCursorPos([int]$env:KX2, [int]$env:KY2) | Out-Null; Start-Sleep -Milliseconds 100; [KiraIn]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) }
elseif ($a -eq "scroll") { [KiraIn]::mouse_event(0x0800,0,0,[int]$env:KDY * 120,[UIntPtr]::Zero) }
`;
const WIN_KEYS = { enter: "{ENTER}", return: "{ENTER}", tab: "{TAB}", space: " ", backspace: "{BACKSPACE}", delete: "{DELETE}", esc: "{ESC}", escape: "{ESC}", left: "{LEFT}", right: "{RIGHT}", up: "{UP}", down: "{DOWN}", home: "{HOME}", end: "{END}", pageup: "{PGUP}", pagedown: "{PGDN}" };
const WIN_MODS = { ctrl: "^", control: "^", cmd: "^", command: "^", meta: "^", alt: "%", option: "%", shift: "+" };

const ps = (script, env) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], env);

function winKeys(combo) {
  const parts = combo.toLowerCase().split("+").map((s) => s.trim()).filter(Boolean);
  const key = parts.pop();
  const mods = parts.map((m) => WIN_MODS[m] || "").join("");
  const k = WIN_KEYS[key] ?? (/^f([1-9]|1[0-2])$/.test(key) ? `{${key.toUpperCase()}}` : key.length === 1 ? (/[+^%~(){}[\]]/.test(key) ? `{${key}}` : key) : null);
  if (k === null) throw new Error(`Tecla desconhecida: ${key}`);
  return mods + k;
}
const winSend = (keys) => ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:KKEYS)`, { KKEYS: keys });

// ---------------- Linux (xdotool) ----------------

const X_KEYS = { enter: "Return", return: "Return", tab: "Tab", space: "space", backspace: "BackSpace", delete: "Delete", esc: "Escape", escape: "Escape", left: "Left", right: "Right", up: "Up", down: "Down", home: "Home", end: "End", pageup: "Prior", pagedown: "Next" };
const X_MODS = { ctrl: "ctrl", control: "ctrl", cmd: "ctrl", command: "ctrl", meta: "super", super: "super", alt: "alt", option: "alt", shift: "shift" };
function xKey(combo) {
  const parts = combo.toLowerCase().split("+").map((s) => s.trim()).filter(Boolean);
  const key = parts.pop();
  const k = X_KEYS[key] ?? (/^f([1-9]|1[0-2])$/.test(key) ? key.toUpperCase() : key.length === 1 ? key : null);
  if (k === null) throw new Error(`Tecla desconhecida: ${key}`);
  return [...parts.map((m) => X_MODS[m] || m), k].join("+");
}

// ---------------- Ações ----------------

// Digitar: cola pelo clipboard (funciona com acentos e símbolos) e devolve o que estava nele.
async function typeText(text) {
  if (!IS_MAC && !IS_WIN) return run("xdotool", ["type", "--delay", "12", "--", text]);
  const before = clipboard.readText();
  clipboard.writeText(text);
  try {
    if (IS_MAC) await macKey("cmd+v");
    else await winSend("^v");
    await sleep(250);
  } finally {
    setTimeout(() => clipboard.writeText(before), 400);
  }
}

async function mouse(act, args) {
  const a = toScreen(args.x, args.y);
  const b = act === "drag" ? toScreen(args.x2, args.y2) : null;
  const clicks = String(args.clicks || 1);
  const btn = args.button || "left";
  const dy = String((args.direction === "up" ? 1 : -1) * Math.min(Math.max(Number(args.amount) || 5, 1), 20));
  if (IS_MAC) {
    try {
      return await macMouse({ KACT: act, KX: a.x, KY: a.y, KX2: b?.x ?? "", KY2: b?.y ?? "", KBTN: btn, KCLICKS: clicks, KDY: dy });
    } catch (err) {
      if (act !== "scroll") throw err;
      for (let i = 0; i < Math.ceil(Math.abs(Number(dy)) / 5); i++) await macKey(Number(dy) > 0 ? "pageup" : "pagedown");
      return;
    }
  }
  if (IS_WIN) return ps(WIN_MOUSE, { KACT: act, KX: a.x, KY: a.y, KX2: b?.x ?? 0, KY2: b?.y ?? 0, KBTN: btn, KCLICKS: clicks, KDY: dy });
  const xy = [String(a.x), String(a.y)];
  if (act === "move") return run("xdotool", ["mousemove", ...xy]);
  if (act === "click") return run("xdotool", ["mousemove", ...xy, "click", "--repeat", clicks, btn === "right" ? "3" : "1"]);
  if (act === "drag") return run("xdotool", ["mousemove", ...xy, "mousedown", "1", "mousemove", String(b.x), String(b.y), "mouseup", "1"]);
  if (act === "scroll") return run("xdotool", ["mousemove", ...xy, "click", "--repeat", String(Math.abs(Number(dy))), Number(dy) > 0 ? "4" : "5"]);
}

const DESCRIBE = {
  click: (a) => `Clique em (${a.x}, ${a.y})`,
  double_click: (a) => `Clique duplo em (${a.x}, ${a.y})`,
  right_click: (a) => `Clique com o botão direito em (${a.x}, ${a.y})`,
  move: (a) => `Mouse movido para (${a.x}, ${a.y})`,
  drag: (a) => `Arrastado de (${a.x}, ${a.y}) até (${a.x2}, ${a.y2})`,
  type: (a) => `Digitado: ${String(a.text).slice(0, 80)}`,
  key: (a) => `Teclas: ${a.keys}`,
  scroll: (a) => `Rolagem para ${a.direction === "up" ? "cima" : "baixo"} em (${a.x}, ${a.y})`,
};

async function runComputer(args = {}) {
  const action = String(args.action || "screenshot");
  if (action !== "screenshot") {
    await ensureLinuxTools();
    if (action === "click") await mouse("click", { ...args, clicks: 1, button: "left" });
    else if (action === "double_click") await mouse("click", { ...args, clicks: 2, button: "left" });
    else if (action === "right_click") await mouse("click", { ...args, clicks: 1, button: "right" });
    else if (action === "move" || action === "drag" || action === "scroll") await mouse(action, args);
    else if (action === "type") {
      if (!args.text) throw new Error("Informe o texto em 'text'.");
      await typeText(String(args.text));
    } else if (action === "key") {
      if (!args.keys) throw new Error("Informe as teclas em 'keys' (ex.: enter, cmd+c, ctrl+shift+t).");
      if (IS_MAC) await macKey(String(args.keys));
      else if (IS_WIN) await winSend(winKeys(String(args.keys)));
      else await run("xdotool", ["key", "--clearmodifiers", xKey(String(args.keys))]);
    } else throw new Error(`Ação desconhecida: ${action}`);
    await sleep(700); // deixa a tela reagir antes do próximo print
  }
  const shot = await screenshot();
  const done = action === "screenshot" ? "Print da tela" : `${DESCRIBE[action](args)}. Print depois da ação`;
  return { ok: true, output: `${done} (${shot.w}x${shot.h} px; coordenadas x,y são em pixels deste print).`, image: shot.image, thumb: shot.thumb };
}

module.exports = { runComputer, toScreen, winKeys, xKey };
