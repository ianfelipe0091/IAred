// Interface do KIRA Agent: login, conversas, ciclo do agente (modelo ↔ ferramentas), aprovações e tarefas.
import { renderMarkdown, escapeHtml } from "./markdown.js";

const $ = (s) => document.querySelector(s);
const DEFAULT_SERVER = "https://kira-cb0.pages.dev";
const MAX_STEPS = 40;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

const els = {
  auth: $("#auth"), authForm: $("#auth-form"), authEmail: $("#auth-email"), authPassword: $("#auth-password"),
  authServer: $("#auth-server"), authStatus: $("#auth-status"), authSubmit: $("#auth-submit"),
  app: $("#app"), convList: $("#conv-list"), convTitle: $("#conv-title"), model: $("#model"),
  thread: $("#thread"), welcome: $("#welcome"), messages: $("#messages"), starters: $("#starters"),
  composer: $("#composer"), input: $("#input"), send: $("#send"),
  taskList: $("#task-list"), taskCount: $("#task-count"), permList: $("#perm-list"), accountEmail: $("#account-email"),
};

// ---------------- Armazenamento local ----------------

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`kira-agent:${key}`);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`kira-agent:${key}`, JSON.stringify(value));
    } catch {
      toast("Armazenamento cheio: apague conversas antigas.", "error");
    }
  },
};

const state = {
  info: null,
  server: store.get("server", DEFAULT_SERVER),
  session: store.get("session", null),
  authEnabled: true,
  models: [],
  convs: store.get("convs", []),
  currentId: null,
  perms: store.get("perms", {}), // nome da ferramenta → "allow"
  running: null, // { convId, aborted }
  ui: {}, // estado visual das chamadas de ferramenta: id → { status, output }
};

const uid = () => crypto.randomUUID();
const saveConvs = () => store.set("convs", state.convs.slice(0, 200));
const current = () => state.convs.find((c) => c.id === state.currentId) || null;

function toast(text, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ---------------- Servidor e login ----------------

// Rede pelo processo principal do app; devolve algo parecido com a resposta do fetch.
async function http(url, { method = "GET", headers = {}, body } = {}) {
  const r = await window.kira.request({ url, method, headers, body });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.text || "{}") };
}

async function authHeaders() {
  const h = { "content-type": "application/json" };
  let s = state.session;
  if (s && s.expires_at * 1000 - Date.now() < 5 * 60_000) s = await refreshSession().catch(() => s);
  if (s) h.authorization = `Bearer ${s.access_token}`;
  return h;
}

