<!-- i18n: source=README.md source-hash=8922e91e58623d353c0509f41ab8da2cae66c8c6 status=current -->
# AI Prism

[English](README.md) · **Português (Brasil)** · [Español](README.es.md)

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.18%2B-339933?logo=node.js&logoColor=white)](.nvmrc)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](docs/pt-BR/CONTRIBUTING.md)

Ambiente de chat multimodelo construído como **Databricks App**, que expõe uma interface
única para conversar com diversos LLMs (Anthropic, OpenAI, Google, Meta, Alibaba, Zhipu)
servidos pelo **Databricks AI Gateway**, com histórico persistido em **Lakebase (Postgres)**
e autenticação on-behalf-of do usuário logado no workspace. Além do chat, gera artefatos
reais editáveis — apresentações `.pptx`, planilhas `.xlsx`, documentos de texto (DOCX/MD/PDF),
imagens e gráficos interativos —, aceita imagens como entrada (colar/anexar → visão e edição)
  e chama ferramentas nativas do workspace (Genie, Python, busca/leitura da web, Vector Search, UC Functions, MCP externo).

## Capturas de tela

A interface no tema claro (o chat também aparece no escuro), com dados de exemplo das fixtures de teste.

<p align="center">
  <img src="docs/screenshots/home-light.png" alt="Início: saudação, caixa de mensagem com os seletores de ferramentas, estilo de resposta e modelo, três cartões de início e conversas recentes, ao lado da barra lateral com projetos, conversas e o gasto do mês" width="900">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/chat-dark.png">
    <img src="docs/screenshots/chat-light.png" alt="Uma conversa: cartão de etapas recolhível, resposta e um gráfico com o seletor Barras, Linhas, Área e Tabela (no GitHub, o tema escuro segue o do seu sistema)" width="900">
  </picture>
</p>

<p align="center">
  <img src="docs/screenshots/deck-studio-light.png" alt="O Estúdio de Slides ao lado do chat, com a lista de slides, o painel Editar com IA e o botão Exportar" width="900">
</p>

<p align="center">
  <img src="docs/screenshots/sheet-studio-light.png" alt="O Estúdio de Planilhas com uma célula de fórmula selecionada e as ações de IA ancoradas nela: Pedir à IA, Adicionar variação % e Explicar fórmula" width="900">
</p>

<p align="center">
  <img src="docs/screenshots/mobile-home-light.png" alt="Início no celular" width="240">
  <img src="docs/screenshots/mobile-chat-light.png" alt="Uma conversa no celular" width="240">
</p>

## Visão geral

- **Frontend**: SPA em React 18 + Vite + Tailwind CSS.
- **Backend**: servidor Express (Node 22.18+) que faz proxy autenticado para o AI Gateway e
  persiste sessões/mensagens no Postgres.
- **Modelos**: acessados via endpoint OpenAI-compatible do AI Gateway
  (`/serving-endpoints/chat/completions` e `/serving-endpoints/embeddings`), sem SDKs de
  provedor — apenas `fetch`.
- **Persistência**: Lakebase Postgres — o app conecta como o **service principal** dele
  (um único role PG serve todos os usuários; o isolamento é app-level por `WHERE user_email`).
- **Deploy**: roda como Databricks App (`app.yaml`), servindo o build estático do client a
  partir do próprio processo Express.

## Arquitetura

O servidor Express é a única porta de entrada. Ele chama o AI Gateway, o Genie, o Vector
Search e as UC Functions *on-behalf-of* do usuário logado (com o token OAuth dele); o
Lakebase é a exceção — o app conecta como o **service principal** dele, com isolamento
app-level por `WHERE user_email` (ver abaixo).

