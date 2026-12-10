// CÓPIA de functions/_lib/toolcalls.js para o app usar modelos locais (Ollama) direto, sem a nuvem.
// Mantenha em sincronia com o original se mexer na lógica de tool calling.
// Camada de compatibilidade de chamadas de ferramenta (tool calling).
//
// O KIRA fala o padrão OpenAI (`tool_calls` estruturado). Alguns fornecedores, porém:
//  - devolvem a chamada como TEXTO no `content`, no formato nativo do modelo:
//      DSML do DeepSeek V3.2/V4  <｜DSML｜function_calls><｜DSML｜invoke name="x"><｜DSML｜parameter name="p" string="true">v</｜DSML｜parameter>…
//      DeepSeek V3/R1/V3.1       <｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>x\n```json\n{…}\n```<｜tool▁call▁end｜>…
//      Hermes/Qwen               <tool_call>{"name":"x","arguments":{…}}</tool_call>
//  - respondem em streaming (SSE) mesmo sem pedir, com os argumentos picados em vários pedaços;
//  - só repassam ao modelo a ÚLTIMA de várias mensagens `tool` seguidas (visto no Hub Império).
// Este módulo converte tudo para chamadas estruturadas, valida nome e parâmetros contra as ferramentas
// declaradas, remove duplicadas e nunca deixa a marcação crua chegar à interface.

// ---------------- Detecção e extração de chamadas em texto ----------------

const BAR = "[｜|]"; // o DeepSeek usa a barra larga U+FF5C; alguns fornecedores trocam pela ASCII
const SEP = "[▁_ ]"; // "▁" (U+2581) separa as palavras dos tokens do DeepSeek V3

// Normaliza só os marcadores DSML (o resto do texto fica idêntico): <｜DSML｜invoke → <dsml:invoke
const normalizeDsml = (text) => text.replace(new RegExp(`<\\s*(\\/?)\\s*${BAR}\\s*DSML\\s*${BAR}\\s*`, "gi"), "<$1dsml:");

const RE_DSML_ANY = new RegExp(`<\\s*\\/?\\s*${BAR}\\s*DSML\\s*${BAR}`, "i");
const RE_LEGACY_ANY = new RegExp(`<${BAR}tool${SEP}call`, "i");
const RE_HERMES_ANY = /<tool_call>/i;
// Tokens especiais soltos que às vezes vazam junto (fim de frase, início de resposta etc.).
const RE_STRAY_TOKENS = new RegExp(`<${BAR}(?:end${SEP}of${SEP}sentence|begin${SEP}of${SEP}sentence|Assistant|User|tool${SEP}outputs?${SEP}(?:begin|end)|tool${SEP}output${SEP}(?:begin|end))${BAR}>`, "gi");

export const hasToolMarkup = (text) => {
  const s = String(text || "");
  return RE_DSML_ANY.test(s) || RE_LEGACY_ANY.test(s) || RE_HERMES_ANY.test(s);
};

function parseValue(raw, isString) {
  let v = raw;
  if (v.startsWith("\n")) v = v.slice(1);
  if (v.endsWith("\n")) v = v.slice(0, -1);
  if (isString === "true") return v;
  try {
    return JSON.parse(v.trim());
  } catch {
    return v; // sem o atributo ou JSON inválido: fica como texto
  }
}

