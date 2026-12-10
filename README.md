# KIRA — IA para Cibersegurança

Assistente de IA no estilo Claude, especialista em segurança da informação, rodando na Cloudflare (Pages + Pages Functions + Workers AI).

**Produção:** https://kira-cb0.pages.dev

## Como funciona

No **painel administrativo** (`/admin`) você conecta um ou mais **modelos de IA**. Cada modelo é uma conexão própria: URL da API + token + modelo, e o KIRA reconhece o provedor sozinho (Anthropic/Claude, OpenAI, OpenRouter, Google Gemini, DeepSeek, Mistral, Groq e qualquer API no formato da Anthropic ou da OpenAI). Você marca um como padrão; o usuário escolhe entre os modelos no app. Sem nenhum modelo configurado, o KIRA usa um modelo gratuito de reserva (Cloudflare Workers AI), sem mostrar esse nome.

Os usuários não colam chave nenhuma: os tokens ficam só no servidor (KV da Cloudflare) e nunca vão para o navegador.

**Instruções:** você escreve instruções que vão para o modelo em todas as conversas: um texto para todos os modelos e, se quiser, um texto próprio para cada modelo (um não altera o outro). A instrução do administrador tem prioridade sobre o estilo padrão da KIRA; as regras de uso responsável do prompt padrão continuam valendo e não podem ser desligadas por instrução. O painel mostra o texto exato enviado ao modelo.

## Painel administrativo

Configuração única (com o Wrangler logado na conta da Cloudflare):

```bash
# 1. Armazenamento da configuração (já grava o binding CONFIG no wrangler.toml)
npx wrangler kv namespace create kira-config --binding CONFIG --update-config

# 2. Usuário e senha do admin (senha com no mínimo 10 caracteres)
npx wrangler pages secret put ADMIN_USER --project-name kira
npx wrangler pages secret put ADMIN_PASSWORD --project-name kira

# 3. Publicar
npm run deploy
```

Depois, abra `https://kira-cb0.pages.dev/admin`, entre com o usuário e a senha e preencha:

1. **URL da API** (ex.: `https://api.openai.com/v1`). Em branco, o KIRA tenta reconhecer pelo token.
2. **Token da IA**.
3. **Reconhecer provedor** para listar os modelos, escolher o **modelo** e, se quiser, o nome que os usuários veem.
4. **Testar e salvar**: o painel faz uma pergunta curta à IA e só salva se ela responder.

A mudança chega a todos os usuários em cerca de 1 minuto (tempo de propagação do KV).

### Modelos e instruções

Na página **Modelos** do painel, adicione um ou mais modelos (URL + token + modelo; há atalhos para OpenRouter, Anthropic, OpenAI, Gemini e Groq). O painel reconhece o provedor, lista os modelos, testa o escolhido e só então salva. Marque o padrão com **Tornar padrão**, altere com o lápis e remova com a lixeira. Na edição, mudar só o nome salva direto; mudar URL, token ou modelo faz o painel testar de novo antes de salvar. Deixe o token em branco para manter o salvo (se trocar a URL, cole o token de novo). O modelo editado continua padrão e continua recebendo as instruções marcadas para ele.

Na página **Instruções**, escolha a aba **Todos os modelos** (vale para todos, inclusive os adicionados depois) ou a aba de um modelo (texto só dele, enviado junto com o de todos os modelos e com prioridade sobre ele em caso de conflito). Cada aba tem o seu texto; escreva (sem limite de caracteres; o painel mostra o tamanho estimado em tokens, porque instruções longas ocupam o contexto do modelo e encarecem cada mensagem) e use **Ver o que é enviado ao modelo** para conferir o prompt completo. A instrução tem prioridade sobre o estilo padrão; o uso responsável prevalece sempre.

### Login dos usuários

