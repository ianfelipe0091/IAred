// Testes da camada de compatibilidade de tool calling (node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createToolMarkupFilter,
  extractTextToolCalls,
  hasToolMarkup,
  normalizeToolCalls,
  readChatCompletion,
  toOpenAIMessages,
  validateArguments,
} from "../functions/_lib/toolcalls.js";
import { completeChatCompletions, interpretCompletion } from "../functions/_lib/agent.js";

const B = "｜"; // U+FF5C, a barra que o DeepSeek usa
const dsml = (calls, before = "", after = "") =>
  `${before}<${B}DSML${B}function_calls>\n${calls
    .map(
      ([name, params]) =>
        `<${B}DSML${B}invoke name="${name}">\n${Object.entries(params)
          .map(([k, [v, str]]) => `<${B}DSML${B}parameter name="${k}" string="${str}">${v}</${B}DSML${B}parameter>\n`)
          .join("")}</${B}DSML${B}invoke>\n`,
    )
    .join("")}</${B}DSML${B}function_calls>${after}`;

const TOOLS = [
  {
    name: "read_file",
    description: "Lê um arquivo",
    parameters: { type: "object", properties: { path: { type: "string" }, max_bytes: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false },
  },
  {
    name: "list_directory",
    description: "Lista uma pasta",
    parameters: { type: "object", properties: { path: { type: "string" }, recursive: { type: "boolean" } }, required: ["path"] },
  },
  {
    name: "run_command",
    description: "Roda um comando",
    parameters: { type: "object", properties: { command: { type: "string" }, timeout_seconds: { type: "integer", maximum: 600 } }, required: ["command"] },
  },
];

// ---------- DSML ----------

test("DSML: várias chamadas, parâmetros texto e JSON", () => {
  const text = dsml(
    [
      ["read_file", { path: ["/tmp/a b/nota.txt", "true"], max_bytes: ["2048", "false"] }],
      ["list_directory", { path: ["/var/log", "true"], recursive: ["false", "false"] }],
    ],
    "Vou olhar os arquivos.\n\n",
  );
  assert.ok(hasToolMarkup(text));
  const r = extractTextToolCalls(text);
  assert.equal(r.content, "Vou olhar os arquivos.");
  assert.deepEqual(r.calls, [
    { name: "read_file", arguments: { path: "/tmp/a b/nota.txt", max_bytes: 2048 }, format: "dsml" },
    { name: "list_directory", arguments: { path: "/var/log", recursive: false }, format: "dsml" },
  ]);
  assert.deepEqual(r.incomplete, []);
});

test("DSML: caracteres especiais, '<', aspas, acentos, quebras de linha e objeto JSON", () => {
  const cmd = `grep -E "erro|falha" /var/log/syslog | awk '{print $1}' && echo "<ok> & ção 🚀"\nsegunda linha`;
  const text = dsml([
    ["run_command", { command: [cmd, "true"], timeout_seconds: ["30", "false"] }],
    ["list_directory", { path: ['{"nested": [1, 2, {"a": "b"}]}', "false"] }],
  ]);
  const r = extractTextToolCalls(text);
  assert.equal(r.calls[0].arguments.command, cmd);
  assert.equal(r.calls[0].arguments.timeout_seconds, 30);
  assert.deepEqual(r.calls[1].arguments.path, { nested: [1, 2, { a: "b" }] });
  assert.equal(r.content, "");
});

test("DSML: barra ASCII e espaços variados também são reconhecidos", () => {
  const text = `<|DSML|function_calls><|DSML|invoke name="read_file"><|DSML|parameter name="path" string="true">C:\\Users\\kira\\nota.txt</|DSML|parameter></|DSML|invoke></|DSML|function_calls>`;
  const r = extractTextToolCalls(text);
  assert.deepEqual(r.calls[0].arguments, { path: "C:\\Users\\kira\\nota.txt" });
});

test("DSML: invoke solto (sem function_calls) e texto depois", () => {
  const text = `Antes <${B}DSML${B}invoke name="read_file"><${B}DSML${B}parameter name="path" string="true">/etc/hosts</${B}DSML${B}parameter></${B}DSML${B}invoke> depois`;
  const r = extractTextToolCalls(text);
  assert.equal(r.calls.length, 1);
  assert.equal(r.content, "Antes  depois");
});

test("DSML: resposta cortada no meio vira 'incompleta' e não vaza texto", () => {
  const text = `Ok.<${B}DSML${B}function_calls><${B}DSML${B}invoke name="read_file"><${B}DSML${B}parameter name="path" string="true">/etc/pas`;
  const r = extractTextToolCalls(text);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.incomplete, ["read_file"]);
  assert.equal(r.content, "Ok.");
  assert.ok(!/DSML|parameter/.test(r.content));
});