function parseDsml(text, out) {
  let s = normalizeDsml(text);
  const invokes = [];
  const reInvoke = /<dsml:invoke\s+name\s*=\s*"([^"]*)"\s*>([\s\S]*?)(?:<\/dsml:invoke>|(?=<dsml:invoke\b)|(?=<\/dsml:function_calls>)|$)/g;
  let m;
  while ((m = reInvoke.exec(s))) {
    const body = m[2];
    const closed = m[0].endsWith("</dsml:invoke>") || /<\/dsml:parameter>\s*$/.test(body) || !body.trim();
    const args = {};
    const reParam = /<dsml:parameter\s+name\s*=\s*"([^"]*)"(?:\s+string\s*=\s*"(true|false)")?\s*>([\s\S]*?)<\/dsml:parameter>/g;
    let p;
    while ((p = reParam.exec(body))) args[p[1]] = parseValue(p[3], p[2]);
    // Parâmetro aberto e nunca fechado: resposta cortada no meio.
    const leftover = body.replace(/<dsml:parameter\s[^>]*>[\s\S]*?<\/dsml:parameter>/g, "");
    const dangling = /<dsml:parameter\b/.test(leftover);
    if (dangling || (!closed && !Object.keys(args).length)) out.incomplete.push(m[1] || "?");
    else invokes.push({ name: m[1].trim(), arguments: args, format: "dsml" });
  }
  out.calls.push(...invokes);
  // Remove todos os blocos e marcadores DSML do texto mostrado.
  s = s
    .replace(/<dsml:function_calls>[\s\S]*?(?:<\/dsml:function_calls>|$)/g, "")
    .replace(/<dsml:invoke\b[\s\S]*?(?:<\/dsml:invoke>|$)/g, "")
    .replace(/<\/?dsml:[^>]*>/g, "");
  return s;
}

function parseLegacy(text, out) {
  const begin = new RegExp(`<${BAR}tool${SEP}call${SEP}begin${BAR}>`, "gi");
  const end = new RegExp(`<${BAR}tool${SEP}call${SEP}end${BAR}>`, "i");
  const sep = new RegExp(`<${BAR}tool${SEP}sep${BAR}>`, "i");
  const parts = text.split(begin);
  for (const part of parts.slice(1)) {
    const endAt = part.search(end);
    if (endAt < 0) {
      out.incomplete.push("?");
      continue;
    }
    let inner = part.slice(0, endAt);
    let name;
    let args;
    const pieces = inner.split(sep);
    if (pieces.length < 2) continue;
    if (/^\s*function\s*$/i.test(pieces[0])) {
      // V3/R1: function<sep>nome\n```json\n{…}\n```
      const rest = pieces.slice(1).join("");
      const nl = rest.indexOf("\n");
      name = (nl < 0 ? rest : rest.slice(0, nl)).trim();
      args = nl < 0 ? "{}" : rest.slice(nl + 1);
    } else {
      // V3.1: nome<sep>{…}
      name = pieces[0].trim();
      args = pieces.slice(1).join("");
    }
    args = args.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    let parsed;
    try {
      parsed = args ? JSON.parse(args) : {};
    } catch {
      out.badJson.push(name);
      parsed = null;
    }
    if (parsed && typeof parsed === "object") out.calls.push({ name, arguments: parsed, format: "deepseek-legacy" });
  }
  return text
    .replace(new RegExp(`<${BAR}tool${SEP}calls${SEP}begin${BAR}>[\\s\\S]*?(?:<${BAR}tool${SEP}calls${SEP}end${BAR}>|$)`, "gi"), "")
    .replace(new RegExp(`<${BAR}tool${SEP}call${SEP}begin${BAR}>[\\s\\S]*?(?:<${BAR}tool${SEP}call${SEP}end${BAR}>|$)`, "gi"), "")
    .replace(new RegExp(`<${BAR}tool${SEP}[a-z▁_ ]+${BAR}>`, "gi"), "");
}

function parseHermes(text, out) {
  const re = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi;
  let m;
  while ((m = re.exec(text))) {
    try {
      const obj = JSON.parse(m[1]);
      const name = obj.name || obj.function?.name;
      let args = obj.arguments ?? obj.parameters ?? obj.function?.arguments ?? {};
      if (typeof args === "string") args = JSON.parse(args || "{}");
      if (name) out.calls.push({ name: String(name), arguments: args, format: "hermes" });
    } catch {
      out.badJson.push("tool_call");
    }
  }
  return text.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "");
}

/**
 * Procura chamadas de ferramenta escritas como texto. Devolve o texto limpo (sem marcação)
 * e as chamadas encontradas: { content, calls: [{ name, arguments, format }], incomplete, badJson }.
 */
export function extractTextToolCalls(text) {
  const out = { calls: [], incomplete: [], badJson: [] };
  let s = String(text || "");
  if (RE_DSML_ANY.test(s)) s = parseDsml(s, out);
  if (RE_LEGACY_ANY.test(s)) s = parseLegacy(s, out);
  if (RE_HERMES_ANY.test(s)) s = parseHermes(s, out);
  s = s.replace(RE_STRAY_TOKENS, "").replace(/\n{3,}/g, "\n\n").trim();
  return { content: s, ...out };
}