async function api(path, body) {
  const res = await http(`${state.server}${path}`, {
    method: body ? "POST" : "GET",
    headers: await authHeaders(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.auth) {
    signOut();
    throw new Error("Sua sessão expirou. Entre de novo.");
  }
  if (!res.ok) {
    const err = new Error(data.error || `Erro HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data;
}

async function authConfig() {
  const res = await http(`${state.server}/api/auth/config`);
  if (!res.ok) throw new Error("Não foi possível falar com o servidor do KIRA.");
  return res.json();
}

async function gotrue(cfg, path, body) {
  const res = await http(`${cfg.url}/auth/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: cfg.anonKey, authorization: `Bearer ${cfg.anonKey}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error_description || data.msg || data.message || `Erro ${res.status}`;
    throw new Error(/invalid login/i.test(msg) ? "Email ou senha incorretos." : /not confirmed/i.test(msg) ? "Confirme o seu email antes de entrar." : msg);
  }
  return data;
}

async function refreshSession() {
  const cfg = await authConfig();
  const s = await gotrue(cfg, "token?grant_type=refresh_token", { refresh_token: state.session.refresh_token });
  state.session = s;
  store.set("session", s);
  return s;
}

els.authForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  state.server = (els.authServer.value.trim() || DEFAULT_SERVER).replace(/\/+$/, "");
  store.set("server", state.server);
  els.authSubmit.disabled = true;
  setAuthStatus("Entrando…");
  try {
    const cfg = await authConfig();
    if (!cfg.enabled) {
      state.authEnabled = false;
      return enterApp();
    }
    const s = await gotrue(cfg, "token?grant_type=password", { email: els.authEmail.value.trim(), password: els.authPassword.value });
    state.session = s;
    store.set("session", s);
    els.authPassword.value = "";
    enterApp();
  } catch (err) {
    setAuthStatus(err.message, "error");
  } finally {
    els.authSubmit.disabled = false;
  }
});

function setAuthStatus(text, kind = "") {
  els.authStatus.textContent = text;
  els.authStatus.className = `status ${kind}`;
}

function showAuth() {
  els.app.hidden = true;
  els.auth.hidden = false;
  els.authServer.value = state.server;
  els.authEmail.focus();
}

function signOut() {
  state.session = null;
  store.set("session", null);
  showAuth();
}
$("#sign-out").addEventListener("click", signOut);

// ---------------- Modelos ----------------

async function loadModels() {
  try {
    const { models } = await api("/api/model");
    state.models = models || [];
  } catch {
    state.models = [];
  }
  const chosen = store.get("model", "");
  els.model.innerHTML = state.models.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`).join("");
  if (state.models.some((m) => m.id === chosen)) els.model.value = chosen;
}
els.model.addEventListener("change", () => store.set("model", els.model.value));

// ---------------- Conversas ----------------

function renderConvList() {
  const list = [...state.convs].sort((a, b) => b.updatedAt - a.updatedAt);
  els.convList.innerHTML = list.length
    ? list
        .map(
          (c) => `<div class="conv ${c.id === state.currentId ? "active" : ""}">
            <button class="conv-open" data-open="${c.id}" title="${escapeHtml(c.title)}">${state.running?.convId === c.id ? "● " : ""}${escapeHtml(c.title)}</button>
            <button class="conv-del" data-del="${c.id}" title="Apagar">✕</button></div>`,
        )
        .join("")
    : `<p class="muted small">Nenhuma conversa ainda.</p>`;
}

els.convList.addEventListener("click", (e) => {
  const open = e.target.closest("[data-open]");
  const del = e.target.closest("[data-del]");
  if (open) openConv(open.dataset.open);
  if (del && confirm("Apagar esta conversa?")) {
    if (state.running?.convId === del.dataset.del) state.running.aborted = true;
    state.convs = state.convs.filter((c) => c.id !== del.dataset.del);
    saveConvs();
    if (state.currentId === del.dataset.del) newConv();
    renderConvList();
  }
});

function newConv() {
  state.currentId = null;
  els.convTitle.textContent = "Nova conversa";
  renderThread();
  renderConvList();
  els.input.focus();
}
$("#new-chat").addEventListener("click", newConv);

function openConv(id) {
  state.currentId = id;
  els.convTitle.textContent = current()?.title || "Conversa";
  renderThread();
  renderConvList();
}

// ---------------- Renderização ----------------

const toolLabel = (name) => state.info?.catalog.find((t) => t.name === name)?.label || name;

function argsSummary(name, args) {
  if (name === "run_command") return `<code>${escapeHtml(args.command || "")}</code>`;
  if (args.path) return `<code>${escapeHtml(args.path)}</code>`;
  if (name === "schedule_task") return escapeHtml(`${args.name || ""} · ${args.frequency || ""} ${args.time || ""}`);
  const keys = Object.keys(args || {});
  return keys.length ? escapeHtml(keys.map((k) => `${k}: ${JSON.stringify(args[k])}`).join(" · ").slice(0, 200)) : "";
}

function renderThread() {
  const conv = current();
  els.welcome.hidden = Boolean(conv?.messages.length);
  if (!conv) {
    els.messages.innerHTML = "";
    return;
  }
  const results = new Map(conv.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m]));
  const html = [];
  for (const m of conv.messages) {
    if (m.role === "user") html.push(`<div class="msg user"><div class="bubble">${escapeHtml(m.content)}</div></div>`);
    else if (m.role === "assistant") {
      if (m.content?.trim()) html.push(`<div class="msg assistant"><div class="prose">${renderMarkdown(m.content)}</div></div>`);
      for (const call of m.tool_calls || []) html.push(toolCard(call, results.get(call.id)));
    } else if (m.role === "note") {
      html.push(`<div class="note ${m.kind || ""}">${escapeHtml(m.content)}</div>`);
    }
  }
  if (state.running?.convId === conv.id && state.running.thinking) html.push(`<div class="msg assistant"><span class="shimmer">${escapeHtml(state.running.thinking)}</span></div>`);
  els.messages.innerHTML = html.join("");
  els.thread.scrollTop = els.thread.scrollHeight;
}

function toolCard(call, result) {
  const ui = state.ui[call.id] || {};
  const status = result ? (result.is_error ? (ui.denied ? "negada" : "erro") : "concluída") : ui.status || "aguardando";
  const actions =
    !result && ui.pending
      ? `<div class="approve">
          <p>${ui.fresh ? "⚠️ Este comando pode alterar o sistema. Aprovar só esta vez?" : `Permitir que o agente use <b>${escapeHtml(toolLabel(call.name))}</b>? Depois de permitir, ela fica liberada.`}</p>
          <button class="btn primary small" data-approve="${call.id}">${ui.fresh ? "Permitir esta vez" : "Permitir"}</button>
          <button class="btn ghost small" data-deny="${call.id}">Negar</button></div>`
      : "";
  const output = result ? `<details><summary>Ver resultado</summary><pre>${escapeHtml(result.content)}</pre></details>` : "";
  return `<div class="tool ${status.replace(/\s/g, "-")}">
      <div class="tool-head"><span class="tool-name">🛠 ${escapeHtml(toolLabel(call.name))}</span><span class="tool-status">${status}</span></div>
      <div class="tool-args">${argsSummary(call.name, call.arguments)}</div>${actions}${output}</div>`;
}

// Aprovações: cada pedido espera o clique do usuário.
const waiting = new Map(); // call id → resolve(boolean)
els.messages.addEventListener("click", (e) => {
  const a = e.target.closest("[data-approve]");
  const d = e.target.closest("[data-deny]");
  const id = a?.dataset.approve || d?.dataset.deny;
  if (!id || !waiting.has(id)) return;
  waiting.get(id)(Boolean(a));
  waiting.delete(id);
});

async function approve(conv, call, scheduled) {
  const allowed = state.perms[call.name] === "allow";
  const fresh = await window.kira.needsFreshApproval(call.name, call.arguments);
  if (allowed && !fresh) return true;
  if (scheduled) return false; // tarefa agendada: só o que já está liberado e nunca comandos que alteram o sistema
  state.ui[call.id] = { pending: true, fresh };
  if (state.currentId === conv.id) renderThread();
  window.kira.notify("KIRA Agent precisa da sua aprovação", toolLabel(call.name));
  const ok = await new Promise((resolve) => waiting.set(call.id, resolve));
  state.ui[call.id] = { status: ok ? "executando" : "negada", denied: !ok };
  if (ok && !fresh) {
    state.perms[call.name] = "allow";
    store.set("perms", state.perms);
  }
  return ok;
}

// ---------------- Ciclo do agente ----------------

function setBusy(busy) {
  els.send.textContent = busy ? "■" : "➤";
  els.send.title = busy ? "Parar" : "Enviar";
}

async function runAgent(conv, { scheduled = false, model } = {}) {
  const run = { convId: conv.id, aborted: false, thinking: "Pensando…" };
  if (!scheduled) {
    state.running = run;
    setBusy(true);
    renderConvList();
  }
  const touch = () => {
    conv.updatedAt = Date.now();
    saveConvs();
    if (state.currentId === conv.id) renderThread();
  };
  try {
    for (let step = 0; step < MAX_STEPS && !run.aborted; step++) {
      touch();
      const res = await api("/api/agent/step", {
        model: model || els.model.value,
        messages: conv.messages.filter((m) => m.role !== "note"),
        tools: state.info.tools,
        system: { platform: state.info.platform, release: state.info.release, arch: state.info.arch, shell: state.info.shell },
        timezone: TZ,
        scheduled,
      });
      if (run.aborted) break;
      conv.messages.push({ role: "assistant", content: res.content || "", tool_calls: res.tool_calls || [], raw: res.raw });
      if (!res.tool_calls?.length) break;
      for (const call of res.tool_calls) {
        if (run.aborted) break;
        run.thinking = "";
        touch();
        const ok = await approve(conv, call, scheduled);
        let result;
        if (!ok) {
          result = { ok: false, output: scheduled ? "Ferramenta não liberada para tarefas agendadas." : "O usuário negou esta ferramenta." };
        } else {
          state.ui[call.id] = { status: "executando" };
          touch();
          result = await window.kira.runTool(call.name, call.arguments);
        }
        conv.messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: result.output, is_error: !result.ok });
      }
      run.thinking = "Analisando…";
    }
    if (run.aborted) conv.messages.push({ role: "note", content: "Agente interrompido." });
  } catch (err) {
    const data = err.data || {};
    const when = data.retryAt ? ` Tente de novo às ${new Date(data.retryAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.` : "";
    conv.messages.push({ role: "note", kind: "error", content: `${err.message}${when}` });
  } finally {
    run.thinking = "";
    if (!scheduled) {
      state.running = null;
      setBusy(false);
    }
    touch();
    renderConvList();
  }
  const last = [...conv.messages].reverse().find((m) => m.role === "assistant" && m.content?.trim());
  return last?.content || "";
}