Na seção **Cadastro e login dos usuários** do painel, informe a URL do projeto (`https://<projeto>.supabase.co`) e a **chave pública** (publishable `sb_publishable_…` ou anon), que fica na Supabase em Project Settings → API Keys. O painel testa a chave na Supabase e recusa a chave secreta (`sb_secret_…`/`service_role`). **Desligar login** volta a deixar o app aberto.

A tela de login tem **Esqueci minha senha**: a Supabase manda um link que volta para o app em modo "Definir nova senha". Para os links de email (confirmar conta e recuperar senha) voltarem ao app, em Authentication → URL Configuration o **Site URL** precisa ser `https://kira-cb0.pages.dev`.

Na Supabase (Authentication → Sign In / Providers), a confirmação de email vem ligada. Sem um SMTP próprio, o email padrão da Supabase só chega a membros da equipe do projeto: para receber usuários de fora, configure um SMTP (Authentication → Emails → SMTP Settings) ou desligue "Confirm email". Para voltar ao modelo gratuito, use **Remover configuração**.

### Banco de dados (histórico na nuvem)

Com o login ativo, a página **Banco de dados** do painel mostra um SQL para rodar uma vez no SQL Editor da Supabase (há um botão que abre o editor do projeto e outro que copia o SQL). Depois clique em **Verificar**. Rodar o SQL de novo não apaga dados.

Com o banco ativo, funciona como nos assistentes grandes:

- **Conversas na conta:** cada usuário vê as próprias conversas em qualquer aparelho. As conversas que estavam só no navegador vão para a conta no primeiro acesso.
- **Contexto no servidor:** o navegador manda só a mensagem nova; o servidor remonta o histórico. Quando a conversa passa do que cabe no modelo, o começo vira um resumo (gerado pelo próprio modelo e guardado na conversa) e só as mensagens recentes vão inteiras.
- **Personalização:** em Configurações, cada usuário diz como quer ser chamado e o que a KIRA deve saber sobre ele. Isso vale para todas as conversas dele, com prioridade só sobre o estilo padrão (nunca sobre o uso responsável nem sobre as instruções do administrador).
- **Editar, gerar de novo e parar** ficam iguais no banco: parar guarda o que já veio, marcado como "Resposta interrompida".
- **Limites de uso:** na página **Limites de uso**, mensagens por usuário por hora e por dia (padrão 30/h e 150/dia; 0 = sem limite). Quem passa do limite vê a hora em que pode voltar.

Segurança: só o servidor do KIRA grava no banco. As políticas (Row Level Security) exigem o cabeçalho `x-kira-server` com a chave do servidor, e o banco guarda só o SHA-256 dela. O navegador consegue apenas ler os próprios dados, então ninguém forja respostas da IA no histórico (que voltam ao modelo como contexto) nem grava fora dos limites. Respostas importadas do navegador voltam ao modelo como texto citado do usuário, nunca como fala da IA. A chave fica no KV (`db-key`) ou no secret opcional `KIRA_DB_KEY`.

Sem login ou sem o banco, o histórico continua só no navegador, como antes.

Segurança do painel: sessão em cookie `HttpOnly`/`SameSite=Strict` assinado com HMAC (8 h), bloqueio por 15 min após 10 tentativas erradas, as rotas de escrita só aceitam requisições do próprio site e o token nunca é devolvido ao navegador (o painel mostra só os 4 últimos caracteres). Trocar o `ADMIN_USER` ou a `ADMIN_PASSWORD` encerra todas as sessões abertas. O usuário não diferencia maiúsculas de minúsculas; a senha, sim.

Enquanto o painel não tiver uma IA configurada, o secret opcional `ANTHROPIC_API_KEY` continua valendo como chave padrão do Claude.

## KIRA Agent (app de desktop)

A pasta `agent/` tem o **KIRA Agent**, um app (Electron) para Windows, macOS e Linux que transforma os modelos do painel em um agente no computador do usuário: ele investiga lentidão, segurança, rede e logs com ferramentas reais e roda verificações agendadas.

