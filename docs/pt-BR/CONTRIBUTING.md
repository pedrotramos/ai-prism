<!-- i18n: source=CONTRIBUTING.md source-hash=7d49ff18bf07987b248ef24f95b4c658f423b6f8 status=current -->
# Contribuindo com o AI Prism

[English](../../CONTRIBUTING.md) · **Português (Brasil)** · [Español](../es/CONTRIBUTING.md)

Obrigado pelo interesse em contribuir! Este guia cobre como preparar o ambiente,
o fluxo de desenvolvimento e as convenções que mantemos no repositório.

> O AI Prism é um **acelerador de solução open-source**, não um produto oficial da
> Databricks. Cada pessoa deploya a sua própria cópia no próprio workspace — veja o
> [README](../../README.pt-BR.md) e o [onboarding de deploy](onboarding-deployment.md).

## Índice

- [Código de conduta](#código-de-conduta)
- [Pré-requisitos](#pré-requisitos)
- [Configurando o ambiente](#configurando-o-ambiente)
- [Fluxo de desenvolvimento](#fluxo-de-desenvolvimento)
- [Mapa de módulos do servidor](#mapa-de-módulos-do-servidor)
- [TypeScript](#typescript)
- [Padrões de commit](#padrões-de-commit)
- [Testes e QA](#testes-e-qa)
- [Abrindo um Pull Request](#abrindo-um-pull-request)
- [Reportando bugs e sugerindo features](#reportando-bugs-e-sugerindo-features)
- [Segurança](#segurança)

## Código de conduta

Este projeto adota o [Contributor Covenant](../../CODE_OF_CONDUCT.md). Ao participar,
você concorda em manter as interações respeitosas e acolhedoras.

## Pré-requisitos

- **Node.js 22.18+** para desenvolver (`engines` em `package.json`). A partir da 22.18 o Node
  roda arquivos `.ts` direto, removendo os tipos; numa 22 mais antiga os testes, o QA e o
  servidor de dev falham ao importar `shared/*.ts` (`ERR_UNKNOWN_FILE_EXTENSION`). O
  [`.nvmrc`](../../.nvmrc) fixa a linha que a CI usa (22.23; `nvm use` seleciona). O app deployado
  roda o bundle compilado (`server-dist/appkit.mjs`), sem nenhum `.ts`, então não depende disso;
  e o npm só avisa (`EBADENGINE`) se o runtime do Databricks Apps for mais antigo, sem barrar o
  install. `shared/typescript.test.js` falha se `.nvmrc` ou `engines` caírem abaixo da 22.18.
- **PostgreSQL 17 + pgvector** (`brew install postgresql@17 pgvector`); não requer Docker.
- **Databricks CLI ≥ 1.20** para deploy e para rodar o app contra um workspace real.
- Acesso a um workspace Databricks com AI Gateway, Serverless SQL e Lakebase habilitados,
  caso queira exercitar o fluxo completo (o QA offline não precisa de workspace).

## Configurando o ambiente

```bash
nvm use                 # Node da versão do .nvmrc
npm install
cp .env.local.example .env.local
npm run local:up
npm run dev:local
# em outro terminal: npm run local:seed
```

O Vite faz proxy de `/api` para `http://localhost:8000`. Fora do runtime da Databricks App,
o modo local usa Postgres nativo em `127.0.0.1:55432` e não requer tokens Lakebase.
Use [`.env.example`](../../.env.example) + `npm run dev` apenas para desenvolvimento híbrido
contra recursos reais do workspace.

## Fluxo de desenvolvimento

1. Crie um branch a partir de `main` com um nome descritivo e prefixo de tipo:
   `feat/…`, `fix/…`, `docs/…`, `chore/…`, `perf/…`.
2. Faça as mudanças mantendo o estilo do código ao redor (comentários, nomes, idioma).
3. Rode o [QA](#testes-e-qa) e valide localmente o que for afetado.
4. Faça commits pequenos e coesos seguindo os [padrões de commit](#padrões-de-commit).
5. Abra um [Pull Request](#abrindo-um-pull-request) contra `main`.

O app roda os artefatos **compilados** (`client/dist` + `server-dist/appkit.mjs`).

**Nunca commite `client/dist` nem `server-dist`.** São saída de build, listados no
`.gitignore`, e o repositório não tem nenhum. A CI roda `npm run bundle` em todo PR (o
build precisa passar). O `databricks.yml` envia as duas pastas ao workspace por
`sync.include`, mesmo com o git ignorando-as.

**Todo deploy compila antes.** O `deploy.sh` e o `deploy.ps1` rodam `npm ci --include=dev`
e `npm run bundle` antes do `bundle deploy`, e param com Node mais antigo que o 22. Se
você rodar `bundle deploy` / `apps deploy` à mão, faça esse build antes. De um clone
limpo a um app rodando: [docs/setup.md](setup.md).

## Mapa de módulos do servidor

O servidor Express (`server/`) é dividido por responsabilidade. `server/app.ts` só monta o
app: instala o middleware, registra os módulos de rota na ordem da lista `routes`, serve o
frontend estático e instala o tratador de erro final.

| Módulo | O que contém |
| --- | --- |
| `server/app.ts` | Cria o `app`, `installMiddleware(app)`, a lista `routes`, o frontend estático, o tratador de erro final. Exporta `buildApp()` e nunca escuta (`server/appkit.ts` o monta). |
| `server/lifecycle.ts` | O plugin AppKit `aiPrism()`: `setup()` inicia o agendador de agentes, o motor de tarefas agendadas e o hub de eventos; `shutdown()` (único dono do SIGTERM) drena os turnos vivos, envia `bye` aos streams de eventos e para os agendadores, dentro do orçamento de 10 s do plugin no AppKit. `buildApp()` não inicia nenhum deles. |
| `server/middleware/index.ts` | `installMiddleware(app)` na ordem: request id, cabeçalhos de segurança, `security`, guarda CSRF em `/api`, validação numérica de `:id`/`:messageId`, `express.json`. Também exporta `upload` (multer) e `fixFilename`. |
| `server/middleware/auth.ts` | `auth`: identidade do proxy, vínculo e-mail↔token e escopo do taxímetro. |
| `server/middleware/requireAdmin.ts` | `requireAdmin`: 403 para quem não é admin. |
| `server/middleware/ensureReady.ts` | `ensureReady`: cria o schema uma vez por processo (latch de promise: requisições simultâneas esperam o mesmo DDL) e tenta os grants do SP a cada requisição. |
| `server/middleware/{requestId,security}.js` | Pontos de extensão que hoje só passam a requisição adiante. |
| `server/domains/schedules/` | O domínio de agendamentos: o motor e o agendador de agentes (`index.ts`, também a superfície pública do domínio), grants e rotação de chaves, a tool e a diretiva de agendamento, `routes/` (dono, propostas, grant, rotate-key, admin) e os lints de identidade. |
| `server/domains/agents/` | O domínio de agentes: definições, fontes e fluxo de agentes (`agents/`, `agentFlow/`), o cliente, o guard, os secrets e o OAuth de A2A, `routes/` (agentes, studio, catálogo, compartilhamentos, admin, OAuth A2A). Outro domínio só o importa pelo `index.ts`. |
| `server/domains/artifacts/` | O domínio de artefatos e compartilhamentos: acesso, cabeçalhos, lease, persistência, recusa, tools e lista de artefatos, acesso, auditoria, expiração e snapshot de compartilhamentos, a política de compartilhamento, `thumbnails/`, `routes/` (artefatos, versões, miniaturas, compartilhamentos, versões de compartilhamento, admin) e `index.ts`, a superfície pública do domínio. |
| `server/db/<feature>.ts` | As consultas do Postgres, um arquivo por funcionalidade (`sessions`, `messages`, `search`, `decks`, `skills`, `mcpCatalog` e assim por diante). `pool.ts` tem a conexão, a identidade e `withTx`; `lifecycle.ts` tem `ensureSchema` e o keep-alive. Não existe o barrel `server/db.ts`: importe o arquivo da funcionalidade de que precisa. |
| `server/sse.ts` | `openSse(res)` e `makeSend(res)`: cabeçalhos e escrita de eventos SSE das rotas de turno. |
| `server/domains/chat/turn.ts` | As três rotas que geram uma resposta (`POST /api/chat`, `/api/sessions/:id/continue`, `/api/sessions/:id/messages/:messageId/regenerate`) e o que elas compartilham: janela de histórico, ferramentas, `runAssistantTurn`, avisos, deck por outline e persistência de artefatos. |
| `server/models.ts` | Catálogo de modelos do usuário em cache, `getUserModels`, `resolveModelId`, `invalidateUserModels`. |
| `server/lib/tweak.ts` | Utilitários dos "tweaks" de IA (deck, planilha, documento). |
| `server/lib/embeddings.ts` | Embeddings de sessão e de mensagem, e o backfill do histórico. |
| `server/routes/admins.ts` | `/api/me` e administradores do app. |
| `server/routes/models.ts` | Modelos de chat e de imagem, política de ferramentas, resumo de custo, catálogo de modelos do admin. |
| `server/domains/chat/routes/sessions.ts` | Sessões: lista, busca, keep-alive, mensagens, compactação, edição e exclusão. |
| `server/domains/chat/routes/toolsSearch.ts` | Busca de ferramentas anexáveis (UC Functions, Genie, Vector Search, MCP externo). |
| `server/domains/mcp/routes/mcpConnections.ts` | Conexões MCP do usuário. |
| `server/domains/mcp/routes/mcpCatalog.ts` | Catálogo MCP do admin. |
| `server/domains/projects/` | O domínio de projetos: contexto do projeto no turno (`projectContext.ts`) e `routes/projects.ts`. |
| `server/domains/memory/` | O domínio de memória: extração e injeção das memórias do usuário (`memory.ts`) e `routes/memory.ts`. |
| `server/domains/skills/` | O domínio de skills: skills autorais (`skills.ts`), skills do Unity Catalog (`ucSkills/`) e segredos (`ucSecrets.ts`), e `routes/` (skills, admin e usuário das UC skills). |
| `server/routes/deckTemplates.ts` | Design systems (modelos de apresentação). |
| `server/routes/decks.ts` | Deck Studio: leitura, edição, tweak e export `.pptx`. |
| `server/routes/images.ts` | Bytes das imagens geradas. |
| `server/routes/spreadsheets.ts` | Estúdio de planilhas. |
| `server/routes/documents.ts` | Estúdio de documentos. |
| `server/domains/chat/routes/messages.ts` | Variante ativa, edição de prompt, respostas de `deck-questions`. |
| `server/routes/static.ts` | `client/dist` e o fallback da SPA; registrado depois de todas as rotas de API. |

Regras:

- **Endpoint novo** = arquivo novo `server/routes/<nome>.js` que exporta
  `register(app)` + **uma linha** no fim da lista `routes` em `server/app.ts`.
- As rotas são registradas **direto no `app`**, não num `express.Router`: o
  `app.param(['id', 'messageId'])` não vale dentro de um router, e as rotas perderiam a
  validação numérica dos ids.
- O guarda CSRF fica **antes** de qualquer parser de corpo; não mude a ordem de
  `installMiddleware`.
- Pós-processamento de turno (blocos, deck, custo, título) vale para **as três** rotas de
  `server/domains/chat/turn.ts`; o stream SSE sai sempre de `server/sse.ts`.
- **Limites entre módulos** (`tests/moduleBoundaries.test.mjs`): um domínio chega a outro domínio só pelo `domains/<d>/index.ts` dele, e nada fora de `server/domains/` importa um domínio. As exceções atuais estão em `tests/fixtures/moduleBoundaries.allowlist.json`; a lista só pode encolher, então o teste falha diante de uma violação nova e também quando uma entrada deixa de valer.
- `server/routes/routeTable.test.ts` fixa a tabela de rotas (método, caminho e cadeia de
  middleware). Ao adicionar ou mudar uma rota, atualize a lista esperada no mesmo PR.

## TypeScript

O código migra para TypeScript **por dono**: o arquivo que você possui e altera de forma
relevante vira `.ts` no mesmo PR. A decisão e o porquê estão no
[ADR 0006](../adr/0006-typescript.md). `shared/**` já está em TypeScript.

- **Receita de conversão (módulos do servidor).** Siga os passos, nesta ordem:
  1. `git mv server/foo.js server/foo.ts` e o teste: `git mv server/foo.test.js server/foo.test.ts`.
  2. Tipe com o `tsc` como juiz: `npm run typecheck`. Dê tipos explícitos de parâmetro e retorno
     aos exports, declare como `interface`/`type` os formatos que o módulo repassa e mantenha-os
     privados ao módulo: só use `export` num tipo que outro módulo realmente importa (a
     conversão não pode ampliar a API do módulo). Nunca mude assinatura, nome exportado ou formato de retorno (é conversão, não refatoração).
  3. Nada de `any` sem um comentário de uma linha dizendo por quê; nada de `// @ts-ignore`;
     `@ts-expect-error` só com motivo.
  4. Atualize cada importador para a extensão real (`./foo.ts`, `../foo.ts` e o
     `import('./foo.ts')` dinâmico). Mantenha um shim `foo.js` de uma linha
     (`export * from './foo.ts'`, mais `export { default } from './foo.ts'` se houver default)
     só quando algum importador não consegue importar `.ts`. `shared/**` não tem mais shims (removidos no RS-3).
  5. Confira os três consumidores: `npm run typecheck`, `node tests/run.mjs --list` (o
     `foo.test.ts` aparece) e `npm run bundle` (o esbuild compila o `.ts` para o `server-dist`;
     nunca commite `client/dist` nem `server-dist`).
  6. Módulo sem teste próprio ganha um `foo.test.ts` mínimo no mesmo PR.
- **Receita de conversão (módulos do cliente: `client/src/lib`, `hooks`, módulos da raiz e depois os componentes).**
  Mesmas regras da receita do servidor (passos 2 a 4), mais o que é específico do código do navegador:
  1. `git mv client/src/lib/foo.js client/src/lib/foo.ts` (e `foo.test.js` para `foo.test.ts`).
     Arquivo com JSX vai de `.jsx` para `.tsx`; módulo simples ou hook sem JSX fica `.ts`.
  2. **Os tipos do React e do Vite já estão instalados.** `@types/react` e `@types/react-dom`
     (React 18) são devDependencies, e o `tsconfig.json` lista `vite/client` ao lado de `node` em
     `types`, então `import.meta.env`, imports `?raw` e `?url` e imports de `*.css` passam no
     typecheck. Um único `tsconfig.json` verifica servidor, shared e cliente juntos; os arquivos do
     cliente usam a `lib` do DOM, que é global e inofensiva para o servidor. Não remova `node` nem
     `strict` para calar um erro.
  3. **Props.** Declare `interface FooProps { … }` acima do componente, mantenha-a privada ao
     módulo (`export` só se outro módulo a importa) e escreva `function Foo({ a, b }: FooProps)`.
     Não use `React.FC`; não torne opcional uma prop que todo chamador passa. Filhos são
     `children?: ReactNode` (`import type { ReactNode } from 'react'`).
  4. **Eventos e refs.** Use os tipos do React: `React.ChangeEvent<HTMLInputElement>`,
     `React.KeyboardEvent<HTMLElement>`, `React.MouseEvent<HTMLButtonElement>`;
     `useRef<HTMLDivElement>(null)` para ref de DOM e `useState<Item[]>([])` sempre que o valor
     inicial sozinho inferiria `never[]` ou `null`. Listeners nativos (`addEventListener`) usam os
     tipos do DOM (`KeyboardEvent`, `FocusEvent`), não os do React.
  5. **JSON do servidor.** `r.json()` é `any`; os helpers de `client/src/api.ts` devolvem
     `Promise<T>` com `T = unknown` por padrão. Dê a `T` o formato que o chamador lê
     (`getJSON<Session[]>(…)`) em vez de fazer cast depois.
  6. **Catálogos de idioma.** `en/<domínio>.ts` é a fonte das chaves. `pt/` e `es/` são tipados como
     `Record<keyof typeof en, string>`: chave faltando ou sobrando vira erro de tipo antes mesmo do
     teste de paridade. O objeto em tempo de execução não muda.
  7. **Testes.** Um `*.test.ts` importa o módulo com a extensão real (`./foo.ts`) e roda
     nativamente com `node --test` (o Node remove os tipos). O Node não carrega `.tsx`/`.jsx`; por
     isso o teste de um componente o empacota antes com esbuild (veja `client/src/lib/i18n.test.ts`).
     Dublês de objetos do navegador (`fetch`, `FileReader`) levam um cast único, com comentário:
     `as unknown as typeof fetch`.
  8. **Confira os consumidores:** `npm run typecheck`, `node tests/run.mjs --list` (o teste
     renomeado aparece), `npm run build:client` (o Vite compila o `.ts`/`.tsx`) e os specs de
     fumaça de `client/e2e`. Scripts que varrem arquivos de código por extensão (como
     `client/src/a11yBudget.test.ts`) precisam cobrir `.jsx` e `.tsx`.
- **`strict` vale só para `.ts`.** O [`tsconfig.json`](../../tsconfig.json) liga `strict`,
  `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly` e
  `allowImportingTsExtensions`. O JavaScript restante não é checado (`checkJs: false`).
- **Só sintaxe apagável.** Nada de `enum`, `namespace` ou parameter properties: o Node roda o
  `.ts` em dev só removendo os tipos. Use uniões de literais (`'a' | 'b'`) ou objetos `as const`.
- **Importe com a extensão real.** Entre arquivos `.ts`, use `./bar.ts`; para um módulo ainda em
  JS, `./baz.js`. Tipos entram com `import type { … }` (exigido por `verbatimModuleSyntax`).
- **Índice pode ser `undefined`.** Com `noUncheckedIndexedAccess`, `arr[i]` e `obj[chave]` têm
  tipo `T | undefined`. Trate o caso; use `!` só quando o invariante estiver garantido ali
  (por exemplo, `i < arr.length`) e não mude o comportamento em tempo de execução ao converter.
- **Testes são `*.test.ts`.** O `tests/run.mjs` descobre `*.test.js`, `*.test.mjs`, `*.test.ts` e
  `*.test.mts`; o CI os roda no job de testes unitários, e o `tests/runner.test.mjs` falha se um
  `*.test.*` versionado não estiver na lista descoberta (teste que nunca roda passa para sempre).
  Os arquivos de teste passam pelo typecheck como qualquer `.ts`. Os `.test.js`/`.test.mjs`
  existentes ficam como estão até o módulo ser convertido.
- **Como roda:** em dev e nos testes, o Node ≥ 22.18 remove os tipos; no build, o esbuild
  (`server-dist/appkit.mjs`) e o Vite (`client/dist`) compilam o `.ts`. Nenhum `.js` é gerado no
  repositório.
- **Antes do PR:** `npm run typecheck` (`tsc --noEmit`) precisa sair com 0 erros, além de
  `npm test`, `npm run qa` e `npm run bundle`.

## Padrões de commit

Usamos [Conventional Commits](https://www.conventionalcommits.org/). O escopo é opcional
mas recomendado; a descrição pode ser em português.

<!-- i18n: code-translated en=c3a8a92f8237 -->
```
<tipo>(<escopo>): <descrição no imperativo>
```

Tipos usados no projeto: `feat`, `fix`, `docs`, `chore`, `perf`, `refactor`, `test`.

Exemplos reais do histórico:

```
feat(deck): Fase 3 — tweaks de IA melhores (região, prévia, recompor, histórico)
fix(blocks): documento com bloco de código vazava JSON cru no chat
perf: fluidez de streaming + TTFT
```

Mudanças relevantes para quem usa/deploya o app ganham um **fragmento de changelog**:
um arquivo `docs/release/upcoming_changes/<tarefa-ou-branch>.md` com as mesmas seções do
[notas de versão](../release/index.md) (`### Added`, `### Fixed`…). Não edite os arquivos
de notas direto: com vários PRs abertos, todos mexendo nas mesmas linhas, cada rebase
virava conflito. Os fragmentos são consolidados num novo `docs/release/<versão>-notes.md`
no release; veja
[`docs/release/upcoming_changes/README.md`](../release/upcoming_changes/README.md).

## Testes e QA

Tudo abaixo roda **offline, sem workspace**. A CI roda as mesmas checagens
([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)).

| Comando | O que cobre | Precisa de |
|---|---|---|
| `npm test` | Todos os `*.test.js`/`*.test.mjs`/`*.test.ts`/`*.test.mts` de `server`, `shared`, `scripts`, `tests` e `client/src` (unitários, isolamento entre dois usuários, rotas HTTP, fake do gateway) | Postgres local com pgvector para isolamento e rotas (`npm run local:up`); sem ele essas suítes são puladas e o resumo avisa |
| `npm run qa` | Checagens determinísticas de deck, planilha e UDF Python | nada |
| `npm run typecheck` | `tsc --noEmit`: os arquivos `.ts` com `strict` (ver [TypeScript](#typescript)) | nada |
| `npm run smoke` | O caminho real de um usuário contra uma URL (ver abaixo) | um servidor no ar |
| `npm run test:e2e` | Fluxos no navegador + régua de acessibilidade | Node ≥ 22.19 (exigência do Lighthouse), `npm run build:client` e `npx playwright install chromium` |

### Testes unitários e de rota

```bash
npm run local:up        # Postgres 17 + pgvector em 127.0.0.1:55432 (uma vez)
export PGPORT=55432     # obrigatório: os testes de banco não assumem porta padrão, então não acessam seu banco de dev por engano
npm test                # descobre e roda tudo; mostra arquivos, totais e pulados
node tests/run.mjs --list                                          # só lista os arquivos
node tests/run.mjs --fail-on-skip --expect server/isolation.test.js=19 --expect server/rls.test.js=16   # igual à CI: falha em qualquer skip, exceto os '[infra-skip:' (avisos)
```

Compile o client uma vez antes (`npm run build:client`): os testes de rota estática e de
cabeçalhos de segurança servem o `client/dist`, que o repositório não carrega, e sem ele são
pulados ou falham.

Use sempre `npm test` (ou `node tests/run.mjs`) e não `node --test` sem argumentos.
Sem lista de arquivos, o Node cai no glob padrão, que também casa com
`scripts/load-test.mjs` (`*-test.mjs`).

O `node tests/run.mjs` mata o filho `node --test` quando um watchdog expira, para que um arquivo travado não
consuma um job inteiro. O orçamento é de 60 minutos para uma execução local completa (a suíte leva cerca de
15 minutos numa máquina ociosa e mais de 30 numa ocupada) e `60 / n` minutos, nunca menos de 15, para
`--shard i/n` (o CI usa 4 shards, ou seja, 15). Defina `TEST_RUN_TIMEOUT_MS` (um número positivo de
milissegundos) para sobrescrevê-lo. Um timeout não prova que houve travamento: o runner informa em qual arquivo
estava, e um arquivo que roda sozinho até o fim está apenas lento.

Os testes de rota (`tests/routes.test.mjs`) sobem o `app` real numa porta efêmera
(`LOCAL_DEV_MODE=1`), com o fake do gateway e dois usuários
`*.test.invalid`. As linhas criadas são apagadas no fim.

### Fake do AI Gateway

`scripts/fake-gateway.mjs` responde no formato que o `server/llm.ts` lê: streaming com
`delta.content`, `reasoning_content`, `tool_calls` indexados, `usage` e `[DONE]`; não streaming
com `message.content`; embeddings de 1024 dimensões; listagem de endpoints. O comportamento
vem da última mensagem do usuário: pedir um documento gera um bloco `document`, `[fake:tool]`
gera uma chamada de tool e `[fake:error]` gera um HTTP 503.

```bash
npm run fake-gateway -- --port 8787
DATABRICKS_HOST=http://127.0.0.1:8787 npm run dev:server:local   # o app inteiro sem workspace
```

Os formatos estão fixados em `tests/fixtures/gateway-shapes.live.json`, uma gravação de um
gateway real que guarda só caminhos de chave e tipos. Para regravar quando o gateway mudar
(6 chamadas pequenas a modelos baratos; o token nunca é impresso):

```bash
DATABRICKS_HOST=https://<workspace> \
DATABRICKS_TOKEN="$(databricks auth token -p <PROFILE> -o json | jq -r .access_token)" \
node tests/live/record-gateway-shapes.mjs
```

### Smoke local

O mesmo script do pós-deploy, contra o servidor local e o fake:

```bash
npm run fake-gateway -- --port 8787 &
LOCAL_DEV_MODE=1 DATABRICKS_HOST=http://127.0.0.1:8787 PGHOST=127.0.0.1 PGPORT=55432 \
  PGUSER=ai_prism PGPASSWORD=ai_prism PGDATABASE=ai_prism PGSSLMODE=disable node server/appkit.ts &
APP_URL=http://127.0.0.1:8000 SMOKE_SKIP_ARTIFACT=0 npm run smoke
```

### E2E e acessibilidade (`client/e2e/`)

O navegador roda o **client compilado** (`client/dist`) atrás de
`client/e2e/fixture-server.mjs`. Esse servidor responde `/api/*` com fixtures gravadas
(`client/e2e/fixtures/api.json`), sem backend, banco ou gateway.

```bash
npm run build:client
npx playwright install chromium
npm run test:e2e                         # fluxos + régua de acessibilidade
E2E_STRICT=1 npm run test:e2e            # também falha em qualquer violação serious/critical
```

- `flows.spec.mjs`: resposta em streaming (o shim de `fetch` alimenta `/api/chat` com
  eventos SSE reais), HTTP 500 no envio, Configurações, Slides Studio, histórico no
  mobile, e nenhuma requisição sem fixture.
- `a11y.spec.mjs`: axe em boas-vindas, chat, Configurações e Slides Studio, nos temas
  escuro e claro, a 1440 e 390 px (16 execuções). Também mede alvos de toque < 24 px,
  elementos interativos sem nome, Lighthouse (acessibilidade) em boas-vindas, chat e
  histórico, e os estilos avulsos de `client/src` (`token-audit.mjs`).
- **Régua de regressão:** `client/e2e/baseline.json` guarda os números por sistema
  operacional, e o job falha se qualquer contagem subir ou alguma nota do Lighthouse cair.
  Ao melhorar, grave a nova régua com `E2E_UPDATE_BASELINE=1 npm run test:e2e` e commite
  o `baseline.json`.
- Relatório: `client/e2e/.output/a11y-report.json` e `client/e2e/.output/report/`
  (na CI, o artefato `e2e-report`).

Quando uma tela passar a chamar um endpoint novo, o teste de cobertura de fixtures
falha. Regrave as fixtures contra um servidor local com dados semeados:

```bash
npm run local:up
npm run fake-gateway -- --port 8787 &
# servidor local com DATABRICKS_HOST=http://127.0.0.1:8787 e
# DATABRICKS_USER_EMAIL=e2e-user@example.com APP_OWNER_EMAIL=e2e-user@example.com
DATABRICKS_USER_EMAIL=e2e-user@example.com npm run local:seed
IDS=$(node client/e2e/record/seed-rich.mjs)
APP_URL=http://127.0.0.1:8000 IDS="$IDS" node client/e2e/record/record-fixtures.mjs
```

O gravador recusa salvar fixtures que contenham tokens, hosts de workspace ou e-mails
`@databricks.com`.

Rode o QA antes de abrir um PR que toque em geração de deck/planilha/documento. Para
mudanças de UI, rode `npm run test:e2e`. Valide contra um workspace real via
`bundle deploy` quando fizer sentido.

## Abrindo um Pull Request

- Preencha o [template de PR](../../.github/pull_request_template.md).
- Descreva **o quê** e **por quê**, não só o *como*.
- Liste como testou (QA, dev local, deploy num workspace).
- PRs pequenos e focados são revisados mais rápido.
- O [CI](../../.github/workflows/ci.yml) precisa estar verde, com pelo menos uma aprovação
  antes do merge. Ele roda `npm test` (sem skips inesperados: um skip cujo motivo começa com `[infra-skip:` é só um aviso; isolamento 19/19, RLS 16/16), `npm run qa`,
  o build (`npm run bundle`, depois o teste de boot e a guarda de privacidade sobre o que ele gravou), o smoke
  contra o fake do gateway, `npm audit` (só
  relatório), o job E2E + acessibilidade e o typecheck.
- O workflow [Lakebase branch](../../.github/workflows/lakebase-branch.yml) roda as migrações
  (up, down até 0, up) e as suítes de isolamento + RLS contra uma branch Lakebase efêmera. Ele é
  pulado com um aviso, e continua verde, quando os secrets `LAKEBASE_CI_*` não existem (forks,
  repositórios sem service principal de CI). Veja
  [operations.md](operations.md#ci-branch-lakebase-efêmera).
- O CI também exige um fragmento em `docs/release/upcoming_changes/` (ou uma edição de um `docs/release/<versão>-notes.md`).
  Se a mudança não for relevante para quem usa/deploya (docs, chore, ajustes de CI),
  aplique a label `skip-changelog` no PR para dispensar essa checagem.

## Reportando bugs e sugerindo features

Use os templates de issue em `.github/ISSUE_TEMPLATE/`. Para bugs, inclua passos de
reprodução, comportamento esperado vs. obtido e o ambiente (cloud, versão do CLI, modelo).

## Segurança

**Não** abra issues públicas para vulnerabilidades. Siga a [política de segurança](SECURITY.md).
