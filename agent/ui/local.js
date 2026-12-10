// Modelo local (Ollama e afins): o app fala direto com o servidor local, sem passar pela nuvem.
// Faz o mesmo que o /api/agent/step do servidor, mas aqui no computador do usuário.
import { toOpenAIMessages, extractTextToolCalls, normalizeToolCalls, pruneImages, stripImages, hasImages } from "./toolcalls.js";

// Detecta os modelos que o servidor local tem (endpoint estilo OpenAI: GET /models).
export async function detectLocalModels(url, request) {
  const base = String(url || "").replace(/\/+$/, "");
  const res = await request({ url: `${base}/models`, method: "GET", headers: {} });
  if (res.status < 200 || res.status >= 300) throw new Error(`O servidor local respondeu ${res.status}. Confira se o Ollama está aberto e o endereço certo.`);
  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    throw new Error("O endereço respondeu, mas não parece um servidor de modelos (Ollama).");
  }
  const ids = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
  if (!ids.length) throw new Error("Nenhum modelo encontrado. Baixe um com: ollama pull <modelo>");
  return ids;
}

// Um passo do agente usando o modelo local. Devolve o mesmo formato do servidor:
// { content, thinking, tool_calls, diagnostics }.
export async function completeLocal(engine, { system, messages, tools }, request) {
  const base = String(engine.url || "").replace(/\/+$/, "");
  messages = pruneImages(messages);
  const bodyFor = (msgs) => ({
    model: engine.model,
    stream: false,
    messages: [{ role: "system", content: system }, ...toOpenAIMessages(msgs)],
    ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
  });
  const send = (msgs) => request({ url: `${base}/chat/completions`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bodyFor(msgs)) });
  let res;
  try {
    res = await send(messages);
    // Modelo local sem visão: refaz uma vez sem as imagens.
    if (res.status === 400 && hasImages(messages)) res = await send(stripImages(messages));
  } catch {
    const err = new Error("Não consegui falar com o modelo local. O Ollama está aberto? (ícone na barra do topo)");
    err.data = { retryable: true };
    throw err;
  }
  if (res.status < 200 || res.status >= 300) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = JSON.parse(res.text).error?.message || msg;
    } catch {
      // corpo não é JSON
    }
    const err = new Error(`O modelo local respondeu com erro: ${msg}`);
    err.status = res.status;
    err.data = { retryable: res.status >= 500 };
    throw err;
  }
  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    throw new Error("A resposta do modelo local veio ilegível.");
  }
  const msg = data?.choices?.[0]?.message || {};
  const content = typeof msg.content === "string" ? msg.content : "";
  const reasoning = msg.reasoning_content ?? msg.reasoning ?? "";
  const native = (msg.tool_calls || []).map((c) => ({ id: c.id, name: c.function?.name || "", arguments: c.function?.arguments ?? "{}", format: "native" }));
  // Mesmo local, alguns modelos escrevem a chamada no texto: converte e valida igual ao servidor.
  const fromText = extractTextToolCalls(content);
  const { calls } = normalizeToolCalls([...native, ...fromText.calls], tools, { dedup: false });
  return {
    content: fromText.content,
    thinking: extractTextToolCalls(reasoning).content,
    tool_calls: calls,
    diagnostics: { local: true, native: native.length, recovered: fromText.calls.length, finish: data?.choices?.[0]?.finish_reason || null },
  };
}