// ---------------- Validação contra as ferramentas declaradas ----------------

const typeOf = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v);

// Converte valores que vieram como texto quando o esquema pede outro tipo ("25" → 25, "true" → true).
function coerce(value, schema) {
  if (!schema || value === undefined) return value;
  const t = schema.type;
  if (typeof value === "string") {
    const v = value.trim();
    if ((t === "integer" || t === "number") && v !== "" && !Number.isNaN(Number(v))) return Number(v);
    if (t === "boolean" && /^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
    if ((t === "object" || t === "array") && /^[[{]/.test(v)) {
      try {
        return JSON.parse(v);
      } catch {
        return value;
      }
    }
  }
  if (t === "string" && (typeof value === "number" || typeof value === "boolean")) return String(value);
  return value;
}

function checkValue(value, schema, path) {
  if (!schema) return null;
  const t = schema.type;
  const actual = typeOf(value);
  if (t && !(actual === t || (t === "number" && actual === "integer"))) return `${path} deveria ser ${t}, veio ${actual}`;
  if (schema.enum && !schema.enum.includes(value)) return `${path} deve ser um de: ${schema.enum.join(", ")}`;
  if ((t === "integer" || t === "number") && typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} deve ser no mínimo ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} deve ser no máximo ${schema.maximum}`;
  }
  return null;
}

/** Valida e normaliza os argumentos. Devolve { args, error }. */
export function validateArguments(args, schema = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, error: "os argumentos devem ser um objeto JSON" };
  const props = schema.properties || {};
  const clean = {};
  for (const [k, v] of Object.entries(args)) {
    if (!props[k]) {
      if (schema.additionalProperties === false) continue; // parâmetro inventado: ignora em vez de falhar
      clean[k] = v;
      continue;
    }
    clean[k] = coerce(v, props[k]);
  }
  for (const req of schema.required || []) {
    if (clean[req] === undefined || clean[req] === null || clean[req] === "") return { args: clean, error: `falta o parâmetro obrigatório "${req}"` };
  }
  for (const [k, v] of Object.entries(clean)) {
    const err = checkValue(v, props[k], `"${k}"`);
    if (err) return { args: clean, error: err };
  }
  return { args: clean, error: null };
}

const stableStringify = (v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`
    : JSON.stringify(v);

export const callSignature = (name, args) => `${name}:${stableStringify(args || {})}`;

let idCounter = 0;
const newId = (prefix) => `${prefix}${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/gi, "");

/**
 * Junta as chamadas nativas e as recuperadas do texto num só formato, validadas contra `tools`.
 * Chamadas com nome desconhecido ou parâmetros inválidos voltam com `invalid` (o app não executa,
 * só devolve o erro ao modelo para ele corrigir). Duplicadas na mesma resposta são descartadas.
 */
export function normalizeToolCalls(calls, tools = [], { dedup = true } = {}) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const seen = new Set();
  const ids = new Set();
  const out = [];
  const dropped = [];
  for (const c of calls) {
    const original = String(c.name || "").trim();
    // O nome volta no histórico; um nome fora do padrão faria o provedor recusar a conversa inteira.
    const name = /^[a-zA-Z0-9_-]{1,64}$/.test(original) ? original : "ferramenta_invalida";
    const tool = byName.get(name);
    let args = c.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args || "{}");
      } catch {
        args = null;
      }
    }
    let id = typeof c.id === "string" && /^[\w.:-]{1,128}$/.test(c.id) ? c.id : "";
    if (!id || ids.has(id)) id = newId(c.format === "native" || !c.format ? "call" : "kira");
    let invalid = null;
    if (!tool) {
      invalid = `a ferramenta "${(original || "(sem nome)").slice(0, 80)}" não existe. Use uma destas: ${[...byName.keys()].join(", ")}`;
    } else if (args === null) {
      invalid = "os argumentos não são um JSON válido";
      args = {};
    } else {
      const v = validateArguments(args, tool.parameters);
      args = v.args;
      invalid = v.error;
    }
    const sig = callSignature(name, args);
    if (dedup && seen.has(sig)) {
      dropped.push(name);
      continue;
    }
    seen.add(sig);
    ids.add(id);
    out.push({ id, name, arguments: args || {}, ...(invalid ? { invalid } : {}) });
  }
  return { calls: out, dropped };
}

// ---------------- Leitura da resposta (JSON ou SSE, com pedaços) ----------------

/**
 * Lê a resposta de /chat/completions venha ela inteira (JSON) ou em streaming (SSE), juntando
 * os pedaços de texto, de raciocínio e dos argumentos de cada chamada (pelo `index`).
 */
export async function readChatCompletion(res) {
  const type = res.headers.get("content-type") || "";
  const text = await res.text();
  if (!type.includes("event-stream") && !/^\s*data:/.test(text)) {
    const data = JSON.parse(text);
    const msg = data?.choices?.[0]?.message;
    if (!msg) return null;
    return {
      content: typeof msg.content === "string" ? msg.content : Array.isArray(msg.content) ? msg.content.map((p) => p.text || "").join("") : "",
      reasoning: msg.reasoning_content ?? msg.reasoning ?? "",
      toolCalls: (msg.tool_calls || []).map((c) => ({ id: c.id, name: c.function?.name || "", arguments: c.function?.arguments ?? "{}" })),
      finish: data.choices[0].finish_reason || null,
      usage: data.usage || null,
      streamed: false,
    };
  }
  let content = "";
  let reasoning = "";
  let finish = null;
  let usage = null;
  const acc = new Map();
  for (const line of text.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("data:")) continue;
    const payload = l.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const d = choice.delta || choice.message || {};
    if (typeof d.content === "string") content += d.content;
    const r = d.reasoning_content ?? d.reasoning;
    if (typeof r === "string") reasoning += r;
    for (const [i, tc] of (d.tool_calls || []).entries()) {
      const key = tc.index ?? i;
      const a = acc.get(key) || { id: "", name: "", arguments: "" };
      if (tc.id) a.id = tc.id;
      if (tc.function?.name) a.name = a.name && !a.name.endsWith(tc.function.name) ? a.name + tc.function.name : tc.function.name;
      if (typeof tc.function?.arguments === "string") a.arguments += tc.function.arguments;
      else if (tc.function?.arguments && typeof tc.function.arguments === "object") a.arguments = JSON.stringify(tc.function.arguments);
      acc.set(key, a);
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  return { content, reasoning, toolCalls: [...acc.values()].map((a) => ({ ...a, arguments: a.arguments || "{}" })), finish, usage, streamed: true };
}

// ---------------- Imagens (fotos do usuário e prints da tela) ----------------

const IMG_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMG_CHARS = 4_000_000;
export const cleanImage = (v) => (typeof v === "string" && v.length <= MAX_IMG_CHARS && IMG_RE.test(v) ? v : null);
export const cleanImages = (list, max = 4) => (Array.isArray(list) ? list.map(cleanImage).filter(Boolean).slice(0, max) : []);
const imagesOf = (m) => (m.role === "tool" ? (m.image ? [m.image] : []) : m.images || []);
export const hasImages = (messages) => messages.some((m) => imagesOf(m).length);

// Só as imagens mais recentes vão para o modelo (as antigas viram uma nota): poupa tamanho e custo.
export function pruneImages(messages, keep = 2) {
  let seen = 0;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (!imagesOf(m).length) continue;
    seen++;
    if (seen <= keep) continue;
    out[i] = m.role === "tool" ? { ...m, image: undefined, content: `${m.content}\n[print antigo omitido]` } : { ...m, images: undefined, content: `${m.content}\n[imagem anexada antes, omitida]`.trim() };
  }
  return out;
}

// Para modelos que não aceitam imagem: tira todas e avisa no texto.
export function stripImages(messages) {
  return messages.map((m) =>
    !imagesOf(m).length
      ? m
      : m.role === "tool"
        ? { ...m, image: undefined, content: `${m.content}\n[o print não foi enviado: este modelo não aceita imagens]` }
        : { ...m, images: undefined, content: `${m.content}\n[imagem não enviada: este modelo não aceita imagens]`.trim() },
  );
}

const userParts = (text, images) => [...(text ? [{ type: "text", text }] : []), ...images.map((url) => ({ type: "image_url", image_url: { url } }))];

// ---------------- Histórico em pares sequenciais ----------------

/**
 * Converte o histórico neutro do KIRA para mensagens da OpenAI. Um turno com várias chamadas vira
 * pares sequenciais (assistente → resultado, assistente → resultado): é válido para qualquer
 * fornecedor e evita mensagens `tool` seguidas, que alguns (ex.: Hub Império) descartam.
 */
export function toOpenAIMessages(messages) {
  const out = [];
  // Resultados por id, em ordem (há provedores que repetem ids como "call_0" a cada passo).
  const results = new Map();
  messages.forEach((m, i) => {
    if (m.role !== "tool") return;
    if (!results.has(m.tool_call_id)) results.set(m.tool_call_id, []);
    results.get(m.tool_call_id).push({ m, i });
  });
  const used = new Set(); // índices das mensagens `tool` já pareadas
  messages.forEach((m, idx) => {
    if (m.role === "user") out.push({ role: "user", content: m.images?.length ? userParts(m.content, m.images) : m.content });
    else if (m.role === "assistant") {
      const calls = m.tool_calls || [];
      if (!calls.length) {
        // Conteúdo vazio como "" faz alguns provedores (ex.: Hub Império) devolver HTTP 500.
        // Uma mensagem de assistente sem texto e sem ferramenta não carrega nada: é descartada.
        if (m.content && m.content.trim()) out.push({ role: "assistant", content: m.content });
        return;
      }
      calls.forEach((c, i) => {
        out.push({
          role: "assistant",
          content: i === 0 && m.content ? m.content : null,
          tool_calls: [{ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments || {}) } }],
        });
        const r = (results.get(c.id) || []).find((x) => x.i > idx && !used.has(x.i));
        if (r) used.add(r.i);
        // Sem resultado guardado (app fechado no meio): a API exige uma resposta para cada chamada.
        out.push({ role: "tool", tool_call_id: c.id, content: r ? r.m.content : "Sem resultado (interrompido)." });
        // Print devolvido pela ferramenta: a mensagem "tool" só aceita texto, então a imagem vai logo depois.
        if (r?.m.image) out.push({ role: "user", content: userParts("Print da tela devolvido pela ferramenta acima:", [r.m.image]) });
      });
    } else if (m.role === "tool" && !used.has(idx)) {
      // Resultado solto (sem a chamada correspondente): vai como contexto para não quebrar a sequência.
      out.push({ role: "user", content: `[Resultado da ferramenta ${m.name || ""}]\n${m.content}` });
    }
  });
  return out;
}

// ---------------- Filtro de streaming (chat comum) ----------------

/**
 * Filtra marcação de ferramenta de um texto que chega em pedaços: o que é texto normal sai na hora;
 * quando aparece o começo de um marcador, segura até saber se é marcação (e então descarta o bloco).
 * push(texto) → texto seguro para mostrar; end() → o que sobrou; found → se achou alguma chamada.
 */
export function createToolMarkupFilter() {
  let pending = "";
  let found = false;
  const OPENERS = [/<\s*\/?\s*[｜|]\s*DSML/i, new RegExp(`<${BAR}tool${SEP}call`, "i"), /<tool_call>/i];
  const CLOSERS = [null, null, /<\/tool_call>/i];
  let closer = null;
  // Começos possíveis de marcador (para segurar no fim de um pedaço até o próximo chegar).
  const STARTS = ["<tool_call>"];
  for (const bar of ["｜", "|"]) {
    STARTS.push(`<${bar}DSML`, `</${bar}DSML`, `< ${bar}DSML`, `</ ${bar}DSML`);
    for (const sep of ["▁", "_", " "]) STARTS.push(`<${bar}tool${sep}call`);
  }
  const mayStartMarker = (s) => s.length < 16 && STARTS.some((m) => m.toLowerCase().startsWith(s.toLowerCase()));
  const step = () => {
    let out = "";
    while (pending) {
      if (closer) {
        const m = closer.exec(pending);
        if (!m) {
          // Ainda dentro do bloco: guarda só o final (para achar o fechamento que vier depois).
          pending = pending.slice(-64);
          return out;
        }
        pending = pending.slice(m.index + m[0].length);
        closer = null;
        continue;
      }
      let best = null;
      OPENERS.forEach((re, i) => {
        const m = re.exec(pending);
        if (m && (!best || m.index < best.index)) best = { index: m.index, i };
      });
      if (best) {
        out += pending.slice(0, best.index);
        pending = pending.slice(best.index);
        found = true;
        if (best.i === 0) {
          // DSML: só dá para decidir até onde descartar depois de ver a tag inteira.
          const gt = pending.indexOf(">");
          if (gt < 0) return out;
          const tag = normalizeDsml(pending.slice(0, gt + 1));
          const kind = /^<dsml:(function_calls|invoke)\b/i.exec(tag)?.[1]?.toLowerCase();
          if (kind) closer = new RegExp(`<\\s*\\/\\s*${BAR}\\s*DSML\\s*${BAR}\\s*${kind}\\s*>`, "i");
          else pending = pending.slice(gt + 1); // tag solta (fechamento ou parâmetro perdido): só descarta a tag
          if (kind) pending = pending.slice(gt + 1);
          continue;
        }
        if (best.i === 1) {
          // Formato antigo: <｜tool▁calls▁begin｜> fecha em calls▁end; <｜tool▁call▁begin｜> em call▁end;
          // qualquer outra tag dele (fechamento, separador) é só descartada.
          const gt = pending.indexOf(">");
          if (gt < 0) return out;
          const tag = pending.slice(0, gt + 1);
          pending = pending.slice(gt + 1);
          const m = new RegExp(`^<${BAR}tool${SEP}(calls?)${SEP}begin${BAR}>$`, "i").exec(tag);
          if (m) closer = new RegExp(`<${BAR}tool${SEP}${m[1]}${SEP}end${BAR}>`, "i");
          continue;
        }
        closer = CLOSERS[best.i];
        continue;
      }
      // Sem marcador completo: libera tudo menos um possível começo de marcador no fim.
      const lt = pending.lastIndexOf("<");
      if (lt >= 0 && mayStartMarker(pending.slice(lt))) {
        out += pending.slice(0, lt);
        pending = pending.slice(lt);
      } else {
        out += pending;
        pending = "";
      }
      return out;
    }
    return out;
  };
  return {
    push(text) {
      pending += text;
      return step();
    },
    end() {
      // Bloco nunca fechado, tag cortada ou começo de marcador no fim: descarta.
      let rest = closer ? "" : pending;
      rest = rest.replace(new RegExp(`<\\s*\\/?\\s*${BAR}\\s*DSML[\\s\\S]*$|<${BAR}tool${SEP}[\\s\\S]*$|<tool_call>[\\s\\S]*$`, "i"), "");
      const lt = rest.lastIndexOf("<");
      if (lt >= 0 && lt > rest.length - 12 && /[｜|]/.test(rest.slice(lt)) && mayStartMarker(rest.slice(lt))) rest = rest.slice(0, lt);
      pending = "";
      closer = null;
      return rest.replace(RE_STRAY_TOKENS, "");
    },
    get found() {
      return found;
    },
  };
}

// ---------------- Diagnóstico ----------------

export function logToolDiagnostics(info) {
  try {
    console.log(JSON.stringify({ kira: "toolcalls", at: new Date().toISOString(), ...info }));
  } catch {
    // nunca derruba a requisição por causa de log
  }
}

// ---------------- Compactação do contexto ----------------

// Tamanho do texto de uma mensagem (as imagens são contadas à parte, em pruneImages).
const textLen = (m) => (m.content || "").length + (m.tool_calls?.length ? JSON.stringify(m.tool_calls).length : 0);
const cutText = (s, head, tail, note) => (s.length <= head + tail + 80 ? s : `${s.slice(0, head)}\n[… ${note} …]${tail ? `\n${s.slice(-tail)}` : ""}`);

/**
 * Conversas longas (ex.: muitas ações de tela) crescem a cada passo, porque o histórico inteiro vai ao
 * modelo de novo. Isto mantém o texto dentro de um orçamento, sem perder o fio da tarefa:
 *  1) encurta saídas antigas de ferramenta (as `keepRecent` mais recentes ficam intactas);
 *  2) encurta textos antigos muito longos;
 *  3) se ainda passar, encurta mais e corta o miolo das saídas recentes enormes;
 *  4) em último caso, remove as mensagens mais antigas (o primeiro pedido do usuário sempre fica).
 * Mantém o histórico válido: nunca sobra resultado de ferramenta sem a chamada correspondente.
 */
export function compactHistory(messages, { budget = 300_000, keepRecent = 16 } = {}) {
  let out = messages.map((m) => ({ ...m }));
  // Tamanho de cada mensagem calculado uma vez e mantido em dia (linear: conversas com milhares de
  // passos precisam caber no limite de CPU do servidor).
  const sizes = out.map(textLen);
  let total = sizes.reduce((a, b) => a + b, 0);
  if (total <= budget) return { messages: out, compacted: false };
  const setContent = (i, text) => {
    const m = out[i];
    total -= sizes[i];
    m.content = text;
    sizes[i] = textLen(m);
    total += sizes[i];
  };

  // Tudo a partir de `recent` fica intacto nas primeiras passadas.
  let recent = 0;
  for (let i = out.length - 1, seen = 0; i >= 0; i--) {
    if (out[i].role === "tool" && ++seen > keepRecent) {
      recent = i + 1;
      break;
    }
  }
  const NOTE = "saída antiga encurtada para caber no contexto";
  for (let i = 0; i < recent; i++) {
    if (out[i].role === "tool") setContent(i, cutText(out[i].content || "", 300, 0, NOTE));
    else if (out[i].role === "assistant" && i > 0) setContent(i, cutText(out[i].content || "", 1200, 300, "texto antigo encurtado"));
  }
  if (total > budget) {
    for (let i = 0; i < out.length; i++) {
      const m = out[i];
      if (m.role === "tool") setContent(i, i < recent ? cutText(m.content || "", 100, 0, NOTE) : cutText(m.content || "", 3000, 1000, "miolo da saída encurtado"));
      else if (m.role === "user" && i > 0) setContent(i, cutText(m.content || "", 4000, 1000, "mensagem longa encurtada"));
    }
  }
  if (total > budget) {
    // Remove as mais antigas (depois do primeiro pedido), até caber.
    const note = { role: "user", content: "[Parte antiga desta conversa foi removida para caber no contexto. Continue a partir do que está abaixo.]" };
    total += note.content.length;
    let from = 1;
    while (out.length - from > 4 && total > budget) total -= sizes[from++];
    out = [out[0], note, ...out.slice(from)];
  }
  // Nada de resultado órfão (a API exige a chamada antes do resultado).
  const callIds = new Set(out.flatMap((m) => (m.role === "assistant" ? (m.tool_calls || []).map((c) => c.id) : [])));
  out = out.filter((m) => m.role !== "tool" || callIds.has(m.tool_call_id));
  return { messages: out, compacted: true };
}

// ---------------- Compactação por resumo (como no Claude) ----------------
// Quando a conversa enche, o modelo escreve um resumo do que importa e a conversa segue a partir dele.
export const COMPACT_SYSTEM =
  "Você é o módulo de memória do KIRA, um agente que trabalha no computador do usuário. Sua única tarefa agora é resumir a conversa recebida para que o trabalho continue num contexto novo, sem perder nada importante. Não chame ferramentas e não continue a tarefa: escreva só o resumo.";
export const COMPACT_REQUEST = `Resuma a conversa acima para o trabalho continuar num contexto novo. Escreva em português, em tópicos curtos, com:
1. Objetivo do usuário e todos os pedidos feitos (inclusive mudanças de rumo).
2. O que já foi feito e descoberto: comandos, arquivos, caminhos, URLs, resultados e valores exatos que importam.
3. Estado atual: onde a tarefa parou, o que deu certo e o que deu errado.
4. O que ainda falta fazer.
5. Preferências e decisões do usuário.
Seja específico e objetivo (no máximo umas 1200 palavras). Não invente nada que não esteja na conversa.`;
export const COMPACT_PREFIX = "[Resumo da conversa até aqui. O histórico anterior foi compactado para caber no contexto.]";