async function sendMessage(text) {
  if (state.running) return;
  if (!els.model.value) return toast("Nenhum modelo disponível. Configure no painel do KIRA.", "error");
  let conv = current();
  if (!conv) {
    conv = { id: uid(), title: text.replace(/\s+/g, " ").slice(0, 60), messages: [], createdAt: Date.now(), updatedAt: Date.now() };
    state.convs.unshift(conv);
    state.currentId = conv.id;
    els.convTitle.textContent = conv.title;
  }
  conv.messages.push({ role: "user", content: text });
  await runAgent(conv);
}

els.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  if (state.running) {
    state.running.aborted = true;
    for (const [id, resolve] of waiting) (resolve(false), waiting.delete(id));
    return;
  }
  const text = els.input.value.trim();
  if (!text) return;
  els.input.value = "";
  autosize();
  sendMessage(text);
});

function autosize() {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 220)}px`;
}
els.input.addEventListener("input", autosize);
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});

const STARTERS = [
  "Por que meu computador está lento? Investigue e me diga o que fazer.",
  "Faça uma checagem de segurança: portas abertas, programas suspeitos e atualizações.",
  "Quanto espaço tenho em disco e o que está ocupando mais?",
  "Toda segunda às 9h, faça uma checagem de segurança e me mande um resumo.",
];
els.starters.innerHTML = STARTERS.map((s, i) => `<button class="starter" data-s="${i}">${escapeHtml(s)}</button>`).join("");
els.starters.addEventListener("click", (e) => {
  const b = e.target.closest("[data-s]");
  if (b) sendMessage(STARTERS[Number(b.dataset.s)]);
});

// ---------------- Painéis: tarefas e permissões ----------------

document.addEventListener("click", (e) => {
  const open = e.target.closest("[data-panel]");
  if (open) {
    const panel = $(`#panel-${open.dataset.panel}`);
    panel.hidden = false;
    if (open.dataset.panel === "tasks") renderTasks();
    if (open.dataset.panel === "perms") renderPerms();
  }
  if (e.target.closest("[data-close]") || e.target.classList.contains("panel")) e.target.closest(".panel").hidden = true;
});

