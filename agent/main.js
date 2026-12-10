// KIRA Agent: app de desktop que transforma os modelos do KIRA em um agente no computador do usuário.
// Este processo cuida da janela, da bandeja do sistema, das ferramentas e das tarefas agendadas.
"use strict";

const { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, shell } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const tools = require("./tools.js");
const { nextRun } = require("./schedule.js");
const updater = require("./updater.js");
const { runComputer, permissionStatus, resetPermissions, openPermissionPane } = require("./computer.js");

let win = null;
let tray = null;
let quitting = false;

// Máquinas virtuais (VirtualBox, VMware, QEMU/UTM, Parallels…) costumam não ter aceleração 3D,
// principalmente com Linux ARM64 num Mac Apple Silicon: com a GPU ligada, a janela pode abrir preta.
// Nelas o app desenha sem GPU. KIRA_DISABLE_GPU=1 força o mesmo em qualquer máquina.
function runningInVM() {
  if (process.platform !== "linux") return false;
  try {
    const dmi = ["product_name", "sys_vendor", "board_vendor"]
      .map((f) => {
        try {
          return fs.readFileSync(`/sys/class/dmi/id/${f}`, "utf8");
        } catch {
          return "";
        }
      })
      .join(" ");
    return /virtualbox|innotek|vmware|qemu|kvm|parallels|utm|hyper-v|xen/i.test(dmi);
  } catch {
    return false;
  }
}
if (process.env.KIRA_DISABLE_GPU === "1" || runningInVM()) app.disableHardwareAcceleration();

if (!app.requestSingleInstanceLock()) app.quit();

const dataFile = (name) => path.join(app.getPath("userData"), name);
const readJson = (name, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(dataFile(name), "utf8"));
  } catch {
    return fallback;
  }
};
const writeJson = (name, value) => fs.writeFileSync(dataFile(name), JSON.stringify(value, null, 2));

// Mac usa o ícone na grade da Apple (com margem); Windows e Linux, o de margem menor.
const ICON = path.join(__dirname, "build", process.platform === "darwin" ? "icon.png" : "icon-win.png");

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 420,
    minHeight: 560,
    title: "KIRA Agent",
    icon: ICON,
    backgroundColor: "#0e0c0c",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, "ui", "index.html"));
  win.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden")) win.show();
  });
  // Links externos abrem no navegador; a janela nunca navega para fora do app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  // Fechar a janela só esconde: as tarefas agendadas continuam rodando na bandeja.
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

function createTray() {
  const image = nativeImage.createFromPath(ICON).resize({ width: 18, height: 18 });
  tray = new Tray(image);
  tray.setToolTip("KIRA Agent");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Abrir o KIRA Agent", click: () => (win.show(), win.focus()) },
      {
        label: "Iniciar com o computador",
        type: "checkbox",
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: ["--hidden"] }),
      },
      { type: "separator" },
      { label: "Sair", click: () => ((quitting = true), app.quit()) },
    ]),
  );
  tray.on("click", () => (win.isVisible() ? win.focus() : win.show()));
}

// ---------------- Ferramentas ----------------

ipcMain.handle("agent:info", () => ({
  platform: process.platform,
  release: os.release(),
  arch: os.arch(),
  shell: process.platform === "win32" ? "PowerShell" : process.env.SHELL || "sh",
  version: app.getVersion(),
  tools: tools.definitions(),
  catalog: tools.catalog(),
}));

ipcMain.handle("agent:needsFreshApproval", (_e, name, args) => tools.needsFreshApproval(name, args));
ipcMain.handle("agent:riskLevel", (_e, name, args) => tools.riskLevel(name, args));

ipcMain.handle("agent:runTool", async (_e, name, args) => {
  try {
    if (name === "computer") return await runComputer(args);
    if (name === "schedule_task") return { ok: true, output: addSchedule(args) };
    if (name === "list_scheduled_tasks") return { ok: true, output: describeSchedules() };
    if (name === "delete_scheduled_task") return { ok: true, output: deleteSchedule(args?.id) };
    return { ok: true, output: await tools.runTool(name, args) };
  } catch (err) {
    return { ok: false, output: `Erro: ${err.message || err}` };
  }
});

ipcMain.handle("app:notify", (_e, title, body) => {
  if (Notification.isSupported()) new Notification({ title: String(title).slice(0, 80), body: String(body).slice(0, 300), icon: ICON }).show();
});