test("DSML: parâmetro sem atributo string tenta JSON e cai para texto", () => {
  const text = `<${B}DSML${B}invoke name="list_directory"><${B}DSML${B}parameter name="path">/home</${B}DSML${B}parameter><${B}DSML${B}parameter name="recursive">true</${B}DSML${B}parameter></${B}DSML${B}invoke>`;
  const r = extractTextToolCalls(text);
  assert.deepEqual(r.calls[0].arguments, { path: "/home", recursive: true });
});

// ---------- Outros formatos ----------

test("Formato antigo do DeepSeek (V3/R1) com bloco json", () => {
  const text = `Vou ler.<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file\n\`\`\`json\n{"path": "/tmp/x.txt"}\n\`\`\`<｜tool▁call▁end｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>list_directory\n\`\`\`json\n{"path": "/tmp"}\n\`\`\`<｜tool▁call▁end｜><｜tool▁calls▁end｜><｜end▁of▁sentence｜>`;
  const r = extractTextToolCalls(text);
  assert.equal(r.content, "Vou ler.");
  assert.deepEqual(r.calls.map((c) => [c.name, c.arguments]), [
    ["read_file", { path: "/tmp/x.txt" }],
    ["list_directory", { path: "/tmp" }],
  ]);
});

test("Formato do DeepSeek V3.1 (nome<sep>json)", () => {
  const text = `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{"path":"/a"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>`;
  assert.deepEqual(extractTextToolCalls(text).calls[0], { name: "read_file", arguments: { path: "/a" }, format: "deepseek-legacy" });
});

test("Formato Hermes <tool_call>", () => {
  const text = `Certo.\n<tool_call>\n{"name": "run_command", "arguments": {"command": "uptime"}}\n</tool_call>`;
  const r = extractTextToolCalls(text);
  assert.equal(r.content, "Certo.");
  assert.deepEqual(r.calls[0], { name: "run_command", arguments: { command: "uptime" }, format: "hermes" });
});

test("Texto comum (inclusive com '<' e código) não é alterado", () => {
  const text = "Use `a < b` e <div>html</div>.\n\n```js\nif (x<y) {}\n```";
  assert.equal(hasToolMarkup(text), false);
  assert.equal(extractTextToolCalls(text).content, text);
});

// ---------- Validação ----------

test("Validação: converte tipos, exige obrigatórios, respeita limites e ignora extras", () => {
  const schema = TOOLS[0].parameters;
  assert.deepEqual(validateArguments({ path: "/x", max_bytes: "10", inventado: 1 }, schema), { args: { path: "/x", max_bytes: 10 }, error: null });
  assert.match(validateArguments({}, schema).error, /obrigatório "path"/);
  assert.match(validateArguments({ path: "/x", max_bytes: 0 }, schema).error, /mínimo 1/);
  assert.match(validateArguments({ path: ["/x"] }, schema).error, /deveria ser string/);
  assert.match(validateArguments("texto", schema).error, /objeto JSON/);
  assert.match(validateArguments({ command: "x", timeout_seconds: 9999 }, TOOLS[2].parameters).error, /máximo 600/);
});

test("normalizeToolCalls: nome desconhecido, JSON ruim, duplicadas e ids", () => {
  const { calls, dropped } = normalizeToolCalls(
    [
      { id: "call_1", name: "read_file", arguments: '{"path":"/a"}', format: "native" },
      { id: "call_1", name: "read_file", arguments: { path: "/b" }, format: "native" }, // id repetido
      { name: "read_file", arguments: { path: "/a" }, format: "dsml" }, // duplicada
      { name: "rm_everything", arguments: {}, format: "dsml" },
      { name: "run_command", arguments: "{quebrado", format: "native" },
      { name: "x y <script>", arguments: {}, format: "dsml" },
    ],
    TOOLS,
  );
  assert.deepEqual(dropped, ["read_file"]);
  assert.equal(calls.length, 5);
  assert.equal(calls[0].id, "call_1");
  assert.notEqual(calls[1].id, "call_1");
  assert.equal(calls[0].invalid, undefined);
  assert.match(calls[2].invalid, /não existe.*read_file, list_directory, run_command/);
  assert.match(calls[3].invalid, /JSON válido/);
  assert.equal(calls[4].name, "ferramenta_invalida");
  assert.ok(calls[4].invalid);
});

