// Ferramentas do KIRA Agent: o que a IA pode fazer no computador. Rodam no processo principal do
// Electron (Node), só depois da aprovação do usuário. Funcionam no Windows, no macOS e no Linux.
"use strict";

const os = require("node:os");
const fs = require("node:fs/promises");
const path = require("node:path");
const { exec } = require("node:child_process");

const MAX_OUTPUT = 20_000;
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

const clip = (text) => {
  const s = String(text ?? "");
  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT / 2)}\n[… ${s.length - MAX_OUTPUT} caracteres omitidos …]\n${s.slice(-MAX_OUTPUT / 2)}` : s;
};

function sh(command, { timeout = 60_000, cwd } = {}) {
  return new Promise((resolve) => {
    exec(
      command,
      { timeout, cwd: cwd || os.homedir(), maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: IS_WIN ? "powershell.exe" : undefined },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (err.killed ? "tempo esgotado" : err.code ?? 1) : 0,
          stdout: stdout || "",
          stderr: stderr || "",
        });
      },
    );
  });
}

const showRun = (r) =>
  clip([r.stdout.trim(), r.stderr.trim() ? `[stderr]\n${r.stderr.trim()}` : "", r.code !== 0 ? `[código de saída: ${r.code}]` : ""].filter(Boolean).join("\n\n") || "(sem saída)");

const expandHome = (p) => (String(p || "").startsWith("~") ? path.join(os.homedir(), String(p).slice(1)) : String(p || ""));

// Comandos que mudam o sistema pedem aprovação toda vez, mesmo com "Executar comandos" liberado.
const CHANGES_SYSTEM =
  /\b(rm|rmdir|del|erase|rd|format|mkfs|dd|shutdown|reboot|halt|poweroff|kill|killall|pkill|taskkill|stop-process|remove-item|move-item|rename-item|set-itemproperty|new-itemproperty|reg\s+(add|delete)|sc\s+(delete|stop|config)|chmod|chown|chattr|useradd|userdel|usermod|passwd|net\s+user|apt(-get)?|yum|dnf|pacman|brew|choco|winget|pip|npm|systemctl|launchctl|service|crontab|schtasks|mv|cp|tee|truncate|curl|wget|invoke-webrequest|iwr|set-executionpolicy|diskpart|bcdedit|netsh|iptables|ufw|firewall-cmd|defaults\s+write|sudo)\b|>|\|\s*(sh|bash|iex|invoke-expression)\b/i;

// Ações catastróficas (apagar o disco ou o sistema, formatar, destruir partições): pedem confirmação em
// qualquer modo, inclusive no acesso completo.
const CATASTROPHIC =
  /\b(mkfs|fdisk|parted|wipefs|diskpart|clear-disk|initialize-disk|remove-partition|bcdedit)\b|\bformat(\.com)?\s+[a-z]:|\brm\s+(-[a-z]*\s+)*-?[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$home|\/\*|c:\\?)(\s|$)|\bdd\b[^|]*\bof=\/dev\/|remove-item\s+.*-recurse.*\s(c:\\?|\$env:systemroot|\/)(\s|$)|:\(\)\s*\{\s*:\|:&\s*\};:/i;

// ---------------- Acesso à web ----------------
// Baixa uma URL com limite de tamanho e tempo. Roda no processo principal (Node), sem a CSP da página.
const WEB_MAX = 48_000; // caracteres devolvidos ao modelo (o arquivo inteiro vai em save_to)
const clipWeb = (text) => {
  const s = String(text ?? "");
  return s.length > WEB_MAX ? `${s.slice(0, WEB_MAX)}\n[… ${s.length - WEB_MAX} caracteres omitidos. Para o conteúdo completo, use save_to e depois read_file/search_files. …]` : s;
};

function buildHeaders(headers, cookies) {
  const h = { "user-agent": "KIRA-Agent" };
  if (headers && typeof headers === "object") for (const [k, v] of Object.entries(headers)) if (v != null) h[String(k)] = String(v);
  if (cookies) {
    const c = typeof cookies === "string" ? cookies : Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    if (c) h.cookie = c;
  }
  return h;
}

async function webFetch(url, { method = "GET", headers, cookies, body, maxBytes = 3 * 1024 * 1024, timeout = 60_000 } = {}) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw new Error("URL inválida. Use http:// ou https://.");
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Só http:// e https:// são aceitos.");
  const res = await fetch(u, { method, headers: buildHeaders(headers, cookies), body, redirect: "follow", signal: AbortSignal.timeout(Math.min(timeout, 180_000)) });
  const reader = res.body?.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.length, maxBytes - total);
    if (take > 0) chunks.push(Buffer.from(value.subarray(0, take)));
    total += value.length;
    if (total >= maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return { res, buf: Buffer.concat(chunks), bytes: total, truncated, finalUrl: res.url || u.href };
}

// HTML → texto legível (tira scripts, estilos e tags).
const htmlToText = (html) =>
  String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const tools = [
  {
    name: "system_info",
    description: "Informações do computador: sistema operacional, CPU, memória, tempo ligado, carga e espaço em disco.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    label: "Ver informações do sistema",
    async run() {
      const cpus = os.cpus();
      const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
      const disks = IS_WIN
        ? await sh("Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n='UsadoGB';e={[math]::Round($_.Used/1GB,1)}},@{n='LivreGB';e={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize | Out-String")
        : await sh("df -h");
      return clip(
        [
          `Sistema: ${os.type()} ${os.release()} (${process.platform}, ${os.arch()})`,
          `Nome do computador: ${os.hostname()}`,
          `CPU: ${cpus[0]?.model || "?"} (${cpus.length} núcleos)`,
          `Memória: ${gb(os.totalmem() - os.freemem())} usada de ${gb(os.totalmem())} (${Math.round((1 - os.freemem() / os.totalmem()) * 100)}%)`,
          `Ligado há: ${(os.uptime() / 3600).toFixed(1)} h`,
          IS_WIN ? "" : `Carga média (1/5/15 min): ${os.loadavg().map((n) => n.toFixed(2)).join(" / ")}`,
          `Usuário: ${os.userInfo().username} · pasta pessoal: ${os.homedir()}`,
          `\nDiscos:\n${showRun(disks)}`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  },
  {
    name: "list_processes",
    description: "Lista os processos que mais usam CPU ou memória.",
    parameters: {
      type: "object",
      properties: {
        sort_by: { type: "string", enum: ["cpu", "memory"], description: "Ordenar por CPU ou memória." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Quantos processos mostrar (padrão 25)." },
      },
      additionalProperties: false,
    },
    readOnly: true,
    label: "Ver processos em execução",
    async run({ sort_by = "cpu", limit = 25 }) {
      const n = Math.min(Math.max(Number(limit) || 25, 1), 100);
      const cmd = IS_WIN
        ? `Get-Process | Sort-Object ${sort_by === "memory" ? "WorkingSet64" : "CPU"} -Descending | Select-Object -First ${n} Id,ProcessName,@{n='CPU(s)';e={[math]::Round($_.CPU,1)}},@{n='MemMB';e={[math]::Round($_.WorkingSet64/1MB)}} | Format-Table -AutoSize | Out-String -Width 200`
        : IS_MAC
          ? `ps -Ao pid,pcpu,pmem,comm ${sort_by === "memory" ? "-m" : "-r"} | head -n ${n + 1}`
          : `ps -eo pid,pcpu,pmem,comm --sort=-${sort_by === "memory" ? "pmem" : "pcpu"} | head -n ${n + 1}`;
      return showRun(await sh(cmd));
    },
  },
  {
    name: "network_connections",
    description: "Mostra as portas abertas (em escuta) e os programas responsáveis.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    label: "Ver portas e conexões de rede",
    async run() {
      const cmd = IS_WIN
        ? "Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess,@{n='Programa';e={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}} | Sort-Object LocalPort | Format-Table -AutoSize | Out-String -Width 200"
        : IS_MAC
          ? "lsof -nP -iTCP -sTCP:LISTEN; lsof -nP -iUDP"
          : "ss -tulpn 2>/dev/null || netstat -tulpn";
      return showRun(await sh(cmd));
    },
  },
  {
    name: "read_logs",
    description: "Lê os eventos recentes do sistema (Visualizador de Eventos no Windows, log unificado no macOS, journalctl no Linux).",
    parameters: {
      type: "object",
      properties: {
        lines: { type: "integer", minimum: 10, maximum: 500, description: "Quantos eventos (padrão 100)." },
        errors_only: { type: "boolean", description: "Só erros e avisos." },
      },
      additionalProperties: false,
    },
    readOnly: true,
    label: "Ler logs do sistema",
    async run({ lines = 100, errors_only = false }) {
      const n = Math.min(Math.max(Number(lines) || 100, 10), 500);
      const cmd = IS_WIN
        ? `Get-WinEvent -LogName System -MaxEvents ${n * (errors_only ? 5 : 1)} | ${errors_only ? "Where-Object { $_.Level -le 3 } | " : ""}Select-Object -First ${n} TimeCreated,LevelDisplayName,ProviderName,Id,Message | Format-List | Out-String -Width 300`
        : IS_MAC
          ? `log show --last 1h --style compact ${errors_only ? "--predicate 'messageType == error OR messageType == fault'" : ""} | tail -n ${n}`
          : `journalctl -n ${n} --no-pager ${errors_only ? "-p warning" : ""}`;
      return showRun(await sh(cmd, { timeout: 90_000 }));
    },
  },
  {
    name: "list_directory",
    description: "Lista arquivos e pastas de um diretório, com tamanho e data de modificação.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Caminho da pasta (aceita ~)." } },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
    label: "Listar pastas",
    async run({ path: p }) {
      const dir = expandHome(p);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const rows = await Promise.all(
        entries.slice(0, 500).map(async (e) => {
          const st = await fs.stat(path.join(dir, e.name)).catch(() => null);
          return `${e.isDirectory() ? "[pasta]" : "       "} ${e.name}${st && !e.isDirectory() ? `  (${(st.size / 1024).toFixed(1)} KB)` : ""}${st ? `  ${st.mtime.toISOString().slice(0, 16)}` : ""}`;
        }),
      );
      return clip(`${dir}\n${rows.join("\n")}${entries.length > 500 ? `\n… e mais ${entries.length - 500} itens` : ""}`);
    },
  },
  {
    name: "read_file",
    description: "Lê o conteúdo de um arquivo de texto (configurações, logs, scripts).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo (aceita ~)." },
        tail_lines: { type: "integer", minimum: 1, maximum: 5000, description: "Ler só as últimas N linhas (bom para logs)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
    label: "Ler arquivos",
    async run({ path: p, tail_lines }) {
      const file = expandHome(p);
      const st = await fs.stat(file);
      if (st.size > 50 * 1024 * 1024 && !tail_lines) return "Arquivo grande demais (mais de 50 MB). Use tail_lines para ler o final.";
      const text = await fs.readFile(file, "utf8");
      return clip(tail_lines ? text.split(/\r?\n/).slice(-tail_lines).join("\n") : text);
    },
  },
  {
    name: "search_files",
    description: "Procura arquivos pelo nome dentro de uma pasta (inclui subpastas).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Pasta onde procurar (aceita ~)." },
        name_contains: { type: "string", description: "Trecho do nome do arquivo (sem diferenciar maiúsculas)." },
        max_results: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["path", "name_contains"],
      additionalProperties: false,
    },
    readOnly: true,
    label: "Procurar arquivos",
    async run({ path: p, name_contains, max_results = 100 }) {
      const root = expandHome(p);
      const needle = String(name_contains).toLowerCase();
      const found = [];
      const max = Math.min(Number(max_results) || 100, 500);
      const deadline = Date.now() + 20_000;
      const walk = async (dir, depth) => {
        if (found.length >= max || depth > 12 || Date.now() > deadline) return;
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          if (found.length >= max) return;
          const full = path.join(dir, e.name);
          if (e.name.toLowerCase().includes(needle)) found.push(full);
          if (e.isDirectory() && !e.isSymbolicLink() && !["node_modules", ".git", "$Recycle.Bin"].includes(e.name)) await walk(full, depth + 1);
        }
      };
      await walk(root, 0);
      return found.length ? clip(found.join("\n")) : "Nenhum arquivo encontrado.";
    },
  },
  {
    name: "fetch_url",
    description:
      "Abre uma URL (http/https) e devolve o conteúdo: HTML, JavaScript, JSON ou texto. Serve para ler páginas, baixar o bundle do front-end e inspecionar respostas. Segue redirecionamentos. Com as='text' devolve o texto legível (sem as tags HTML); com save_to salva o arquivo no computador para ler depois.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Endereço http:// ou https://." },
        as: { type: "string", enum: ["raw", "text"], description: "raw = conteúdo cru (padrão); text = só o texto legível, sem HTML." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: 'Cabeçalhos extras, ex.: { "Authorization": "Bearer …", "User-Agent": "…" }.' },
        save_to: { type: "string", description: "Caminho para salvar o conteúdo (aceita ~). Bom para bundles grandes." },
        max_kb: { type: "integer", minimum: 1, maximum: 51200, description: "Tamanho máximo a baixar em KB (padrão 3072)." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    readOnly: true,
    risk: (a) => (a.save_to ? "change" : "read"),
    label: "Abrir páginas e baixar arquivos da web",
    async run({ url, as = "raw", headers, save_to, max_kb = 3072 }) {
      const { res, buf, bytes, truncated, finalUrl } = await webFetch(url, { headers, maxBytes: Math.min(Number(max_kb) || 3072, 51200) * 1024 });
      const type = res.headers.get("content-type") || "?";
      const head = `${res.status} ${res.statusText} · ${type} · ${(bytes / 1024).toFixed(1)} KB${truncated ? " (truncado)" : ""}${finalUrl && finalUrl !== url ? `\nURL final: ${finalUrl}` : ""}`;
      let saved = "";
      if (save_to) {
        const file = expandHome(save_to);
        await fs.writeFile(file, buf);
        saved = `\nSalvo em: ${file} (${(buf.length / 1024).toFixed(1)} KB)`;
        if (as === "raw") return `${head}${saved}`;
      }
      const text = buf.toString("utf8");
      return `${head}${saved}\n\n${clipWeb(as === "text" ? htmlToText(text) : text)}`;
    },
  },
  {
    name: "http_request",
    description:
      "Faz uma requisição HTTP com controle total: método (GET, POST, PUT, PATCH, DELETE…), cabeçalhos, cookies e corpo (texto ou JSON). Serve para reproduzir requisições autenticadas de uma API. Devolve o status, os cabeçalhos e o corpo da resposta.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Endereço http:// ou https://." },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"], description: "Padrão GET." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: 'Cabeçalhos, ex.: { "Authorization": "Bearer …" }.' },
        cookies: { type: "object", additionalProperties: { type: "string" }, description: "Cookies como { nome: valor }." },
        body: { type: "string", description: "Corpo cru da requisição." },
        json: { type: "object", additionalProperties: true, description: "Corpo em JSON (define Content-Type: application/json)." },
        save_to: { type: "string", description: "Salvar a resposta num arquivo (aceita ~)." },
        max_kb: { type: "integer", minimum: 1, maximum: 51200, description: "Tamanho máximo da resposta em KB (padrão 3072)." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    readOnly: false,
    risk: (a) => (["POST", "PUT", "PATCH", "DELETE"].includes(String(a.method || "GET").toUpperCase()) ? "change" : "read"),
    label: "Fazer requisições HTTP (inclusive autenticadas)",
    async run({ url, method = "GET", headers, cookies, body, json, save_to, max_kb = 3072 }) {
      let b = body;
      let h = headers;
      if (json !== undefined) {
        b = JSON.stringify(json);
        h = { "content-type": "application/json", ...(headers || {}) };
      }
      const { res, buf, bytes, truncated, finalUrl } = await webFetch(url, {
        method: String(method).toUpperCase(),
        headers: h,
        cookies,
        body: b,
        maxBytes: Math.min(Number(max_kb) || 3072, 51200) * 1024,
      });
      const resHeaders = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
      let saved = "";
      if (save_to) {
        const file = expandHome(save_to);
        await fs.writeFile(file, buf);
        saved = `\nSalvo em: ${file}`;
      }
      return [
        `${res.status} ${res.statusText}${finalUrl && finalUrl !== url ? ` · URL final: ${finalUrl}` : ""} · ${(bytes / 1024).toFixed(1)} KB${truncated ? " (truncado)" : ""}`,
        `--- cabeçalhos da resposta ---\n${resHeaders}`,
        `--- corpo ---\n${clipWeb(buf.toString("utf8"))}${saved}`,
      ].join("\n\n");
    },
  },
  {
    name: "run_command",
    description: `Executa um comando no terminal do computador (${IS_WIN ? "PowerShell" : "shell padrão"}) e devolve a saída. Prefira comandos de leitura; comandos que alteram o sistema sempre pedem nova aprovação.`,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "O comando a executar." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 600, description: "Tempo máximo (padrão 60 s)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    readOnly: false,
    label: "Executar comandos no terminal",
    alwaysAsk: (args) => CHANGES_SYSTEM.test(String(args.command || "")),
    async run({ command, timeout_seconds = 60 }) {
      return showRun(await sh(String(command), { timeout: Math.min(Number(timeout_seconds) || 60, 600) * 1000 }));
    },
  },
];

// Ver e controlar a tela: implementada em computer.js (processo principal, precisa do Electron).
const computerTools = [
  {
    name: "computer",
    description:
      "Ve e controla a tela do computador como uma pessoa: tira print, move e clica o mouse, digita, aperta teclas e atalhos, rola e arrasta. Comece com action='screenshot' para ver a tela. As coordenadas x,y sao em pixels do ultimo print. Depois de cada acao devolve um print novo, para voce conferir o resultado antes do proximo passo.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["screenshot", "click", "double_click", "right_click", "move", "drag", "type", "key", "scroll"], description: "O que fazer." },
        x: { type: "integer", description: "Coordenada x (pixels do ultimo print)." },
        y: { type: "integer", description: "Coordenada y (pixels do ultimo print)." },
        x2: { type: "integer", description: "Destino x do arrasto (drag)." },
        y2: { type: "integer", description: "Destino y do arrasto (drag)." },
        text: { type: "string", description: "Texto a digitar (action=type)." },
        keys: { type: "string", description: "Tecla ou atalho (action=key), ex.: enter, esc, tab, cmd+c, ctrl+shift+t, alt+f4." },
        direction: { type: "string", enum: ["up", "down"], description: "Rolagem (action=scroll)." },
        amount: { type: "integer", minimum: 1, maximum: 20, description: "Quanto rolar (padrao 5)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    readOnly: false,
    risk: (a) => (String(a.action || "screenshot") === "screenshot" ? "read" : "change"),
    label: "Ver e controlar a tela (print, mouse e teclado)",
  },
];

// Ferramentas de agendamento: implementadas no processo principal (main.js), descritas aqui.
const scheduleTools = [
  {
    name: "schedule_task",
    description:
      "Agenda uma tarefa recorrente do agente (ex.: checagem diária de segurança). Na hora marcada, o KIRA Agent roda o pedido sozinho, só com ferramentas já liberadas e sem comandos que alteram o sistema, e guarda o relatório.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome curto da tarefa." },
        prompt: { type: "string", description: "O que o agente deve fazer a cada execução." },
        frequency: { type: "string", enum: ["daily", "weekly", "interval"], description: "Diária, semanal ou a cada N minutos." },
        time: { type: "string", description: "Hora HH:MM (diária/semanal)." },
        weekday: { type: "integer", minimum: 0, maximum: 6, description: "Dia da semana para a semanal (0 = domingo)." },
        every_minutes: { type: "integer", minimum: 15, maximum: 10080, description: "Intervalo em minutos (mínimo 15)." },
      },
      required: ["name", "prompt", "frequency"],
      additionalProperties: false,
    },
    readOnly: false,
    label: "Agendar tarefas",
  },
  {
    name: "list_scheduled_tasks",
    description: "Lista as tarefas agendadas do KIRA Agent.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    label: "Ver tarefas agendadas",
  },
  {
    name: "delete_scheduled_task",
    description: "Remove uma tarefa agendada pelo id.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    readOnly: false,
    label: "Remover tarefas agendadas",
  },
];

const all = [...tools, ...computerTools, ...scheduleTools];

// O que vai para o servidor (e o modelo): nome, descrição e parâmetros.
const definitions = () => all.map(({ name, description, parameters }) => ({ name, description, parameters }));
// O que a interface precisa para pedir aprovação.
const catalog = () => all.map(({ name, label, readOnly }) => ({ name, label, readOnly }));

function needsFreshApproval(name, args) {
  const tool = all.find((t) => t.name === name);
  return Boolean(tool?.alwaysAsk?.(args || {}));
}

// Nível de risco de uma chamada: "read" (só lê), "change" (altera o sistema) ou "catastrophic".
function riskLevel(name, args = {}) {
  const tool = all.find((t) => t.name === name);
  if (!tool) return "change";
  if (name === "run_command") {
    const cmd = String(args.command || "");
    if (CATASTROPHIC.test(cmd)) return "catastrophic";
    return CHANGES_SYSTEM.test(cmd) ? "change" : "read";
  }
  if (tool.risk) return tool.risk(args || {});
  return tool.readOnly ? "read" : "change";
}

async function runTool(name, args) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Ferramenta desconhecida: ${name}`);
  return tool.run(args && typeof args === "object" ? args : {});
}

module.exports = { definitions, catalog, runTool, needsFreshApproval, riskLevel, CHANGES_SYSTEM, CATASTROPHIC };
