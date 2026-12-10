// Ponte segura entre a interface e o processo principal: só estas funções ficam expostas.
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("kira", {
  info: () => ipcRenderer.invoke("agent:info"),
  request: (req) => ipcRenderer.invoke("net:request", req),
  abortRequest: (id) => ipcRenderer.invoke("net:abort", id),
  needsFreshApproval: (name, args) => ipcRenderer.invoke("agent:needsFreshApproval", name, args),
  riskLevel: (name, args) => ipcRenderer.invoke("agent:riskLevel", name, args),
  runTool: (name, args) => ipcRenderer.invoke("agent:runTool", name, args),
  notify: (title, body) => ipcRenderer.invoke("app:notify", title, body),
  openExternal: (url) => ipcRenderer.invoke("app:openExternal", url),
  relaunch: () => ipcRenderer.invoke("app:relaunch"),
  permissions: {
    status: () => ipcRenderer.invoke("perm:status"),
    reset: () => ipcRenderer.invoke("perm:reset"),
    open: (which) => ipcRenderer.invoke("perm:open", which),
  },
  update: {
    check: () => ipcRenderer.invoke("update:check"),
    install: () => ipcRenderer.invoke("update:install"),
    onProgress: (fn) => ipcRenderer.on("update:progress", (_e, p) => fn(p)),
  },
  schedules: {
    list: () => ipcRenderer.invoke("schedule:list"),
    remove: (id) => ipcRenderer.invoke("schedule:delete", id),
    runNow: (id) => ipcRenderer.invoke("schedule:runNow", id),
    done: (id, summary) => ipcRenderer.invoke("schedule:done", id, summary),
    onRun: (fn) => ipcRenderer.on("schedule:run", (_e, task) => fn(task)),
    onChanged: (fn) => ipcRenderer.on("schedule:changed", () => fn()),
  },
});