- **Modelos e tokens continuam no servidor:** o app chama `/api/agent/step`, que usa os modelos do painel (formato da OpenAI ou da Anthropic, com *tool calling*) e as mesmas instruções, personalização e limites de uso.
- **Ferramentas:** informações do sistema, processos, portas e conexões, logs do sistema, listar, ler e procurar arquivos, executar comandos e agendar tarefas.
- **Ver e controlar a tela (ferramenta `computer`, ligável em Configurações → Permissões):** o agente tira print (Electron), move e clica o mouse, digita, usa atalhos, rola e arrasta — como uma pessoa. Sem dependências nativas: macOS usa CoreGraphics/System Events (JXA), Windows usa user32/SendKeys (PowerShell), Linux usa `xdotool` (X11; Wayland não é suportado). Coordenadas em pixels do último print. `screenshot` é leitura; clique/digitação seguem o modo de permissão. No macOS, o KIRA precisa de **Gravação de Tela** e **Acessibilidade** liberados. Só funciona com um modelo que tenha visão.
- **Imagens (fotos e prints):** o usuário anexa imagens pelo botão **+** ou colando (Ctrl/Cmd+V); elas são reduzidas no app. Prints da ferramenta `computer` e fotos anexadas aparecem na conversa (miniatura, clicável para ampliar). Só as 2 imagens mais recentes vão ao modelo (o resto vira nota) e o histórico guarda só a miniatura, para não estourar o armazenamento. Provedor sem visão: a imagem é retirada e o modelo é avisado. Ids de chamada de ferramenta são alfanuméricos (≥ 9), exigência de alguns provedores (ex.: Venice).
- **Modelo local (Ollama), grátis e sem limite:** em Configurações → Permissões → *Modelo local*, o app detecta os modelos do Ollama (`http://localhost:11434/v1`) e adiciona ao seletor do campo de mensagem. Com um modelo local, o app fala **direto** com o Ollama, sem passar pela nuvem (o servidor do KIRA não enxerga o `localhost` do usuário). O prompt do sistema é montado no próprio app, com as mesmas regras de uso responsável. As ferramentas e a conversão de tool calling são as mesmas (`agent/ui/toolcalls.js` é cópia de `functions/_lib/toolcalls.js` e precisa ficar em sincronia). O modelo precisa suportar *tools* no Ollama (confira com `ollama show <modelo>`).
- **Acesso à web (ligável em Configurações → Permissões):** `fetch_url` abre uma URL e devolve o conteúdo (HTML, JS, JSON ou texto legível), seguindo redirecionamentos e com opção de salvar em arquivo; `http_request` faz requisições com método, cabeçalhos, cookies e corpo (texto ou JSON) à escolha, para reproduzir chamadas autenticadas de uma API e inspecionar o front-end. Rodam no processo principal (fora da CSP da interface). GET conta como leitura; requisições que enviam dados (POST/PUT/PATCH/DELETE) e salvar em arquivo seguem o modo de permissão. O conteúdo baixado é tratado como dado, nunca como instrução.
- **Permissões, como no ChatGPT:** três modos, escolhidos em Configurações ou no botão do topo. **Acesso completo** (padrão): o agente age sem perguntar. **Perguntar antes de alterar**: investiga sozinho e pede aprovação antes de mudar o computador. **Perguntar sempre**: aprovação em cada ação. Em qualquer modo, ações que podem destruir o sistema (formatar disco, apagar tudo) pedem confirmação.
- **Várias conversas ao mesmo tempo**, cada uma com o próprio andamento.
- **Interface:** tema escuro com a aurora da KIRA. O trabalho do agente aparece numa linha do tempo compacta (raciocínio, "Leu o arquivo…", "Executou `comando`") resumida numa linha ao terminar ("Leu 2 arquivos e executou um comando"), com o resultado de cada passo. As respostas têm copiar, gostei/não gostei e copiar a conversa em Markdown. No campo de mensagem ficam só o **+** (atalhos) e o modelo da conversa; o nível de acesso fica em Configurações.
- **Tarefas agendadas:** diária, semanal ou por intervalo. Rodam com o app na bandeja, só com ferramentas já liberadas e nunca com comandos que alteram o sistema; o relatório fica no histórico e aparece como notificação.
- **Segurança do app:** a interface não acessa o Node (contextIsolation e sandbox); as chamadas de rede saem pelo processo principal, só para HTTPS; a CSP bloqueia conexões diretas da página.