// ---------- Leitura da resposta ----------

const sse = (chunks) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });

test("readChatCompletion: SSE com argumentos picados e várias chamadas", async () => {
  const res = sse([
    { choices: [{ delta: { role: "assistant", content: "" } }] },
    { choices: [{ delta: { reasoning_content: "Preciso ver " } }] },
    { choices: [{ delta: { reasoning_content: "os arquivos." } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/tmp/ç \\"x\\".txt"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, id: "call_b", function: { name: "list_directory", arguments: '{"path":"/tmp"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]);
  const r = await readChatCompletion(res);
  assert.equal(r.streamed, true);
  assert.equal(r.reasoning, "Preciso ver os arquivos.");
  assert.equal(r.finish, "tool_calls");
  assert.deepEqual(r.toolCalls, [
    { id: "call_a", name: "read_file", arguments: '{"path":"/tmp/ç \\"x\\".txt"}' },
    { id: "call_b", name: "list_directory", arguments: '{"path":"/tmp"}' },
  ]);
  const i = interpretCompletion(r, TOOLS);
  assert.equal(i.tool_calls[0].arguments.path, '/tmp/ç "x".txt');
});

test("readChatCompletion: SSE com DSML picado no content", async () => {
  const full = dsml([["read_file", { path: ["/tmp/nota.txt", "true"] }]], "Lendo. ");
  const pieces = full.match(/[\s\S]{1,7}/g).map((p) => ({ choices: [{ delta: { content: p } }] }));
  const r = await readChatCompletion(sse(pieces));
  const i = interpretCompletion(r, TOOLS);
  assert.equal(i.content, "Lendo.");
  assert.equal(i.tool_calls.length, 1);
  assert.deepEqual(i.tool_calls[0].arguments, { path: "/tmp/nota.txt" });
  assert.match(i.tool_calls[0].id, /^kira[a-z0-9]+$/i);
  assert.equal(i.diagnostics.recovered, 1);
  assert.deepEqual(i.diagnostics.formats, ["dsml"]);
});

test("interpretCompletion: chamadas só no raciocínio valem quando não há outras", () => {
  const i = interpretCompletion({ content: "", reasoning: dsml([["list_directory", { path: ["/", "true"] }]], "Pensando. "), toolCalls: [], streamed: false }, TOOLS);
  assert.equal(i.tool_calls.length, 1);
  assert.equal(i.thinking, "Pensando.");
  assert.equal(i.diagnostics.fromReasoning, true);
});

test("interpretCompletion: chamada nativa + DSML duplicado no texto executa uma vez só", () => {
  const i = interpretCompletion(
    { content: dsml([["read_file", { path: ["/a", "true"] }]]), reasoning: "", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"/a"}' }], streamed: false },
    TOOLS,
  );
  assert.equal(i.tool_calls.length, 1);
  assert.equal(i.tool_calls[0].id, "c1");
  assert.deepEqual(i.diagnostics.dropped, ["read_file"]);
  assert.equal(i.content, "");
});

test("interpretCompletion: chamada cortada volta como inválida para o modelo repetir", () => {
  const i = interpretCompletion({ content: `<${B}DSML${B}invoke name="read_file"><${B}DSML${B}parameter name="path" string="true">/et`, reasoning: "", toolCalls: [], finish: "length", streamed: true }, TOOLS);
  assert.equal(i.tool_calls.length, 1);
  assert.match(i.tool_calls[0].invalid, /cortada/);
});

// ---------- Histórico ----------

test("toOpenAIMessages: várias chamadas viram pares sequenciais, sem 'tool' seguidas", () => {
  const out = toOpenAIMessages([
    { role: "user", content: "oi" },
    { role: "assistant", content: "Vou ver.", tool_calls: [{ id: "a", name: "read_file", arguments: { path: "/1" } }, { id: "b", name: "read_file", arguments: { path: "/2" } }] },
    { role: "tool", tool_call_id: "a", name: "read_file", content: "um" },
    { role: "tool", tool_call_id: "b", name: "read_file", content: "dois" },
    { role: "assistant", content: "", tool_calls: [{ id: "c", name: "run_command", arguments: { command: "x" } }] },
    { role: "assistant", content: "Pronto." },
  ]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "tool", "assistant", "tool", "assistant", "tool", "assistant"]);
  assert.equal(out[1].content, "Vou ver.");
  assert.equal(out[1].tool_calls.length, 1);
  assert.equal(out[2].content, "um");
  assert.equal(out[3].content, null);
  assert.equal(out[4].content, "dois");
  assert.equal(out[6].content, "Sem resultado (interrompido).");
  for (let k = 1; k < out.length; k++) assert.ok(!(out[k].role === "tool" && out[k - 1].role === "tool"));
});

test("toOpenAIMessages: ids repetidos entre passos pareiam com o resultado certo", () => {
  const out = toOpenAIMessages([
    { role: "user", content: "oi" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_0", name: "read_file", arguments: { path: "/1" } }] },
    { role: "tool", tool_call_id: "call_0", content: "primeiro" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_0", name: "read_file", arguments: { path: "/2" } }] },
    { role: "tool", tool_call_id: "call_0", content: "segundo" },
  ]);
  assert.deepEqual(out.filter((m) => m.role === "tool").map((m) => m.content), ["primeiro", "segundo"]);
});

// ---------- Filtro de streaming ----------

for (const size of [1, 2, 3, 5, 13, 1000]) {
  test(`createToolMarkupFilter: remove DSML em pedaços de ${size} caractere(s)`, () => {
    const text = dsml([["read_file", { path: ["/tmp/<x>.txt", "true"] }]], "Olá, vou ler <b>isso</b> agora.\n", "\nFim: a < b.");
    const f = createToolMarkupFilter();
    let out = "";
    for (let i = 0; i < text.length; i += size) out += f.push(text.slice(i, i + size));
    out += f.end();
    assert.equal(out, "Olá, vou ler <b>isso</b> agora.\n\nFim: a < b.");
    assert.equal(f.found, true);
  });
}

test("createToolMarkupFilter: texto sem marcação passa intacto e bloco nunca fechado é descartado", () => {
  const f = createToolMarkupFilter();
  assert.equal(f.push("a <") + f.push("b> c <to") + f.push("do>") + f.end(), "a <b> c <todo>");
  const g = createToolMarkupFilter();
  assert.equal(g.push(`texto <${B}DSML${B}function_calls><${B}DSML${B}invoke name="x">`) + g.end(), "texto ");
});

// ---------- Ciclo com provedor simulado ----------

test("completeChatCompletions: provedor que responde DSML em SSE vira chamada estruturada, e o histórico sai em pares", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return sse([{ choices: [{ delta: { content: dsml([["read_file", { path: ["/tmp/nota.txt", "true"] }], ["list_directory", { path: ["/tmp", "true"] }]], "Vou checar.") } }] }]);
  };
  const realLog = console.log;
  const logs = [];
  console.log = (l) => logs.push(l);
  try {
    const r = await completeChatCompletions(
      { baseURL: "https://exemplo.invalid/v1", apiKey: "x", model: "deepseek-v4-1-flash-uncensored" },
      {
        system: "sys",
        messages: [
          { role: "user", content: "oi" },
          { role: "assistant", content: "", tool_calls: [{ id: "a", name: "read_file", arguments: { path: "/1" } }, { id: "b", name: "read_file", arguments: { path: "/2" } }] },
          { role: "tool", tool_call_id: "a", content: "um" },
          { role: "tool", tool_call_id: "b", content: "dois" },
        ],
        tools: TOOLS,
      },
    );
    assert.equal(r.content, "Vou checar.");
    assert.deepEqual(r.tool_calls.map((c) => [c.name, c.arguments]), [
      ["read_file", { path: "/tmp/nota.txt" }],
      ["list_directory", { path: "/tmp" }],
    ]);
    assert.equal(sent[0].stream, false);
    assert.deepEqual(sent[0].messages.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "tool"]);
    const diag = JSON.parse(logs.find((l) => l.includes('"kira":"toolcalls"')));
    assert.equal(diag.recovered, 2);
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
});

test("createToolMarkupFilter: formato antigo do DeepSeek picado, tags soltas e corte no fim", () => {
  const legacy = `Vou ler.<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file\n\`\`\`json\n{"path":"/a"}\n\`\`\`<｜tool▁call▁end｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file\n\`\`\`json\n{"path":"/b"}\n\`\`\`<｜tool▁call▁end｜><｜tool▁calls▁end｜> Depois.`;
  for (const size of [1, 4, 9]) {
    const f = createToolMarkupFilter();
    let out = "";
    for (let i = 0; i < legacy.length; i += size) out += f.push(legacy.slice(i, i + size));
    assert.equal(out + f.end(), "Vou ler. Depois.");
  }
  const g = createToolMarkupFilter();
  assert.equal(g.push(`a</${B}DSML${B}function_calls>b <${B}DSML${B}invo`) + g.end(), "ab ");
  const h = createToolMarkupFilter();
  assert.equal(h.push("fim <｜DS") + h.end(), "fim ");
});

test("toOpenAIMessages: nunca manda conteúdo de assistente vazio (causa 500 em alguns provedores)", () => {
  const out = toOpenAIMessages([
    { role: "user", content: "oi" },
    { role: "assistant", content: "", tool_calls: [{ id: "x1", name: "run_command", arguments: { command: "echo oi" } }] },
    { role: "tool", tool_call_id: "x1", content: "oi" },
    { role: "assistant", content: "" }, // interrompido / vazio: deve sumir
    { role: "assistant", content: "   " }, // só espaços: deve sumir
    { role: "user", content: "e agora?" },
  ]);
  for (const m of out) {
    if (m.role === "assistant" && !m.tool_calls) assert.ok(m.content && m.content.trim(), `assistente sem texto escapou: ${JSON.stringify(m)}`);
    assert.notEqual(m.content, "", "nenhuma mensagem deve ter content vazio");
  }
  // O turno com ferramenta continua (content null é aceito), e o texto real do usuário fica.
  assert.ok(out.some((m) => m.role === "assistant" && m.tool_calls));
  assert.equal(out[out.length - 1].content, "e agora?");
});

test("Venice: liga a leitura de links e tira o prompt do Venice; outros provedores não mudam", async () => {
  const { providerExtras } = await import("../functions/_lib/providers.js");
  assert.deepEqual(providerExtras({ baseURL: "https://api.venice.ai/api/v1" }), { venice_parameters: { enable_web_scraping: true, include_venice_system_prompt: false } });
  assert.deepEqual(providerExtras({ baseURL: "https://api.hubimperioai.com/v1" }), {});
  assert.deepEqual(providerExtras({ baseURL: "https://evil.com/api.venice.ai" }), {});
});

// ---------- Imagens (fotos e prints) ----------
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("imagens: usuário vira multipart; print de ferramenta vai numa mensagem logo depois", async () => {
  const { toOpenAIMessages: to } = await import("../functions/_lib/toolcalls.js");
  const out = to([
    { role: "user", content: "o que tem nesta foto?", images: [PNG] },
    { role: "assistant", content: "", tool_calls: [{ id: "s1", name: "computer", arguments: { action: "screenshot" } }] },
    { role: "tool", tool_call_id: "s1", name: "computer", content: "Print 1280x800", image: PNG },
    { role: "assistant", content: "Vejo a tela." },
  ]);
  assert.deepEqual(out[0].content.map((p) => p.type), ["text", "image_url"]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "tool", "user", "assistant"]);
  assert.equal(out[3].content[1].image_url.url, PNG);
});

test("imagens: só as 2 mais recentes vão; o resto vira nota; stripImages tira todas", async () => {
  const { pruneImages, stripImages, hasImages } = await import("../functions/_lib/toolcalls.js");
  const msgs = [1, 2, 3].map((i) => ({ role: "tool", tool_call_id: `t${i}`, content: `print ${i}`, image: PNG }));
  const p = pruneImages(msgs);
  assert.equal(p[0].image, undefined);
  assert.match(p[0].content, /omitido/);
  assert.ok(p[1].image && p[2].image);
  assert.equal(hasImages(stripImages(msgs)), false);
});

test("imagens: sanitizeAgentMessages mantém imagem válida e descarta lixo", async () => {
  const { sanitizeAgentMessages } = await import("../functions/_lib/agent.js");
  const out = sanitizeAgentMessages([
    { role: "user", content: "", images: [PNG, "data:text/html;base64,PGI+", "javascript:alert(1)"] },
    { role: "tool", tool_call_id: "x", content: "ok", image: "http://evil/x.png" },
  ]);
  assert.deepEqual(out[0].images, [PNG]);
  assert.equal(out[1].image, undefined);
});

test("imagens: modelo que não aceita imagem → refaz uma vez sem imagem", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  console.log = () => {};
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(JSON.stringify(body));
    if (sent.length === 1) return new Response(JSON.stringify({ error: { message: "Esta API ainda só aceita texto em messages" } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok sem imagem" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const r = await completeChatCompletions({ baseURL: "https://x.invalid/v1", apiKey: "k", model: "m" }, { system: "s", messages: [{ role: "user", content: "veja", images: [PNG] }], tools: [] });
    assert.equal(r.content, "ok sem imagem");
    assert.equal(r.diagnostics.imagesDropped, true);
    assert.ok(sent[0].includes("image_url") && !sent[1].includes("image_url"));
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
});

// Conversa longa de agente: pedido, depois 200 passos de ferramenta com saídas grandes.
function longConversation(steps = 200, outSize = 8000) {
  const msgs = [{ role: "user", content: "Tarefa inicial: organize os arquivos." }];
  for (let i = 0; i < steps; i++) {
    const id = `kiracall${String(i).padStart(4, "0")}`;
    msgs.push({ role: "assistant", content: `passo ${i}`, tool_calls: [{ id, name: "run_command", arguments: { command: `ls ${i}` } }] });
    msgs.push({ role: "tool", tool_call_id: id, name: "run_command", content: `saida-${i} ` + "x".repeat(outSize) });
  }
  msgs.push({ role: "user", content: "continue" });
  return msgs;
}
const size = (ms) => ms.reduce((n, m) => n + (m.content || "").length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);

test("contexto: conversa pequena passa intacta", async () => {
  const { compactHistory } = await import("../functions/_lib/toolcalls.js");
  const msgs = longConversation(5, 100);
  const r = compactHistory(msgs);
  assert.equal(r.compacted, false);
  assert.deepEqual(r.messages, msgs);
});

test("contexto: conversa enorme cabe no orçamento sem perder o pedido nem o fim", async () => {
  const { compactHistory } = await import("../functions/_lib/toolcalls.js");
  const msgs = longConversation(200, 8000); // ~1,6 milhão de caracteres
  assert.ok(size(msgs) > 1_500_000);
  const r = compactHistory(msgs);
  assert.equal(r.compacted, true);
  assert.ok(size(r.messages) <= 300_000, `ficou ${size(r.messages)}`);
  assert.equal(r.messages[0].content, msgs[0].content); // pedido original preservado
  assert.equal(r.messages.at(-1).content, "continue"); // mensagem mais nova preservada
  // As saídas recentes continuam legíveis (início preservado).
  assert.match(r.messages.at(-2).content, /^saida-199 /);
  // Nenhum resultado de ferramenta sem a chamada correspondente.
  const ids = new Set(r.messages.flatMap((m) => (m.tool_calls || []).map((c) => c.id)));
  for (const m of r.messages) if (m.role === "tool") assert.ok(ids.has(m.tool_call_id), m.tool_call_id);
  // Não altera o array original.
  assert.equal(msgs[2].content.length, "saida-1 ".length + 8000);
  // O histórico resultante segue válido para a API.
  const api = toOpenAIMessages(r.messages, "sys");
  for (let i = 0; i < api.length; i++) {
    if (api[i].role === "tool") assert.ok(api[i - 1].role === "tool" || api[i - 1].tool_calls?.length, `tool solto em ${i}`);
  }
});

test("contexto: extremo (saídas gigantes) remove as mais antigas e avisa", async () => {
  const { compactHistory } = await import("../functions/_lib/toolcalls.js");
  const msgs = longConversation(60, 400_000);
  assert.ok(size(compactHistory(msgs).messages) <= 300_000); // orçamento padrão: só encurtar já basta
  const r = compactHistory(msgs, { budget: 20_000 });
  assert.ok(size(r.messages) <= 20_000, `ficou ${size(r.messages)}`);
  assert.equal(r.messages[0].content, msgs[0].content);
  assert.match(r.messages[1].content, /removida para caber/);
  assert.equal(r.messages.at(-1).content, "continue");
  const ids = new Set(r.messages.flatMap((m) => (m.tool_calls || []).map((c) => c.id)));
  for (const m of r.messages) if (m.role === "tool") assert.ok(ids.has(m.tool_call_id));
});

test("contexto: conversa com milhares de passos compacta rápido (limite de CPU do servidor)", async () => {
  const { compactHistory } = await import("../functions/_lib/toolcalls.js");
  const msgs = longConversation(1500, 1000);
  const t = performance.now();
  const r = compactHistory(msgs);
  const ms = performance.now() - t;
  assert.ok(ms < 60, `levou ${ms.toFixed(1)} ms`);
  assert.ok(size(r.messages) <= 300_000);
});