const FREQ = { daily: "todo dia", weekly: "toda semana", interval: "a cada" };
const WEEK = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

async function renderTasks() {
  const list = await window.kira.schedules.list();
  els.taskCount.textContent = list.length ? String(list.length) : "";
  els.taskList.innerHTML = list.length
    ? list
        .map((t) => {
          const when = t.frequency === "interval" ? `a cada ${t.every_minutes} min` : t.frequency === "weekly" ? `toda ${WEEK[t.weekday]} às ${t.time}` : `${FREQ.daily} às ${t.time}`;
          return `<div class="task"><div><b>${escapeHtml(t.name)}</b> <span class="muted small">${escapeHtml(when)}</span>
            <p class="small">${escapeHtml(t.prompt)}</p>
            <p class="muted small">Próxima: ${new Date(t.nextRun).toLocaleString("pt-BR")}${t.lastRun ? ` · última: ${new Date(t.lastRun).toLocaleString("pt-BR")}` : ""}</p></div>
            <div class="task-actions"><button class="btn ghost small" data-run="${t.id}">Rodar agora</button><button class="btn ghost small" data-rm="${t.id}">Remover</button></div></div>`;
        })
        .join("")
    : `<p class="muted">Nenhuma tarefa agendada.</p>`;
}
els.taskList.addEventListener("click", async (e) => {
  const run = e.target.closest("[data-run]");
  const rm = e.target.closest("[data-rm]");
  if (run) (await window.kira.schedules.runNow(run.dataset.run), toast("Tarefa iniciada."));
  if (rm && confirm("Remover esta tarefa?")) (await window.kira.schedules.remove(rm.dataset.rm), renderTasks());
});

function renderPerms() {
  els.permList.innerHTML = state.info.catalog
    .map(
      (t) => `<label class="perm"><span>${escapeHtml(t.label)}${t.readOnly ? "" : ' <span class="muted small">(pode alterar o sistema)</span>'}</span>
        <input type="checkbox" data-perm="${t.name}" ${state.perms[t.name] === "allow" ? "checked" : ""} /></label>`,
    )
    .join("");
}
els.permList.addEventListener("change", (e) => {
  const box = e.target.closest("[data-perm]");
  if (!box) return;
  if (box.checked) state.perms[box.dataset.perm] = "allow";
  else delete state.perms[box.dataset.perm];
  store.set("perms", state.perms);
});

// Execução agendada: roda numa conversa própria, sem interação.
window.kira.schedules.onRun(async (task) => {
  const conv = {
    id: uid(),
    title: `⏱ ${task.name} — ${new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}`,
    messages: [{ role: "user", content: task.prompt }],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    scheduled: true,
  };
  state.convs.unshift(conv);
  renderConvList();
  const summary = await runAgent(conv, { scheduled: true, model: task.model || els.model.value });
  window.kira.schedules.done(task.id, summary.replace(/[#*`]/g, "").slice(0, 300));
});
window.kira.schedules.onChanged(renderTasks);

// ---------------- Início ----------------

async function enterApp() {
  els.auth.hidden = true;
  els.app.hidden = false;
  els.accountEmail.textContent = state.session?.user?.email || "";
  await loadModels();
  renderConvList();
  newConv();
  renderTasks();
}

(async () => {
  state.info = await window.kira.info();
  try {
    const cfg = await authConfig();
    state.authEnabled = cfg.enabled;
    if (!cfg.enabled || state.session) return enterApp();
  } catch {
    if (state.session) return enterApp();
  }
  showAuth();
})();