```mermaid
flowchart TB
    SPA["🖥️ Browser (SPA)<br/>React + Vite"]

    subgraph runtime["Databricks App runtime"]
        APP["Injects the signed-in user's<br/>OAuth headers<br/>(x-forwarded-email / -access-token)"]
        SRV["server/app.ts · Express<br/>• on-behalf-of auth<br/>• /api/* routes<br/>• SSE streaming"]
        APP --> SRV
    end

    SPA <-->|"HTTPS · fetch / SSE"| APP

    SRV -->|"server/llm.ts"| GW["🤖 AI Gateway<br/>chat/completions<br/>embeddings"]
    SRV -->|"server/db/pool.ts"| LB[("🗄️ Lakebase · Postgres<br/>chat_sessions · chat_messages<br/>deck_templates · model_catalog<br/>pgvector: history RAG")]
    SRV -->|"server/warehouse.ts"| WH["📊 SQL Warehouse<br/>system tables (AI costs)<br/>UC Functions (tools)"]
    SRV -->|"server/domains/genie/genie.ts · externalMcp.js"| EXT["🧞 Genie Agents / Genie One<br/>🔌 External MCP<br/>🔎 Vector Search"]

    GW -.->|"tokens · usage_context"| WH

    classDef store fill:#1c2127,stroke:#3A424C,color:#e8eaed;
    classDef svc fill:#161a1f,stroke:#272d35,color:#e8eaed;
    class GW,WH,EXT svc;
    class LB store;
```

> O diagrama acima usa [Mermaid](https://mermaid.js.org/) (renderizado nativamente
> pelo GitHub). A seta pontilhada AI Gateway → SQL Warehouse indica que o consumo de
> tokens de cada chamada ao gateway é gravado nas *system tables*, de onde o
> **dashboard AI/BI de custos** (ver [`dashboards/`](dashboards/)) lê o custo real
> faturado (DBU × preço) por usuário — fora do app, para que nenhuma consulta pesada
> ao warehouse trave a UI.

### Autenticação (on-behalf-of + service principal)

Em produção, o runtime da Databricks App injeta em cada requisição os headers
`x-forwarded-email` e `x-forwarded-access-token` do usuário autenticado no workspace. O
servidor usa esse token do usuário (*on-behalf-of*) para tudo que deve respeitar as
permissões dele: **AI Gateway**, **Genie**, **Vector Search**, **UC Functions** e **MCP
externo** (`Authorization: Bearer <token>`).

O **Lakebase é a exceção**: o app conecta como o **service principal dele** (o runtime
injeta `DATABRICKS_CLIENT_ID`/`DATABRICKS_CLIENT_SECRET`; ver `server/db/pool.ts`). Um único role
Postgres serve todos os usuários, e o isolamento por usuário é **app-level** (cláusulas
`WHERE user_email` em todas as queries) — é isso que torna o app genuinamente multiusuário
sem precisar de um role PG por pessoa. Como o token do SP sobrevive à rotação, as conexões
são **pooladas** (`spPool`): só a primeira operação de um pool frio paga o handshake. O role
PG do SP é criado no deploy pelo job de auto-config (`databricks_create_role`); a conexão via
token OAuth do usuário como senha existe apenas como fallback e no dev local.