ipcMain.handle("app:openExternal", (_e, url) => {
  if (/^https:\/\//.test(String(url))) shell.openExternal(url);
});

// ---------------- Rede ----------------
// As chamadas ao servidor do KIRA e ao login saem daqui (Node), sem as restrições de CORS da página local.
const inflight = new Map(); // id → AbortController (o botão de parar cancela a requisição na hora)
ipcMain.handle("net:request", async (_e, { url, method = "GET", headers = {}, body, id } = {}) => {
  if (!/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/)/.test(String(url))) throw new Error("Endereço não permitido.");
  const ctrl = new AbortController();
  if (id) inflight.set(String(id), ctrl);
  try {
    const res = await fetch(url, { method, headers, body, signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(180_000)]) });
    return { status: res.status, text: await res.text() };
  } finally {
    if (id) inflight.delete(String(id));
  }
});
ipcMain.handle("net:abort", (_e, id) => inflight.get(String(id))?.abort());

// Permissões do macOS (Gravação de Tela e Acessibilidade).
ipcMain.handle("perm:status", () => permissionStatus());
ipcMain.handle("perm:reset", () => resetPermissions());
ipcMain.handle("perm:open", (_e, which) => openPermissionPane(which === "control" ? "control" : "screen"));
ipcMain.handle("app:relaunch", () => {
  app.relaunch();
  app.exit(0);
});

// ---------------- Atualização ----------------

ipcMain.handle("update:check", () => updater.check());
ipcMain.handle("update:install", () =>
  updater.update(
    (p) => win?.webContents.send("update:progress", p),
    () => {
      quitting = true;
      app.quit();
    },
  ),
);

// ---------------- Agendamento ----------------

const schedules = () => readJson("schedules.json", []);
const saveSchedules = (list) => writeJson("schedules.json", list);

function addSchedule(args = {}) {
  const task = {
    id: crypto.randomUUID().slice(0, 8),
    name: String(args.name || "Tarefa").slice(0, 80),
    prompt: String(args.prompt || "").slice(0, 4000),
    frequency: ["daily", "weekly", "interval"].includes(args.frequency) ? args.frequency : "daily",
    time: /^\d{1,2}:\d{2}$/.test(args.time || "") ? args.time : "09:00",
    weekday: Number.isInteger(args.weekday) ? args.weekday : 1,
    every_minutes: Math.max(15, Number(args.every_minutes) || 60),
    model: args.model || null,
    createdAt: Date.now(),
    lastRun: null,
  };
  if (!task.prompt) throw new Error("Informe o que a tarefa deve fazer.");
  task.nextRun = nextRun(task, Date.now());
  saveSchedules([...schedules(), task]);
  win?.webContents.send("schedule:changed");
  return `Tarefa agendada: "${task.name}" (id ${task.id}). Próxima execução: ${new Date(task.nextRun).toLocaleString("pt-BR")}.`;
}

function describeSchedules() {
  const list = schedules();
  if (!list.length) return "Nenhuma tarefa agendada.";
  return list
    .map((t) => `${t.id} · ${t.name} · ${t.frequency} · próxima: ${new Date(t.nextRun).toLocaleString("pt-BR")}${t.lastRun ? ` · última: ${new Date(t.lastRun).toLocaleString("pt-BR")}` : ""}\n   ${t.prompt}`)
    .join("\n");
}

function deleteSchedule(id) {
  const list = schedules();
  if (!list.some((t) => t.id === id)) throw new Error("Tarefa não encontrada.");
  saveSchedules(list.filter((t) => t.id !== id));
  win?.webContents.send("schedule:changed");
  return "Tarefa removida.";
}

ipcMain.handle("schedule:list", () => schedules());
ipcMain.handle("schedule:delete", (_e, id) => deleteSchedule(id));
ipcMain.handle("schedule:runNow", (_e, id) => {
  const task = schedules().find((t) => t.id === id);
  if (task) win?.webContents.send("schedule:run", task);
});
// A interface avisa quando terminou uma execução agendada.
ipcMain.handle("schedule:done", (_e, id, summary) => {
  const list = schedules();
  const task = list.find((t) => t.id === id);
  if (!task) return;
  task.lastRun = Date.now();
  task.lastSummary = String(summary || "").slice(0, 500);
  saveSchedules(list);
  win?.webContents.send("schedule:changed");
  if (Notification.isSupported()) new Notification({ title: `KIRA Agent: ${task.name}`, body: task.lastSummary || "Tarefa concluída.", icon: ICON }).show();
});

function tick() {
  const now = Date.now();
  const list = schedules();
  let changed = false;
  for (const task of list) {
    if (task.nextRun && task.nextRun <= now) {
      task.nextRun = nextRun(task, now + 60_000);
      changed = true;
      win?.webContents.send("schedule:run", task);
    }
  }
  if (changed) saveSchedules(list);
}

// ---------------- Início ----------------

app.on("second-instance", () => win && (win.show(), win.focus()));
app.on("before-quit", () => (quitting = true));
app.whenReady().then(() => {
  createWindow();
  createTray();
  setInterval(tick, 30_000);
  setTimeout(tick, 10_000);
});
app.on("window-all-closed", (e) => e.preventDefault());