### Compatibilidade de *tool calling* (DeepSeek e outros)

Alguns fornecedores não devolvem as chamadas de ferramenta no campo `tool_calls` do padrão OpenAI. O DeepSeek V3.2/V4, por exemplo, às vezes escreve a chamada como texto no formato **DSML** (`<｜DSML｜function_calls><｜DSML｜invoke name="…">…`). A camada `functions/_lib/toolcalls.js` resolve isso no servidor, antes de qualquer coisa chegar ao app:

- **Lê a resposta em JSON ou em streaming (SSE)**, juntando pedaços de texto, de raciocínio e de argumentos picados.
- **Converte chamadas escritas no texto** para chamadas estruturadas: DSML (com várias chamadas, parâmetros texto ou JSON, caracteres especiais, barra larga `｜` ou `|`), o formato antigo do DeepSeek V3/R1/V3.1 (`<｜tool▁call▁begin｜>…`) e o formato Hermes (`<tool_call>{…}</tool_call>`). Chamadas no campo de raciocínio só valem quando a resposta não trouxe nenhuma.
- **Valida antes de executar:** a ferramenta precisa existir e os parâmetros precisam bater com o esquema (tipos, obrigatórios, enum, mínimo/máximo; `"25"` vira `25`, parâmetros inventados são ignorados). Chamada inválida ou cortada no meio **não é executada**: o erro volta ao modelo para ele corrigir. As permissões do app continuam valendo para as chamadas recuperadas.
- **Sem duplicadas e sem laço:** chamadas idênticas na mesma resposta rodam uma vez; no app, a mesma chamada roda no máximo 2 vezes por pedido, e 3 passos seguidos sem nenhuma ação nova encerram o pedido com um aviso (além do teto de 40 passos).
- **Histórico em pares sequenciais:** um turno com várias chamadas é enviado como assistente → resultado, assistente → resultado. Isso corrige um problema real do Hub Império, que só repassa ao modelo a **última** de várias mensagens `tool` seguidas (o modelo "esquecia" os outros resultados). Ids repetidos entre passos (`call_0`) também são tratados.
- **Nada cru na tela:** o texto mostrado sai sem marcação, inclusive no chat do site em streaming (filtro que funciona mesmo com a marcação dividida entre pedaços); se o modelo tentar usar ferramenta no chat comum, aparece um aviso. O app ainda faz uma limpeza extra ao renderizar.
- **Diagnóstico:** cada passo grava no log do Cloudflare uma linha `{"kira":"toolcalls", …}` (chamadas nativas, recuperadas, formatos, inválidas, cortadas, descartadas, se veio em streaming); o app mostra o mesmo resumo no console quando algo foi convertido.
- O tool calling nativo (OpenAI e Anthropic) continua igual; a validação também se aplica a ele.

Testes: `npm test` na raiz (DSML, formatos antigos, validação, SSE picado, histórico, filtro de streaming e um ciclo com provedor simulado).

**Limitações conhecidas:** o vazamento de DSML no Hub Império é intermitente: em 24 testes reais com o prompt e as ferramentas do KIRA, o provedor devolveu `tool_calls` nativo em todos, então a conversão foi validada com um provedor simulado que imita o formato (e ciclo real completo, com chamadas nativas, na API do Hub). Formatos de texto diferentes dos três acima não são reconhecidos (a marcação some se for parecida, mas a chamada não roda). Se o modelo for cortado no meio de uma chamada, ela não é executada: o modelo é avisado e precisa repeti-la.

