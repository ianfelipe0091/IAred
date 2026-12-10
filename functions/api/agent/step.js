import { authenticate } from "../../_lib/auth.js";
import { AGENT_INTRO, sanitizeAgentMessages, sanitizeTools } from "../../_lib/agent.js";
import { COMPACT_REQUEST, COMPACT_SYSTEM, compactHistory, pruneImages, stripImages } from "../../_lib/toolcalls.js";
import { loadLimits, loadPromptConfig } from "../../_lib/config.js";
import { checkLimits, dbFor, dbStatus, loadProfile, recordUsage, serverKey } from "../../_lib/db.js";
import { json } from "../../_lib/http.js";
import { buildSystemPrompt } from "../../_lib/prompt.js";
import { resolveEngine } from "../../_lib/providers.js";

const MAX_TOTAL_CHARS = 1_500_000;
const OS_NAMES = { win32: "Windows", darwin: "macOS", linux: "Linux" };
// Teto dos passos do agente entre um pedido e a resposta final (cada pedido pode ter até 40 passos).
const AGENT_STEP_LIMITS = { perHour: 3000, perDay: 15000 }; // tarefas de tela gastam muitos passos

// POST: um passo do agente. Recebe a conversa (com os resultados das ferramentas já executadas no
// computador do usuário) e devolve a resposta do modelo: texto e/ou novas chamadas de ferramenta.
export async function onRequestPost({ request, env }) {
  const auth = await authenticate(request, env);
  if (auth.response) return auth.response;
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "JSON inválido." }, 400);
  }

  const engine = await resolveEngine(env, body.model);
  if (!engine) return json({ error: "Nenhum modelo de IA disponível. Configure um modelo no painel." }, 503);
  if (!engine.complete) return json({ error: "Este modelo não funciona no modo agente. Escolha outro modelo." }, 400);

  // purpose "compact": o app pede um resumo da conversa para compactá-la (sem ferramentas, sem imagens).
  const summarizing = body.purpose === "compact";
  let messages = pruneImages(sanitizeAgentMessages(body.messages));
  const tools = summarizing ? [] : sanitizeTools(body.tools);
  if (!messages.length || messages[0].role !== "user") return json({ error: "Conversa inválida." }, 400);
  // Conversa longa: encurta o histórico antigo em vez de recusar (as partes recentes ficam intactas).
  const compact = compactHistory(summarizing ? stripImages(messages) : messages);
  messages = compact.messages;
  if (summarizing) messages.push({ role: "user", content: COMPACT_REQUEST });
  if (JSON.stringify(messages).length > MAX_TOTAL_CHARS) {
    return json({ error: "Conversa grande demais para o agente. Comece uma nova." }, 413);
  }

  // Com o banco ativo, os limites valem e a personalização entra no prompt.
  // Cada pedido do usuário conta como uma mensagem, como no chat. Os passos seguintes do agente
  // (depois de cada ferramenta) têm um teto próprio e bem maior, só contra abuso.
  let profile = null;
  if (auth.user && (await dbStatus(env)).state === "ready") {
    const db = dbFor(auth, auth.token, await serverKey(env));
    // O resumo da compactação conta como passo do agente, não como mensagem do usuário.
    const newTurn = !summarizing && messages[messages.length - 1].role === "user";
    const kind = newTurn ? "message" : "agent_step";
    const [limit, p] = await Promise.all([
      newTurn ? loadLimits(env).then((l) => checkLimits(db, l)) : checkLimits(db, AGENT_STEP_LIMITS, "agent_step"),
      loadProfile(db).catch(() => null),
    ]);
    if (!limit.ok) {
      const unit = limit.scope === "hour" ? "por hora" : "por dia";
      const what = newTurn ? (limit.limit === 1 ? "mensagem" : "mensagens") : "ações do agente";
      return json({ error: `Você atingiu o limite de ${limit.limit} ${what} ${unit}.`, limit: true, retryAt: limit.retryAt }, 429);
    }
    profile = p;
    await recordUsage(db, kind).catch(() => {});
  }

  const instructions = await loadPromptConfig(env);
  const os = body.system && typeof body.system === "object" ? body.system : {};
  const machine = [
    `Sistema operacional: ${OS_NAMES[os.platform] || String(os.platform || "desconhecido").slice(0, 40)}`,
    os.release ? `versão ${String(os.release).slice(0, 60)}` : "",
    os.arch ? `arquitetura ${String(os.arch).slice(0, 20)}` : "",
    os.shell ? `shell padrão ${String(os.shell).slice(0, 60)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const system = summarizing ? COMPACT_SYSTEM : [
    buildSystemPrompt({
      general: instructions.all?.text,
      specific: instructions.models[engine.id]?.text,
      user: { name: profile?.display_name || auth.user?.name || "", about: profile?.about || "" },
      timezone: body.timezone,
    }),
    AGENT_INTRO,
    `Computador do usuário: ${machine}.`,
    body.scheduled ? "Esta é uma tarefa agendada rodando sem o usuário olhando: use só as ferramentas já liberadas, não peça confirmações e termine com um relatório objetivo." : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    // Se o app desistir (botão de parar), cancela também a chamada ao modelo: não gasta tokens à toa.
    const controller = new AbortController();
    request.signal?.addEventListener?.("abort", () => controller.abort());
    const timer = setTimeout(() => controller.abort(), 170_000);
    const result = await engine.complete({ system, messages, tools, signal: controller.signal }).finally(() => clearTimeout(timer));
    return json({ ...result, label: engine.label, model: engine.id, compacted: compact.compacted });
  } catch (err) {
    // Repetível só quando faz sentido tentar de novo: falha do servidor do provedor (5xx), tempo
    // esgotado (408) ou conexão perdida (0). Limite de uso (429) e erros do pedido (4xx) não.
    const status = Number(err?.status) || 0;
    const retryable = status === 0 || status === 408 || status >= 500;
    return json({ error: engine.describeError(err), providerStatus: status || undefined, retryable }, 502);
  }
}