No runtime, o servidor confere que o e-mail do header pertence ao dono do token
(`SCIM /Me`, cache de 5 min) e recusa escritas vindas de outro site; ver
[SECURITY.md](docs/pt-BR/SECURITY.md#vínculo-entre-e-mail-e-token-serveridentitybindingts).

Em desenvolvimento local, na ausência dos headers, o servidor cai para
`DATABRICKS_USER_EMAIL` / `DATABRICKS_USER_TOKEN`, e para o Lakebase use `PGHOST` +
`PGPASSWORD` (uma credencial de banco dedicada). Nesse modo ele só escuta em
`127.0.0.1`.

### Fluxo de uma mensagem de chat

1. O client envia `multipart/form-data` para `POST /api/chat` (prompt + anexos opcionais).
2. O servidor extrai texto de qualquer anexo (`server/domains/chat/files.ts`) e monta o histórico da
   sessão a partir do Postgres.
3. A resposta é transmitida como **Server-Sent Events** (`text/event-stream`) token a
   token, repassando o streaming do AI Gateway diretamente para o navegador.
4. Ao final, a mensagem do assistente (com contagem de tokens) é persistida, o embedding
   de busca semântica da sessão é recalculado, e — na primeira troca — um título
   (emoji + poucas palavras) é gerado automaticamente por um modelo rápido.

## Estrutura do projeto

```
ai-prism/
├── app.yaml                # manifesto da Databricks App (comando, env, escopo OAuth)
├── server/
│   ├── index.js             # rotas Express, SSE, auth on-behalf-of, loop de tools
│   ├── llm.js                # catálogo de modelos + client do AI Gateway (chat/embeddings)
│   ├── db.js                 # schema e queries do Lakebase (sessões/mensagens/decks/planilhas)
│   ├── usage.js              # taxímetro: ledger de custo por chamada (preço, escopo, mês)
│   ├── files.js              # extração de texto de anexos (pdf/docx/xlsx/pptx/texto)
│   ├── analysis.js           # parsing determinístico de planilhas + candidatos de gráfico
│   ├── blocks.js             # protocolo de blocos estruturados (fence prism-blocks)
│   ├── tools.js              # tool calling: Python, Genie, Vector Search, UC Functions, MCP
│   ├── genie.js              # Genie Agents + Genie One (MCP gerenciado)
│   ├── decks.js              # geração/validação de decks e export para .pptx
│   ├── xlsx-export.js        # renderização de planilhas para .xlsx real
│   └── warehouse.js          # execução SQL (Statement Execution) para UC Functions/Python
├── client/
│   ├── src/
│   │   ├── App.tsx             # estado global, orquestra sessões/streaming/tema
│   │   ├── api.ts               # cliente HTTP + parser do stream SSE
│   │   ├── lib/pptxMining.ts     # mineração de design system de .pptx (cores, ícones, diagramas)
│   │   ├── components/
│   │   │   ├── Sidebar.tsx        # histórico, busca semântica, tema, sessão
│   │   │   ├── Composer.tsx       # input, anexos (drag&drop), ditado por voz
│   │   │   ├── Message.tsx        # renderização markdown, blocos, custo/tokens, ações
│   │   │   ├── ModelPicker.tsx    # seletor de modelo do AI Gateway
│   │   │   ├── CostMeter.tsx      # selo de custo na barra superior (gasto do mês e da conversa)
│   │   │   ├── SettingsModal.tsx  # personas, system prompt, temperatura
│   │   │   ├── VoiceOverlay.tsx   # modo de conversação por voz (full-duplex)
│   │   │   ├── ToolsPicker.tsx    # habilita ferramentas nativas por sessão
│   │   │   ├── DeckStudio.tsx     # editor de slides (HTML/DOM editável) + export .pptx
│   │   │   ├── SpreadsheetStudio.tsx # editor de planilha + export .xlsx
│   │   │   ├── Welcome.tsx        # tela inicial com sugestões de prompt
│   │   │   └── blocks/             # Chart/Table/Insight/Deck/Spreadsheet + BlockRenderer
│   │   └── lib/speech.ts         # wrappers da Web Speech API (STT/TTS)
│   └── dist/                 # build de produção (servido pelo Express)
└── server-dist/appkit.mjs   # bundle ESM do servidor (gerado por esbuild)
```

## Funcionalidades já embarcadas

### Chat multimodelo
- Catálogo curado de modelos via AI Gateway (`server/llm.ts`). A lista default
  (habilitada numa instalação nova) é a geração atual: Claude Sonnet 5.5 (padrão
  de chats novos), Opus 5.5, Fable 5.1 e Haiku 5.5; GPT-6.1 Sol e Terra, GPT-6
  Luna e Astra; Gemini 4 Argon e 3.8 Flash; Kimi K3; GLM-5.3 e GLM-5.3 Flash;
  Llama 4 Maverick e Qwen3.5 122B. Cada um traz provedor, suporte a visão e a
  tools e o preço de lista do fornecedor (usado na estimativa de custo da UI).
- A geração anterior (Sonnet/Opus/Fable 5, Haiku 4.5, GPT-5.6, Gemini 3.6 Flash,
  GLM-5.2) continua curada, mas desligada: fica a um clique no *Add model* da aba
  de admin, com o preço já preenchido. Organizações que já tinham o catálogo
  semeado veem os modelos novos na faixa *Modelos recomendados* da mesma aba.
- Preço curado não fica congelado no catálogo da organização: enquanto o admin
  não digitar um preço próprio, vale o preço de lista do app, e correções chegam
  com a atualização.
- Troca de modelo por sessão a qualquer momento (`ModelPicker`), com preferência lembrada
  em `localStorage`.
- Tratamento por modelo das particularidades do Gateway: modelos que não aceitam
  `temperature` custom (`noTemperature`), os que recebem `stream_options.include_usage`
  (`streamUsage`) e o teto de `max_tokens` por modelo (`maxOut`) — parte curada à mão,
  parte sondada ao vivo no gateway.

### Streaming de respostas
- Respostas transmitidas via SSE, token a token, com cursor de "digitando" na UI e opção
  de **parar a geração** a qualquer momento.
- Métricas de uso (tokens de entrada/saída) e custo estimado exibidos por mensagem quando
  disponíveis.

### Taxímetro de custos
- A barra superior mostra quanto a **conversa aberta** já custou (fora de uma conversa, quanto o
  usuário **gastou no mês**), e a barra lateral mostra sempre o gasto do mês (`CostMeter`).
  Clicando no selo, aparece o detalhe da conversa por tipo de chamada
  (respostas, edições por IA nos estúdios, imagens, áudio/vídeo, roteador de intenção,
  título, busca e memória) e a data em que o mês renova.
- Fonte: a tabela `usage_ledger` no Lakebase, com **uma linha por chamada ao AI
  Gateway**, gravada pelo servidor (`server/usage.ts`) sem bloquear o turno. Cada linha
  é precificada no momento da chamada pelo mesmo catálogo do picker (override do admin >
  preço curado > price book da família). Excluir uma conversa não devolve o gasto do mês.
- A conta cobre o que o gateway reporta: tokens de raciocínio que o Gemini (e o endpoint
  de imagem) informam fora de `completion_tokens`, leitura de cache a 0,1× e escrita a
  1,25× (Claude) e leitura a 0,1× (GPT). Se um endpoint não devolver usage, os tokens são
  estimados pelo tamanho do texto e o taxímetro marca o valor com "≈".
- É uma **estimativa a preço de lista**. O valor faturado continua no dashboard de
  Custos de IA (system tables). Na primeira subida, o histórico que já estava em
  `chat_messages` (respostas, roteador e mídia) é copiado uma vez para o ledger, para que
  o mês corrente não comece em zero. Títulos, embeddings e edições anteriores ao ledger
  nunca foram gravados e não entram nessa cópia.

### Limites de gasto
- O app **não** aplica budgets: use os **budgets nativos do Databricks** no workspace
  (veja [docs/pt-BR/costs-and-positioning.md](docs/pt-BR/costs-and-positioning.md)). O taxímetro
  segue mostrando o gasto do mês e da conversa a preço de lista; o mês vira à meia-noite
  UTC, ou no fuso de `USAGE_TIMEZONE` (ex.: `America/Sao_Paulo`).

### Sessões e histórico
- Sessões persistidas em Lakebase, agrupadas na sidebar por período (Hoje / Ontem /
  Últimos 7 dias / Últimos 30 dias / Mais antigos).
- Título automático (emoji + poucas palavras, no idioma do usuário) gerado por um modelo
  rápido (Claude Haiku 5.5) na primeira mensagem de cada sessão.
- Renomear e excluir sessões inline.
- Regenerar a última resposta do assistente, com **versões navegáveis** — cada regeneração
  vira uma variante browsável (carrossel de versões) em vez de sobrescrever a anterior.
- Editar um prompt já enviado e regenerar a resposta a partir da nova redação.
- **Recuperação de turno interrompido**: se o servidor cair ou o token expirar no meio da
  geração, a conversa fica com uma mensagem do usuário sem resposta — a UI oferece um botão
  "Gerar resposta" (`POST /api/sessions/:id/continue`) para completar o turno sem perder o
  contexto.

### Busca semântica no histórico
- Campo de busca na sidebar (`/api/search`) que embeda a query com um modelo multilíngue
  (`databricks-qwen3-embedding-0-6b`, com prompt de instrução assimétrico) e ranqueia sessões por
  similaridade de cosseno com o embedding do conteúdo do usuário.
- Embeddings calculados e persistidos de forma incremental (backfill preguiçoso) conforme
  as sessões são usadas/buscadas.

### Anexos de documentos e imagens
- Upload múltiplo (até 10 arquivos, 25MB cada) com extração de texto para o contexto do
  modelo: PDF, DOCX, PPTX, XLSX/XLS e formatos de texto simples (txt, md, csv, json, log,
  tsv, xml, html, yaml).
- **Imagens** (PNG/JPG/…) são anexadas como **visão** (não extração de texto): o modelo as
  enxerga para descrever/analisar e pode editá-las (img2img) — ver "Geração e edição de imagens".
- Suporte a **arrastar-e-soltar** e **colar (Ctrl/Cmd+V)** no composer; imagens mostram
  thumbnail no chip de anexo.
- Conteúdo de documento truncado em 50k caracteres por arquivo para não estourar o contexto.

### Anexos de áudio e vídeo (transcrição)
- O composer aceita **áudio e vídeo** (mp3, wav, m4a, mp4, mov, webm, …) quando o workspace
  tem transcrição habilitada. Um arquivo de mídia é **transcrito para texto** em
  `server/domains/chat/transcribe.ts` e a transcrição entra no **mesmo pipeline de anexos** que um
  documento — é o **prompt do usuário** que decide o que fazer com ela (resumir uma reunião,
  extrair insights, listar to-dos, redigir o follow-up, …). Nada é fixado em "resumo".
- A transcrição é **plugável** via env (padrão: um endpoint compatível com a API
  `audio/transcriptions` da OpenAI, ex.: família Whisper):
  - `TRANSCRIBE_ENDPOINT` — nome do serving endpoint de ASR (padrão `whisper`).
  - `TRANSCRIBE_URL` — override da URL completa (para gateways fora da convenção
    `/serving-endpoints/<nome>/audio/transcriptions`).
  - `TRANSCRIBE_MODEL` — campo `model` do corpo multipart (padrão = nome do endpoint).
  - `TRANSCRIBE_DISABLED` — `1`/`true` desabilita a mídia (o picker deixa de oferecê-la).
- **Degradação graciosa**: sem endpoint configurado, ou em caso de erro/ausência, o upload
  vira uma nota de anexo (`[Não foi possível transcrever …]`) e o turno prossegue com o
  prompt e os demais anexos — o app nunca quebra.

### Mensagens estruturadas e gráficos interativos
Além de markdown, uma resposta do assistente pode carregar **blocos estruturados**
(`chart`, `table`, `insight`) renderizados inline no chat, persistidos junto da mensagem
(`chat_messages.blocks`, JSONB) e reidratados ao reabrir a sessão.

- Ao anexar uma **planilha (XLSX/XLS/CSV)**, `server/domains/chat/analysis.ts` faz o parsing e computa,
  de forma **determinística** (nunca via LLM, para não haver números alucinados): tipo de
  cada coluna (numérica/categórica/data), estatísticas básicas e uma lista de *candidatos de
  gráfico* (agregações reais: categoria×métrica → barra/pizza, data×métrica → linha).
- O modelo recebe apenas uma descrição compacta desses candidatos (`describeCandidates`) e,
  se achar útil, seleciona/narra alguns terminando a resposta com um bloco cercado interno
  (` ```prism-blocks ` — nunca exibido ao usuário, `server/domains/chat/blocks.ts` extrai e valida). O
  backend resolve as referências contra os dados reais e envia um evento SSE
  `{ type: 'blocks', blocks }` após o streaming de texto terminar.
- O frontend despacha cada bloco em `client/src/components/blocks/` (`ChartBlock` — barra,
  linha, área e pizza via ECharts —, `TableBlock`, `InsightCard`). Sem dados suficientes
  para um gráfico confiável, nenhum bloco é forçado — a resposta permanece só texto.
- Além do modo por referência (`candidate_N`), o bloco `chart` aceita **série em linha**
  fornecida pelo próprio modelo (`chartType` + `series→data→{label,value}`) — o caminho para
  dados que vieram de uma tool (Genie/Python) e não de um anexo, com regra de honestidade:
  os pontos só podem ser números reais já presentes na conversa, nunca fabricados.
- Documentos (PDF/DOCX) hoje geram síntese + insights em texto; extração de dados
  estruturados desses formatos é um fast-follow.

### Ferramentas nativas do workspace (tool calling)
- Cada sessão pode habilitar ferramentas (`ToolsPicker`), invocadas com o token
  on-behalf-of do usuário — então tudo respeita as permissões reais dele, sem sandbox
  próprio: **Python** (UC Function provisionada sob demanda, executada no sandbox serverless
  governado da Databricks), **Genie** (Genie Agents específicos) e **Genie One** (MCP gerenciado,
  amplo ao workspace), **Vector Search**, **UC Functions** avulsas e **MCP externo** via
  MCP Services do Unity AI Gateway — num catálogo gerenciado pelo admin do app.
- Resultados tabulares de Genie/Genie One viram **candidatos de gráfico determinísticos**
  (o Genie One tem sua tabela markdown parseada de volta em linhas), reaproveitando o mesmo
  pipeline confiável dos anexos de planilha.
- O modelo **narra antes de cada chamada** (o quê e por quê), e a UI lista cada
  tool call como uma etapa (com o tempo dela) num cartão recolhível acima do texto, mais um indicador de "pensando"
  entre rodadas, para o trabalho nunca parecer travado.
- O loop de ferramentas tem um teto alto (backstop anti-runaway) e **detecção de chamada
  idêntica repetida** como anti-loop real; ao encerrar, uma rodada de síntese sem tools
  garante que a resposta/artefato final seja sempre escrita, com aviso honesto se foi
  cortado cedo.

### Planilhas (.xlsx)
- Pedidos explícitos de planilha geram um bloco `spreadsheet` (irmão tabular do `deck`):
  abas com blocos ordenados (título/nota/seção/tabela) + gráficos nativos, com preview
  ao vivo no chat e exportação para um `.xlsx` **real** — fórmulas que recalculam,
  formatação, dropdowns e gráficos nativos (`server/xlsx-export.ts`).
- Fórmulas são escritas por **tokens** que o app resolve para a referência A1 exata
  (`[@Coluna]`, `[Aba!Coluna]`, `[#célula]`) em vez de coordenadas fixas, então títulos e
  faixas nunca deslocam os cálculos. As cores das células vêm do design system ativo pela
  **função** semântica (input/fórmula/chave), nunca uma cor concreta escolhida pelo modelo.

### Decks (Estúdio de Slides)
- Pedidos explícitos de apresentação entram num fluxo em duas etapas: o modelo faz
  perguntas de contexto sob medida (público, idioma, duração, tom — sempre com campo livre
  "Outros" além das opções e "Decida por mim") e então gera um bloco `deck-html` — cada
  slide é um `<section>` de HTML/CSS que FLUI contra o design system ativo (motor HTML
  puro), editável no Estúdio de Slides (o DOM é o modelo editável) e exportável para `.pptx`
  real de objetos nativos (`server/decks.ts`).
- **Design systems por usuário** (Configurações → Design system): importe um ou vários
  arquivos de uma vez — `.pptx` da marca, `.json` exportado, logos e ícones avulsos — e o
  miner (`client/src/lib/pptxMining.ts`) extrai cores (sempre editáveis em HEX), fontes,
  logo, ícones, ilustrações/motivos, fotos, placas de capa/divisor e tipografia, tudo
  opcional — quanto mais assets, maior a aderência do resultado à marca.
- Os assets reais do DS entram nos slides HTML via `<img data-ds-asset-id="ID">`
  (`<img data-ds-logo>` para o logo): o id simbólico fica no HTML salvo e é resolvido para
  a arte inline da marca na preview, no editor e no export. O comportamento padrão é usar o
  ícone/motivo ORIGINAL do design system — criação livre só a pedido explícito.
- Mídia reusada em quase todos os slides do arquivo original é classificada como **marca
  d'água** e nunca entra em um deck gerado (nem como ícone, nem como imagem) — imagens de
  deck jamais carregam marca d'água.
- Rotulagem semântica opcional dos assets com modelo de visão ("Rotular com IA") para
  melhorar a escolha de ícones/ilustrações/imagens pelo modelo.
- QA determinístico do pipeline: `scripts/mine-pptx-qa.mjs` (minera um .pptx sintético e
  valida marca d'água/diagramas/render) e `scripts/render-deck-preview.mjs` +
  `scripts/pptx-to-png.sh` (QA visual das fixtures em `scripts/fixtures/`).

### Documentos de texto (Estúdio de Documentos)
- Pedidos explícitos de um documento/relatório/artigo/carta geram um bloco `document` cujo
  corpo é **Markdown**; o Estúdio de Documentos renderiza como rich text (react-markdown),
  permite editar o Markdown à mão, **ajustar por IA** (conteúdo e estilo) e exportar para
  **DOCX** (OOXML montado à mão + JSZip, sem lib nova), **Markdown** e **PDF** (impressão do
  navegador com CSS de impressão dedicado). Terceiro estúdio de artefato, mesmo padrão de
  deck/planilha (`chat_documents`, `DocumentStudio`).

### Geração e edição de imagens
- Pedidos explícitos de imagem ("gere/desenhe uma imagem/ilustração/logo…") chamam a tool
  built-in `generate_image`, servida pelo mesmo `chat/completions` do AI Gateway (endpoints
  de imagem, ex.: **Nano Banana 2** = Gemini 3.1 Flash Image). A imagem gerada aparece inline
  no chat (bloco `image`) com ações sempre visíveis: **baixar**, **copiar** (clipboard) e
  **abrir** em tamanho real.
- **Imagem como entrada**: o usuário pode **colar** (Ctrl/Cmd+V) ou anexar imagens no composer
  — elas vão ao modelo como **visão** (o modelo enxerga e descreve) e, com um pedido de
  transformação ("deixe em preto e branco", "adicione um chapéu"), viram **edição img2img**
  (a imagem anexada é reentregue ao modelo de imagem automaticamente).
- Os bytes das imagens ficam num **UC Volume dedicado** (não misturado com outros assets),
  escrito/lido pelo **service principal do app** — sem depender do escopo OAuth `files` de
  cada usuário. O isolamento por usuário é app-level (`WHERE user_email`), como todo artefato.
  O caminho é configurável por `IMAGE_VOLUME_CATALOG`/`_SCHEMA`/`_NAME` (default
  `ai_prism.default.ai_prism_images`), provisionado no deploy e concedido ao SP.
- O **modelo padrão de imagem é o Nano Banana 2**, já pré-selecionado em *Configurações →
  Preferências → Modelo de geração de imagem*; o usuário pode escolher outro modelo habilitado.

### Voz
- **Ditado** (fala → texto) no campo de mensagem via Web Speech API.
- **Modo de voz** full-duplex (`VoiceOverlay`): ouve a fala do usuário, envia ao modelo,
  fala a resposta em voz alta e volta a escutar automaticamente — um loop de conversa
  hands-free em pt-BR.
- Texto-para-fala (TTS) sob demanda em qualquer resposta do assistente, com sanitização de
  markdown antes de falar.

### Personalização
- Personas pré-definidas (Padrão, Conciso, Executivo, Engenheiro, Analista de dados,
  Professor) que preenchem o system prompt com um clique.
- System prompt e temperatura configuráveis por sessão.
- Tema claro/escuro persistido em `localStorage`.

### Interface
- Layout responsivo com sidebar recolhível em mobile.
- Renderização de Markdown com GFM e highlight de código (`react-markdown`,
  `rehype-highlight`, `remark-gfm`).
- Tela de boas-vindas com sugestões de prompt para começar rapidamente.

## Rodando localmente

### Ambiente isolado, sem tokens Lakebase

O modo recomendado usa PostgreSQL 17 + pgvector nativos do Homebrew. Não há
container, Lakebase ou OAuth para persistir e editar fixtures.

```bash
npm install
cp .env.local.example .env.local
npm run local:up       # inicializa e sobe o Postgres privado em .local/postgres
npm run dev:local      # Vite :5173 + Express :8000
```

Em outro terminal, com o app já aberto:

```bash
npm run local:seed     # cria um documento e um slide próprios para testar os Studios
```

A conversa **Ambiente local de demonstração** permite testar o preview rich text,
salvamento de documentos e zoom de slides. O chat e tools que invocam AI Gateway,
Genie, UC ou Vector Search continuam exigindo credenciais reais; basta preenchê-las
opcionalmente em `.env.local` quando quiser testar a integração híbrida.

```bash
npm run local:down     # para o banco, preservando os dados
npm run local:status   # mostra se o banco está ativo
npm run local:reset    # arquiva o banco atual; local:up cria outro vazio
```

O Postgres só escuta em `127.0.0.1:55432`; dados e logs ficam em `.local/`, que é
ignorado pelo Git. O schema usa `vector(1024)` e índice HNSW como no Lakebase.
O Vite mantém o proxy de `/api` para `http://localhost:8000`.

As dependências locais são `brew install postgresql@17 pgvector`. Não é necessário
iniciar um serviço global do Homebrew; `local:up` usa os binários versionados diretamente.
Gerar embeddings ainda requer `DATABRICKS_HOST` e um token válido do workspace.

Para desenvolver diretamente contra recursos Databricks, o fluxo anterior permanece
disponível via `.env.example` + `npm run dev`.

## Build e deploy

> **De um clone limpo a um app rodando:** siga o [docs/pt-BR/setup.md](docs/pt-BR/setup.md). É o caminho único de setup.

```bash
npm run bundle      # build:client (Vite) + build:server (esbuild -> server-dist/appkit.mjs)
npm start           # roda o bundle de produção (node server-dist/appkit.mjs)
```

O deploy usa um **Databricks Asset Bundle** (`databricks.yml`), em três comandos:

```bash
databricks bundle deploy -p <PROFILE> -t dev                 # provisiona a infra
databricks apps deploy ai-prism --source-code-path <SRC> -p <PROFILE>  # publica o código da App
databricks bundle run ai_prism_auto_config -p <PROFILE> -t dev  # role PG do SP + UDF + volume + admin
```

O `bundle deploy` provisiona **toda a infra** — Lakebase serverless (produto
*Autoscaling*: 0.5–16 CU, auto-stop em 30 min), Serverless SQL Warehouse, a própria App
(com Lakebase e warehouse anexados como recursos) e o dashboard de custos. O `apps deploy`
publica o código (o `bundle deploy` sozinho não republica o processo em execução). O
`bundle run ai_prism_auto_config` cria o **role Postgres do service principal** do app,
provisiona a UDF de Python e o Volume de imagens (no catálogo `ai_prism`) e **semeia o
deployer como admin bootstrap** (tabela `app_admins`). Nenhum passo manual de infra — o
host do workspace vem do `-p <PROFILE>`, então o mesmo bundle roda em AWS/Azure/GCP.

> **Importante:** a App roda os artefatos compilados (`client/dist` +
> `server-dist/appkit.mjs`), não o código-fonte, e o repositório não os commita — **sempre rode
> `npm ci --include=dev && npm run bundle` antes de `bundle deploy` / `apps deploy`**; o
> `deploy.sh` / `deploy.ps1` fazem isso por você.

**Atalho:** `./deploy.sh <PROFILE>` (Linux/macOS) ou `.\deploy.ps1 <PERFIL>` (Windows) faz os três
comandos acima na ordem certa, com `--tag`, `--lakebase-suspend-minutes` e `--usage-policy-id`
(ver [docs/tags.md](docs/tags.md)).

O guia de setup é o [docs/pt-BR/setup.md](docs/pt-BR/setup.md); o passo a passo completo de referência (pré-requisitos, primeiro acesso, customização, convite
do time e troubleshooting) está em **[docs/pt-BR/onboarding-deployment.md](docs/pt-BR/onboarding-deployment.md)**.

### QA

O pipeline de decks/planilhas tem checagens determinísticas (rodam offline, sem workspace):

```bash
npm run qa   # deck-elements + deck-composition + mine-pptx + spreadsheet QA
```

## Documentação

- [Índice da documentação](docs/pt-BR/README.md) — toda a documentação, em inglês, português e espanhol.
- [Onboarding e deploy](docs/pt-BR/onboarding-deployment.md) — do "workspace vazio" à App rodando, em poucos comandos (`bundle deploy` + `apps deploy` + `bundle run`).
- [Política de segurança](docs/pt-BR/SECURITY.md) — como reportar vulnerabilidades de forma privada.

> **Nota.** O AI Prism não é um produto oficial da Databricks e não possui SLA. É um
> acelerador de solução open-source para você deployar e customizar no seu próprio
> workspace; seus dados permanecem na sua conta e não são usados para treinar modelos.

## Contribuindo

Contribuições são bem-vindas! Veja o **[CONTRIBUTING.md](docs/pt-BR/CONTRIBUTING.md)** para o fluxo
de desenvolvimento, padrões de commit e QA. Ao participar, você concorda com o
[Código de Conduta](CODE_OF_CONDUCT.md). Vulnerabilidades devem ser reportadas de forma
privada — veja a [política de segurança](docs/pt-BR/SECURITY.md). O histórico de mudanças fica no
[docs/release/](docs/release/index.md).

## Créditos

Agradecimentos a [jcsn13](https://github.com/jcsn13) pelas ideias de melhoria contribuídas ao AI Prism. Veja **[CONTRIBUTORS.md](CONTRIBUTORS.md)** para a lista completa.

Mapas coroplético e por coordenadas: ideia de jcsn13 ([#181](https://github.com/pedrotramos/ai-prism/issues/181)).

## Licença

Distribuído sob a licença **[Apache 2.0](LICENSE)**.

Os nomes e as marcas de provedores (Anthropic Claude, OpenAI, Google Gemini, DeepSeek, Zhipu AI, Moonshot AI Kimi, Alibaba Qwen, Meta Llama) são marcas registradas de seus respectivos titulares. Servem para identificar os modelos que o AI Prism pode chamar e não indicam afiliação nem endosso. Arte das marcas: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