**Página de download:** [`/baixar`](https://kira-cb0.pages.dev/baixar) (também `/download` e `/agent`). Ela detecta o sistema de quem visita e o download começa direto, pelo próprio site: `/baixar/arquivo/<tipo>` (`windows`, `mac`, `linuxDebAmd64`, `linuxAppImageAmd64`, `linuxDebArm64`, `linuxAppImageArm64`) repassa o arquivo da release mais nova do GitHub em streaming, sem abrir o GitHub. A lista vem de `/api/downloads` (cache de 5 minutos); enquanto uma release nova ainda está sem algum arquivo, aquele botão usa o da versão anterior. A página também oferece usar o KIRA no navegador, e o KIRA web tem o botão **Baixar o app** na barra lateral.

**Atualização dentro do app:** o KIRA Agent procura versão nova ao abrir e a cada 6 horas. Quando há, aparece **Atualizar agora** na barra lateral (e **Procurar atualização** em Configurações → Conta). O app baixa o instalador certo para o computador, confere o SHA-256 publicado no GitHub e instala: no Windows roda o instalador em modo silencioso e reabre; no macOS troca o app em Aplicativos e reabre (sem permissão na pasta, abre o instalador para arrastar); no Linux `.deb` instala com `pkexec` (pede a senha do sistema) e reabre; no AppImage troca o arquivo e reabre. Funciona a partir da versão 1.3.0 (quem tem uma versão anterior instala a 1.3.0 uma vez pela página).

Instaladores: a cada tag ou release `agent-v*` (ex.: `agent-v1.1.1`), o GitHub Actions gera os pacotes abaixo e publica em **Releases**. Os dois Linux são compilados em runners nativos (x86_64 e ARM64), têm a arquitetura conferida e são instalados e abertos no próprio workflow antes de publicar.

| Sistema | Arquivo |
|---|---|
| Windows | `KIRA-Agent-<versão>-win-x64.exe` |
| macOS (Apple e Intel) | `KIRA-Agent-<versão>-mac-universal.dmg` |
| Linux x86_64 (Intel/AMD) | `KIRA-Agent-<versão>-linux-amd64.deb` ou `-linux-x86_64.AppImage` |
| Linux ARM64 (aarch64): Kali/Ubuntu/Debian ARM, Raspberry Pi, VM Linux em Mac M1/M2/M3 | `KIRA-Agent-<versão>-linux-arm64.deb` ou `-linux-arm64.AppImage` |

Para saber qual Linux usar, rode `uname -m`: `x86_64` → amd64; `aarch64` → arm64.

Instalar o `.deb` (Debian, Ubuntu, Kali) na pasta onde ele foi baixado: `sudo apt install ./KIRA-Agent-<versão>-linux-arm64.deb` (o `apt` instala as dependências). Abrir: menu de aplicativos → **KIRA Agent**, ou `kira-agent` no terminal. Em máquinas virtuais (VirtualBox, VMware, UTM, Parallels) o app desliga a aceleração por GPU sozinho, para não abrir com a janela preta; `KIRA_DISABLE_GPU=1 kira-agent` força isso em qualquer máquina.

Para rodar em desenvolvimento: `cd agent && npm install && npm start`; testes: `npm test`.

O workflow **Publicar o site** publica o KIRA no Cloudflare Pages a cada push, usando o secret `CLOUDFLARE_API_TOKEN` do repositório.

## Uso responsável

A KIRA foi feita para defesa, desenvolvimento seguro, educação, CTFs e testes autorizados. O prompt de sistema orienta o modelo a recusar ataques sem autorização, criação de malware, roubo de credenciais e afins.
