<!-- i18n: source=docs/operations.md source-hash=7474b18e29979ff974be5f05bafa035618ce223a status=current -->
# Operação do AI Prism

[English](../operations.md) · **Português (Brasil)** · [Español](../es/operations.md)

Este documento cobre o que é preciso para manter uma instalação do AI Prism em
funcionamento: como saber se ela está saudável, onde estão os logs, o que monitorar,
os SLOs propostos, e o runbook de deploy, rollback e diagnóstico.

Os nomes de recursos são os do `databricks.yml` (app `ai-prism`, Lakebase
`ai-prism`, warehouse `ai-prism`, job `ai-prism-auto-config`). Os comandos usam
`<PROFILE>` para o profile da CLI do workspace de destino; nada aqui depende de um
host fixo.

- Modelo de ameaças e controles: [security-threat-model.md](../security-threat-model.md)
- Performance e carga: [performance.md](../performance.md)
- Governança de várias instalações: [fleet-governance.md](../fleet-governance.md)

---

## 1. Saúde

`GET /api/health` diz se este processo e o banco dele respondem:

| Resposta | Corpo | Quando |
|---|---|---|
| `200` | `{"status":"ok","db":"ok","version":"2.0.0","commit":null,"uptime_s":123}` | O `SELECT 1` no Lakebase respondeu em até 2 s |
| `503` | `{"status":"degraded"}` | A consulta falhou ou não respondeu em 2 s; o motivo está no log (`health: database check failed: …`) |

```bash
# como o smoke faz: token OAuth de usuário para a URL do app
curl -sS -i -H "Authorization: Bearer $DATABRICKS_TOKEN" -H "x-request-id: probe-1" <APP_URL>/api/health
```

- Fica atrás da mesma autenticação de toda rota `/api` (o proxy do Apps fornece a identidade)
  e consulta com a identidade de quem chama, pelo pool compartilhado, como qualquer outra query.
- Nunca segura uma conexão: o próprio Postgres aborta a consulta em 2 s (`SET LOCAL
  statement_timeout`, então a conexão do pool volta livre e sem nenhuma configuração), a resposta sai em 2 s não importa o
  que o pool faça, e no máximo uma verificação roda por vez em cada processo (probes que chegam
  nesse meio-tempo esperam a mesma verificação).
- `version` é gravada no bundle do servidor no build (vale mesmo sem `package.json` ao lado de
  `server-dist/`); o app também a registra no log ao subir (`AI Prism version <x.y.z>`).
- `commit` vem da variável de ambiente `AI_PRISM_COMMIT` quando o deploy a define; senão é
  `null`.
- O `GET /health` do próprio AppKit (sem `/api`) só diz que o processo está no ar; ele também
  traz `x-request-id`.
- Um probe saudável não vai para o log; um 503 vai.

Outros sinais:

| Sinal | Como | O que prova | O que não prova |
|---|---|---|---|
| SPA | `GET <APP_URL>/` sem redirect | Processo no ar e `client/dist` presente | Banco, gateway |
| Identidade | `GET <APP_URL>/api/me` autenticado | Processo, proxy e token aceitos | Banco: `/api/me` degrada para "não admin" quando o banco falha |
| Persistência | `npm run smoke` (passo "persistência") | Escrita e leitura no Lakebase | Latência real sob carga |

O smoke completo (`npm run smoke`, com `APP_URL` e `DATABRICKS_TOKEN`) é o teste de
saúde que importa depois de um deploy. Ele cria uma sessão de teste, faz um turno real,
lê as mensagens de volta, gera um documento e apaga a sessão. Veja
[§6.1](#61-deploy) para a ordem.

---

## 2. Logs

```bash
# últimas linhas do app
databricks apps logs ai-prism -p <PROFILE>

# o comando também aceita --help para filtros; confira a versão da CLI instalada
databricks apps logs --help
```

Cada linha do servidor é um objeto JSON com exatamente estes campos (`null` quando o campo
não se aplica):

| Campo | Conteúdo |
|---|---|
| `ts` | Timestamp ISO-8601 |
| `level` | `debug`, `info`, `warn` ou `error` (`warn` e `error` vão para o stderr) |
| `request_id` | O id da requisição, também devolvido no cabeçalho de resposta `x-request-id`. Um `x-request-id` recebido (letras, dígitos, `.`, `_`, `:`, `-`, até 128 caracteres) é mantido; senão o servidor gera um UUID |
| `user_hash` | Os 12 primeiros caracteres hex do SHA-256 do e-mail do usuário em minúsculas: agrupa as linhas de um usuário sem o endereço |
| `route` | Método e padrão da rota (`POST /api/sessions/:id/compact`); nunca a query string |
| `status` | Status HTTP, na linha de acesso |
| `duration_ms` | Duração da requisição, na linha de acesso |
| `msg` | A mensagem; um erro vem depois de `: ` |

Cada requisição `/api` escreve uma linha de acesso (`"msg":"request"`) quando a resposta
termina, e qualquer 5xx fora de `/api` também. Linhas escritas durante uma requisição (um aviso
no meio de um turno) levam o `request_id` dela, então todas as linhas de uma requisição podem
ser reunidas; quem relata um problema pode informar o `x-request-id` da resposta que falhou.

O que nunca chega ao log: só os campos acima são escritos, então nenhum prompt, resposta, corpo
de requisição ou argumento de tool; e-mails viram `[email]`, bearer tokens, tokens de acesso
pessoal e JWTs viram `[token]`, e comandos SQL viram `[sql]` (garantido por
`server/log.test.ts`). Uma mensagem tem no máximo 1000 caracteres.

Mensagens que valem alerta manual (o início de `msg`, texto exato):

| Mensagem (início) | Significado | Ação |
|---|---|---|
| `AI Prism listening on :<porta>` | Processo subiu | Confirmar após cada deploy/restart |
| `identity-binding: could not verify the forwarded token, allowing a read-only request (…)` | O workspace não respondeu ao `SCIM /Me` (timeout, 5xx, escopo); a requisição passou sem o vínculo e-mail ↔ token. No máximo 1 linha/min | Frequente: checar o workspace e o escopo `iam.current-user:read` do token OBO |
| `identity-binding: could not verify the forwarded token, refusing a mutating request with 503 identity_unverified (…)` | A mesma queda acima, em um POST/PUT/PATCH/DELETE: a requisição foi recusada (S-01). Rotas de admin também são recusadas, sem esta linha (a leitura passa primeiro e o `requireAdmin` a recusa). No máximo 1 linha por minuto | Verifique o workspace e o escopo `iam.current-user:read`; veja a nota do operador abaixo |
| `identity-binding: identity_mismatch: … (IDENTITY_BINDING=warn, allowed)` / `identity-binding: invalid_token: …` | Modo `warn`: a divergência foi registrada e a requisição passou | Diagnóstico do rollback; corrigir a causa e voltar para `enforce` ([SECURITY.md](SECURITY.md#vínculo-entre-e-mail-e-token-serveridentitybindingts)) |
| `identity-binding: rejected a request: identity_mismatch` / `invalid_token` | Uma requisição chegou com e-mail que não é do dono do token, ou com token recusado pelo workspace, e recebeu 401 | Ver [§6.5](#65-tokens-e-lakebase); repetido sem explicação é sinal de tentativa de personificação |
| `unhandled error on <MÉTODO> <rota> -> <status>:` | Erro que nenhuma rota tratou (JSON malformado, upload grande, exceção); o cliente recebeu JSON genérico | Ler o detalhe na própria linha |
| `lakebase: service-principal login unavailable, using per-user identity:` | Login do SP falhou; o app usou a identidade do usuário | Ver [§6.5](#65-tokens-e-lakebase) |
| `lakebase: permission denied for the service principal (…); identity unchanged` | Falta um privilégio ao SP: os grants dele não foram aplicados ou estão velhos | Rodar `node scripts/migrate.mjs grants --role <SP>` como dono das tabelas ([§6.4](#64-migrações-do-banco)) |
| `migrations: 0002 schema_ai_prism deferred … ownership not normalized` | O hand-off de dono não rodou antes de publicar o código novo; o app segue no `public` | Rodar o job de auto-config (ou `migrate.mjs prepare`) e depois `migrate.mjs grants` ([§6.4](#64-migrações-do-banco)) |
| `lakebase SP pool: idle client error (dropped):` | Conexão ociosa caiu (normal após suspensão) | Só investigar se for frequente |
| `embedding update failed:` / `message embedding index failed:` / `title/session update failed:` | Pós-processamento do turno falhou (não impede a resposta) | Frequente indica problema no gateway de embedding |
| `transcrição falhou (…)` / `análise de planilha falhou (…)` / `ingestão de pptx falhou (…)` | Falha em anexo específico | Ver a mensagem para o motivo |
| `history retrieval failed:` | Recuperação do histórico (pgvector) falhou | Checar a extensão `vector` e o índice |
| `python tool setup failed, continuing without it:` | UDF Python indisponível (warehouse, grant ou escopo `sql`) | Ver [§6.5](#65-tokens-e-lakebase) |
| `migrations: applied <NNNN> <nome>` / `migrations: recorded 0001 baseline for an existing 1.x schema (no DDL run)` | Migração aplicada no boot / banco 1.x registrado como versão 1 | Esperado uma vez por migração nova. Ver [§6.4](#64-migrações-do-banco) |
| `migrations: existing 1.x schema is incomplete (missing N: …)` | Banco 1.x sem algum item do baseline (tabela, coluna, índice ou constraint); o `0001` idempotente roda em vez de só registrar | Nenhuma, se não vier a linha abaixo |
| `migrations: after 0001 baseline the schema still differs from the baseline (…)` | Divergência que o `0001` não corrige (ex.: constraint apagada à mão); o app segue | Corrigir à mão ou restaurar backup ([§6.4](#64-migrações-do-banco)) |
| `migrations: the database has versions this code does not know (…)` | O banco foi migrado por uma release mais nova (ex.: depois de um rollback de código) | Esperado no rollback; ver [§6.2](#62-rollback) |
| `migrations: no privilege to record the schema version (42501: …)` | A identidade do app não pode criar ou gravar `schema_migrations`; o schema 1.x está completo e o app segue | Rodar `scripts/migrate.mjs up` como dono das tabelas ([§6.4](#64-migrações-do-banco)) |
| `migrations: applied file changed: …` `[MIGRATION_CHECKSUM]` | Um arquivo de migração já aplicado foi editado; o app não sobe | Restaurar o arquivo lançado ([§6.4](#64-migrações-do-banco)) |
| `limpeza de imagens da sessão falhou:` | Arquivo do Volume não foi apagado | Limpeza manual, se persistir |

**Nota do operador, queda do SCIM (S-01):** no modo `enforce`, enquanto o workspace não responde ao `SCIM /Me`, as pessoas ainda abrem e leem seus chats, mas tudo que altera dados falha com uma mensagem que pode ser repetida ("Não foi possível verificar sua identidade agora…", HTTP 503 `identity_unverified`, `Retry-After: 30`): enviar mensagem, criar ou editar, conectar um provedor A2A ou uma concessão de agendamento e toda tela de admin. A sessão continua ativa e se recupera sozinha cerca de 30 s depois que o workspace responde (a resposta não verificada fica em cache por 30 s). Uma resposta que já está em streaming não é interrompida. Nada a fazer no app: corrija o workspace ou o escopo OBO. `IDENTITY_BINDING=warn` é o rollback de emergência e restaura o liberar-e-avisar para tudo.

*Consultas de exemplo:* com a saída de `apps logs` num arquivo local (cada linha JSON pode
vir com um prefixo do coletor de logs, daí o `grep -o`):

```bash
# salvar o log
databricks apps logs ai-prism -p <PROFILE> > app.log

# todas as linhas de uma requisição
grep -o '{"ts".*}' app.log | jq -c 'select(.request_id == "<REQUEST_ID>")'

# erros do servidor com rota e duração
grep -o '{"ts".*}' app.log | jq -r 'select(.status >= 500) | [.ts, .route, .status, .duration_ms, .msg] | @tsv'

# requisições por rota
grep -o '{"ts".*}' app.log | jq -r 'select(.msg == "request") | .route' | sort | uniq -c | sort -rn
```

Não há agregação no servidor; para contagens ao longo do tempo, use as tabelas de telemetria
([§3](#3-telemetria-opentelemetry)).

---

## 3. Telemetria OpenTelemetry

O servidor cria três tipos de span com a API do OpenTelemetry:

| Span | Atributo | Significado |
|---|---|---|
| `llm.call` | `gen_ai.request.model` | Serving endpoint chamado |
| `llm.call` | `gen_ai.usage.input_tokens` | Tokens de prompt (incluindo os de cache), como o gateway informou |
| `llm.call` | `gen_ai.usage.output_tokens` | Tokens de saída, contados como no ledger de custos: o maior entre `completion_tokens` e `total_tokens − prompt_tokens` |
| `llm.call` | `cost_usd` | Custo precificado da chamada (o preço do ledger); ausente fora de uma requisição de usuário |
| `llm.call` | `status` | `ok` ou `error` |
| `tool.call` | `tool.name` | Nome da função que o modelo chamou (`execute_python`, `ask_genie_one`, uma função UC, uma tool MCP) |
| `tool.call` | `tool.kind` | `python`, `genie`, `genie-one`, `vector-search`, `uc`, `mcp-external`, `image-gen`, … |
| `tool.call` | `duration_ms` | Duração da chamada da tool |
| `tool.call` | `status` | `ok` ou `error` (também `error` quando a tool respondeu com um texto `ERROR:`) |
| `chat.turn` | `route` | `/api/chat`, `/api/sessions/:id/continue` ou `/api/sessions/:id/messages/:messageId/regenerate` |
| `chat.turn` | `request_id` | O `x-request-id` da resposta, também nas linhas de log e no evento SSE `meta` |
| `chat.turn` | `session.id` | Id da sessão de chat (vazio quando a requisição foi recusada antes de haver um) |
| `chat.turn` | `model` | Modelo que o usuário escolheu para o turno |
| `chat.turn` | `caps` | Capacidades ativadas no turno, separadas por vírgula (`deck`, `document`, `image`, …) |
| `chat.turn` | `status` | `ok`, `error`, `cancelled` (o cliente saiu; nada foi gravado) ou `rejected` (4xx antes do streaming, como `409 turn_in_flight`) |
| `chat.turn` | `saved` | Só em `cancelled`: `false` quando nada foi gravado (a regra), `true` quando o cliente saiu com a resposta já sendo gravada, então ela foi gravada inteira |
| Span HTTP de servidor | `http.status_code`, `http.method`, `http.target` | Um span por requisição, chamado `<MÉTODO> <rota>` (`kind = SPAN_KIND_SERVER`); vem do AppKit, não do AI Prism. O trace de um turno começa aqui: `POST /api/chat` é o pai de `chat.turn` |

Cada rodada de chat, título, classificação de intenção, embedding e geração de imagem gera um
`llm.call`; cada invocação de tool gera um `tool.call`. Os atributos nunca levam texto de
prompt, argumentos de tool, e-mails ou SQL. Cada rota de turno gera um `chat.turn`, pai de
todo `llm.call` e `tool.call` daquele turno, então um trace é um turno.

**Exportação.** Os spans só são exportados quando `OTEL_EXPORTER_OTLP_ENDPOINT` está definida: o AppKit então
registra o exportador OTLP. Sem ela, os spans são no-ops:
nada é exportado e nada falha. O Databricks Apps define a variável quando a telemetria do app está
ligada (Beta, só em regiões suportadas; as tabelas devem ser Delta gerenciadas na região do
workspace). Verificado num workspace real: após um redeploy, os spans chegam a
`otel_spans` cerca de um minuto depois da requisição (o protocolo `grpc` anunciado pelo runtime não é problema).

Use o script, não um comando escrito à mão. `databricks apps update --json` **substitui o spec
inteiro do app**: enviar só `telemetry_export_destinations` apagaria os recursos do app
(warehouse, Lakebase) e seus escopos de API do usuário. O script lê o app antes e mescla.

```bash
# crie o schema uma vez; o service principal do app precisa de USE CATALOG no catálogo e
# USE SCHEMA + CREATE TABLE + SELECT + MODIFY no schema (a plataforma cria as tabelas)
scripts/telemetry/enable.sh --profile <PROFILE> --app <APP_NAME> --catalog <catalog> --schema <schema> --dry-run   # só imprime
scripts/telemetry/enable.sh --profile <PROFILE> --app <APP_NAME> --catalog <catalog> --schema <schema>
# depois faça redeploy do app (§6.1): a variável é lida na partida
```

O script exige `--profile` e `--app` explícitos, aceita só identificadores simples, não imprime
segredo e **recusa o app chamado `ai-prism`**: altere o app em produção à mão com o mesmo payload
(`{"telemetry_export_destinations":[{"unity_catalog":{"logs_table":"<c>.<s>.otel_logs","metrics_table":"<c>.<s>.otel_metrics","traces_table":"<c>.<s>.otel_spans"}}]}`),
depois de ler o spec atual para não perder mais nada. Onde a região não é suportada,
`OTEL_EXPORTER_OTLP_ENDPOINT` pode apontar para um coletor seu.

**Dashboard.** `dashboards/ai-telemetry.lvdash.json` ("AI Prism — Telemetry") é **gerado**
por `dashboards/build.py` para um `catalog.schema` (um arquivo Lakeview não aceita variável
do bundle). Edite o gerador, nunca o JSON; `python3 dashboards/build.py --check` falha quando
o arquivo em disco está velho. O arquivo versionado aponta para `ai_prism.telemetry`, os padrões das
variáveis do bundle `telemetry_catalog` e `telemetry_schema`; para outro schema rode
`python3 dashboards/build.py --catalog <catalog> --schema <schema>` antes do `bundle deploy`.
Aba **Telemetria**: requisições, 5xx, turnos e chamadas ao gateway, requisições por dia por classe de status,
turnos por dia por desfecho, e tabelas de rotas (p95), modelos (chamadas, erros, tokens, custo, p95)
e ferramentas. Aba **Falhas e trace**: as falhas dos últimos 7 dias com o `trace_id`, e um
filtro que mostra todos os spans de um trace.

**Consulta.** `attributes` é `VARIANT`; confira as colunas com
`DESCRIBE TABLE <catalog>.<schema>.otel_spans` antes da primeira consulta. As chamadas de
gateway e de tool mais lentas das últimas 24 horas:

```sql
SELECT
  time,
  trace_id,
  name,
  attributes:['gen_ai.request.model']::string AS model,
  attributes:['gen_ai.usage.input_tokens']::bigint AS input_tokens,
  attributes:['gen_ai.usage.output_tokens']::bigint AS output_tokens,
  attributes:['cost_usd']::double AS cost_usd,
  attributes:['tool.name']::string AS tool,
  attributes:['status']::string AS status,
  (end_time_unix_nano - start_time_unix_nano) / 1e6 AS duration_ms
FROM <catalog>.<schema>.otel_spans
WHERE service_name = 'ai-prism'
  AND name IN ('llm.call', 'tool.call')
  AND time >= current_timestamp() - INTERVAL 24 HOURS
ORDER BY duration_ms DESC
LIMIT 50
```

`service_name` é o nome do app. A retenção é a da tabela Delta (o app não define nenhuma).

---

## 4. O que monitorar

| Sinal | Fonte hoje | Limite de atenção | Ação |
|---|---|---|---|
| Disponibilidade (`/api/health` com 200 e `db: ok`, `/` e `/api/me` com 2xx) | Smoke e teste de carga; `GET /api/health` (autenticado; responde `{ status, db, version, commit, uptime_s }`, 503 `degraded` quando o banco não responde em 2 s) | Qualquer falha em 5 min | Ver [§6.6](#66-processo-travado-ou-sem-resposta) |
| Erros 5xx no app | Logs (`apps logs`) | Ver SLO S1 | Diagnóstico de [§6.7](#67-diagnosticar-um-turno-lento) |
| Latência de API | Teste de carga (`npm run loadtest`) | Ver SLO S2 | Medir no mesmo ambiente |
| Turno de chat (TTFT e conclusão) | Smoke e teste de carga; SSE do cliente | Ver SLO S3 e S4 | [§6.7](#67-diagnosticar-um-turno-lento) |
| Custo por dia e por modelo | Dashboard de custos (`ai-costs`) | Limite definido pelo operador (ver alerta A5) | Revisar usuário e endpoint |
| Volume, usuários ativos e tokens | Dashboard de operação (`ai-ops`) | Sem limite fixo | Acompanhar tendência |
| Latência do gateway | `system.ai_gateway.usage` (dashboard `ai-ops`) | Ver SLO S3 | Com atraso de ingestão |
| CPU, memória e conexões do Lakebase | Console do Lakebase | Ver alerta A4 | Dimensionar CU |
| Consumo do SQL Warehouse | Console do warehouse | Auto-stop de 10 min | Confirmar que desliga |
| Mudanças de admin e execuções de retenção | `GET /api/admin/audit` (só admins) | Qualquer ação de admin que ninguém saiba explicar; uma linha `retention.sweep` ausente por mais de um dia com `retentionDays` ligada | [§6.8](#68-retenção-instruções-da-organização-e-trilha-de-auditoria-de-admin) |
| Avisos de boot | Logs (`apps logs`): `APP_AUDIT_HASH_KEY is not set`, `the database has versions this code does not know`, `migrations: no privilege to record the schema version` | Qualquer um deles após um deploy | [§6.4](#64-migrações-do-banco), [§6.10](#610-papéis-e-segurança-em-nível-de-linha-rls) |

**Limitação:** sem telemetria ([§3](#3-telemetria-opentelemetry)) não há métrica de erro por
rota nem percentil de latência do servidor; esses números saem só do teste de carga, que mede
do lado do cliente. Com a telemetria ligada, o dashboard `ai-telemetry` mostra os dois
(5xx e p95 por rota, erros por modelo e ferramenta) e os alertas A2 e A7 os vigiam.

---

## 5. SLOs e alertas

Os números abaixo são **propostas**. Eles devem ser validados com
`npm run loadtest` no ambiente real antes de virar compromisso. Medição: as fontes de §4.

### 5.1 SLOs propostos

| ID | SLO | Alvo | Janela | Medição hoje |
|---|---|---|---|---|
| S1 | Disponibilidade da API (`/api/me` responde 2xx) | ≥ 99,5% | 30 dias, excluindo janelas de deploy anunciadas | Teste de carga periódico; logs |
| S2 | Latência de leitura (`/api/me`, `/api/models`, `/api/sessions`) | p95 ≤ 800 ms com o app aquecido, em 20 usuários virtuais | Por teste de carga | `npm run loadtest` |
| S3 | Primeiro token do turno (evento `meta` até o primeiro `token`) | p95 ≤ 4 s, modelo rápido, sem cold start do Lakebase | Por teste de carga | Smoke e `loadtest --chat` |
| S4 | Turno concluído sem evento `error` | ≥ 98% | 7 dias | Spans `chat.turn` com `status = error` (dashboard `ai-telemetry`, alerta A7) com a telemetria ligada; senão `loadtest --chat` |
| S5 | Primeira requisição após suspensão do Lakebase | ≤ 15 s | Por ocorrência | Logs e teste manual (o `connectionTimeoutMillis` do pool é 15 s, `server/db/pool.ts`) |
| S6 | Smoke pós-deploy | 100% verde antes de liberar o tráfego | Por deploy | `npm run smoke`; o mesmo script roda em todo PR na CI ([§5.3](#53-smoke-na-ci)) |

### 5.2 Regras de alerta propostas

| ID | Condição | Janela | Severidade | Ação |
|---|---|---|---|---|
| A1 | Smoke pós-deploy falha (S6) | Imediata | Crítica | Rollback ([§6.2](#62-rollback)) |
| A2 | Mais de 5% de respostas 5xx ou erro de login (302 ou 401) em `/api/*` (ao menos 5 requisições) | 10 min | Alta | Trace da requisição que falhou (abaixo); token e Lakebase ([§6.5](#65-tokens-e-lakebase)) |
| A3 | Sequência de `lakebase: service-principal login unavailable` nos logs | 10 min | Alta | Ver [§6.5](#65-tokens-e-lakebase) |
| A4 | Lakebase no teto de 16 CU por mais de 15 min | 15 min | Média | Revisar carga; avaliar teto maior |
| A5 | Custo diário (`usd` em `ai-costs`) acima de 2× a média móvel de 7 dias | Diário | Média | Revisar usuário e endpoint no dashboard |
| A6 | Usuário com volume de chamadas acima do esperado (dashboard `ai-ops`, aba por usuário) | Diário | Média | Conferir o caso; pode ser abuso (G4) |
| A7 | Mais de 10% dos spans `chat.turn` terminam em `error` (ao menos 5 turnos) | 30 min | Alta | Trace do turno que falhou (abaixo); SLO S4 |

**Como executar hoje:** A1 é do script de deploy (o smoke falha = deploy falha). A5 e A6
são consultas de alerta no Databricks SQL sobre os datasets dos dashboards. **A2 e A7 são alertas SQL
sobre as tabelas de telemetria**, declarados no `databricks.yml` (`alerts.ai_prism_a2_http_errors`,
`alerts.ai_prism_a7_turn_errors`) com as tabelas vindas das variáveis `telemetry_catalog` e
`telemetry_schema`. Nascem **pausados** (`telemetry_alerts_pause=PAUSED`): as consultas leem
`otel_spans`, que só existe depois de ligar a telemetria ([§3](#3-telemetria-opentelemetry)).
Quando existir, faça o deploy com `--var telemetry_alerts_pause=UNPAUSED` (e seu catálogo e schema) e adicione
assinantes a cada alerta no workspace. Cada alerta devolve `error_pct` (a coluna avaliada)
e `last_failing_trace_id`. A3 ainda depende da leitura dos logs.

**Do alerta ao trace em três cliques.**

1. Abra o alerta pela notificação: a linha de resultado mostra `error_pct` e `last_failing_trace_id`.
2. Abra o dashboard de telemetria pelo link na descrição do alerta, aba **Falhas e trace**.
3. Escolha esse trace id no filtro **Trace id**: a tabela lista todos os spans do turno
   (`POST /api/...` → `chat.turn` → `llm.call` / `tool.call`) com desfecho e duração. O passo
   que falhou é o que tem `error` ou 5xx.

Sem o dashboard, o mesmo trace em SQL: `SELECT time, name, attributes:['status']::string AS status,
(end_time_unix_nano - start_time_unix_nano) / 1e6 AS duration_ms FROM <catalog>.<schema>.otel_spans
WHERE trace_id = '<id>' ORDER BY time`. O `request_id` do turno (linhas de log, `meta` do SSE) é um
atributo do span `chat.turn`.

### 5.3 Smoke na CI

O `scripts/smoke.mjs` do pós-deploy (S6) também roda em todo PR e em todo push para
`main`, no job `Build & QA`. Assim, uma quebra no caminho do usuário aparece antes do
merge, e não só depois do deploy. O passo:

1. sobe `scripts/fake-gateway.mjs` em `127.0.0.1:8787`. É um AI Gateway falso cujos
   formatos (streaming, `tool_calls`, `usage`, embeddings) estão fixados numa gravação de
   um gateway real (`tests/fixtures/gateway-shapes.live.json`);
2. sobe `node server/appkit.ts` com `LOCAL_DEV_MODE=1`, `DATABRICKS_HOST` apontando para o
   fake e o Postgres com pgvector do serviço da CI;
3. roda `npm run smoke` com `SMOKE_SKIP_ARTIFACT=0` e `SMOKE_EXPECT_EMAIL`: SPA, identidade,
   modelos, turno de chat com SSE, persistência, listagem, artefato (o fake responde ao
   pedido de documento com um bloco `document`, que o servidor salva) e limpeza;
4. se algo falha, imprime os logs do servidor e do fake no próprio job.

O que esse smoke **não** prova: autenticação do proxy do Apps, Lakebase real, modelos e
latência reais. Esses pontos continuam com o smoke pós-deploy contra a URL do App
([§6.1](#61-deploy)). Para reproduzir localmente, veja "Smoke local" em
[CONTRIBUTING.md](CONTRIBUTING.md#smoke-local).

### 5.4 Ciclo rápido de iteração: a execução da CI é o gate

Quem implementa roda **testes focados localmente** (o arquivo ou a pasta que mexeu, mais
`npm run typecheck`); não roda a suíte node inteira nem o Playwright inteiro na própria
máquina. **O gate é a execução da CI no head exato do PR.** A CI roda em pull requests para
`main` e para a branch de integração `dev`; um novo push cancela a execução
anterior.

| Job | O que faz |
| --- | --- |
| `Unit tests (G-unit, G-iso) i/4` | a suíte node dividida em 4 shards (`node tests/run.mjs --shard i/4`: partição determinística por tamanho de arquivo, cada arquivo em exatamente um shard), cada um com seu próprio serviço Postgres; `--fail-on-skip` e cada contagem de `--expect` valem no shard que roda o arquivo |
| `Build & QA` | i18n dos docs, `npm run qa`, bundle, boot, smoke, auditoria só de relatório |
| `E2E + accessibility (G-e2e) i/4` | Playwright dividido em 4 shards (`--shard=i/4`, arquivos inteiros; a barra de regressão de a11y fica em um só shard) |
| `Typecheck`, `Changelog`, `databricks bundle validate` | como antes; o job do bundle é pulado (não falha) sem credenciais de workspace |
| `CI gate` | o único check obrigatório: verde só quando todos os jobs acima passaram (os jobs de changelog e de bundle podem ser pulados) |

Para reproduzir um shard localmente: `node tests/run.mjs --shard 2/4 ...` (precisa de um
Postgres e de `PGPORT`, como a execução completa).

### CI (branch Lakebase efêmera)

O workflow [`Lakebase branch`](../../.github/workflows/lakebase-branch.yml) (separado do
`ci.yml`) prova, contra um Lakebase **real** (Postgres 17, `databricks_auth`), o que o Postgres
descartável do job principal não prova: as migrações sobem, descem até 0 e sobem de novo, e as
suítes de isolamento e de RLS passam. Roda em PRs que tocam migrações, `server/db*` ou o script, e
sob demanda. Quem faz o trabalho é o [`scripts/ci/lakebase-branch.sh`](../../scripts/ci/lakebase-branch.sh):

1. cria a branch `w3-1-<run>` a partir de `production` com TTL de 4 h (a rede de segurança se o job
   morrer). `production` é só a origem da cópia; nunca recebe escrita nem é apagada;
2. cria um **banco novo** `ai_prism_ci` e a role `ai_prism_app` (`NOSUPERUSER`, `NOBYPASSRLS`) nele.
   As tabelas copiadas da produção pertencem ao service principal do app em produção e não podem
   ser assumidas, então nada delas é usado;
3. roda `migrate.mjs up` e depois o guarda de role: imprime `current_user`, `rolsuper` e
   `rolbypassrls` da role com que as suítes rodam e **reprova o job** se qualquer flag for
   verdadeira. A identidade que faz o deploy e o `databricks_superuser` têm `rolbypassrls = t`, e
   uma suíte de RLS rodada com essa role passa sem testar nada;
4. roda `server/isolation.test.js` e `server/rls.test.js` (35 casos, nenhum pulado);
5. roda `migrate.mjs down --to 0 --yes` e `up` de novo;
6. apaga a branch pelo caminho literal, em um trap que roda também quando um passo falha. A
   exclusão recusa qualquer caminho que contenha `production` ou que não seja
   `projects/<p>/branches/w3-1-<id>`. Um passo `always()` varre depois as branches da própria
   execução.

As suítes conectam com `ssl: false`, em um host de loopback, com uma senha para todas as roles. O
Lakebase exige TLS, aceita só o token OAuth como login (o login nativo por senha é desativado) e uma
role criada por SQL não consegue entrar. Por isso o job roda o
[`scripts/ci/pg-tls-proxy.mjs`](../../scripts/ci/pg-tls-proxy.mjs) em `127.0.0.1`: fala TLS com o
endpoint, troca uma senha descartável pelo token e mapeia um login como role `X` para a identidade
do deploy com `-c role=X`. A sessão passa a rodar como `X` (`current_user = X`, `rolbypassrls` de
`X`), que é o que o guarda de role confere.

**Sem credenciais o job é pulado e continua verde**, com um aviso no log. Ele precisa de três
secrets do repositório, criados por uma pessoa (o workflow nunca os cria): `LAKEBASE_CI_HOST`,
`LAKEBASE_CI_CLIENT_ID` e `LAKEBASE_CI_CLIENT_SECRET` (um service principal que cria e apaga
branches do projeto e pertence ao `databricks_superuser`), e, opcionalmente, a variável
`LAKEBASE_CI_PROJECT` (padrão `ai-prism`). O tempo total é de cerca de 15 minutos, quase todo na
suíte de RLS pela rede. Para rodar localmente do mesmo jeito:

```bash
# needs: databricks CLI, psql, node, jq, perl. Never touches the production branch.
SECRETS_PRESENT=1 LB_PROFILE=<PROFILE> LB_SUFFIX=local1 \
  LB_EVIDENCE_DIR=./evidence bash scripts/ci/lakebase-branch.sh run
```

Se um job morrer, procure branches `w3-1-*` sobrando (`databricks postgres list-branches
projects/<p>`); o TTL as remove de qualquer forma. Uma branch em `ARCHIVED` acorda na primeira
conexão; isso não é incidente.

---

## 6. Runbook

### 6.1 Deploy

**Preferido: um script.** `./deploy.sh [opções] <PROFILE> [CATALOG]` gera os artefatos
(`npm run bundle`), roda o `bundle deploy`, roda o job de auto-config, abre o hand-off de dono
(`migrate.mjs prepare`), publica o código (`apps deploy`), roda o smoke (`npm run smoke`)
contra a URL do app e, por fim, roda `migrate.mjs up --role <SP do app>` como dono do banco
(migrações, grants de menor privilégio, fecha o hand-off). O target vem de
`AI_PRISM_TARGET` (`dev` por padrão; `prod` para o deploy oficial). Um smoke que falha não
faz rollback: a versão nova já está no ar, então leia a tabela do smoke antes de liberar o
acesso aos usuários. A descrição completa e as opções (`--skip-smoke`, tags,
usage policy) estão em [onboarding-deployment.md](onboarding-deployment.md).

```bash
AI_PRISM_TARGET=prod ./deploy.sh <PROFILE>
```

**Manual, passo a passo** (a mesma sequência que o script roda; use para retomar uma execução
que falhou). Os PRs de feature não commitam `client/dist` nem `server-dist`; os PRs de release
os refazem e commitam.

O gate de release roda `databricks bundle plan -o json` com a Databricks CLI ≥ 1.20 (o único motor é o direct), não só
`bundle validate`: o validate não planeja, então aprova configurações que falham no deploy.

<!-- i18n: code-translated en=19a229b432d5 -->
```bash
# valida a configuração (não cria nada)
databricks bundle validate -p <PROFILE> -t dev

# 0) artefatos que o app executa
npm run bundle

# 1) Lakebase, warehouse, app, dashboards e job
databricks bundle deploy -p <PROFILE> -t dev

# 2) auto-config (role PG do SP e hand-off de dono, UDF Python, Volume de imagens, semente de admin).
#    Rode-o ANTES de publicar o código.
databricks bundle run ai_prism_auto_config -p <PROFILE> -t dev

# 2b) como dono do banco: abre o hand-off de dono para o SP do app (§6.4)
node scripts/migrate.mjs prepare --role <client id do SP do app>

# 3) publica o CÓDIGO do app. O bundle deploy NÃO republica o processo em execução.
#    <SRC> é impresso pelo bundle deploy (tipicamente .../.bundle/ai-prism/dev/files)
databricks apps deploy ai-prism --source-code-path <SRC> -p <PROFILE>

# 4) smoke (S6): bloqueia a liberação se falhar
APP_URL=<URL-do-app> DATABRICKS_TOKEN=<token-oauth> npm run smoke

# 5) como dono do banco: migrações pendentes e grants do SP; fecha o hand-off
node scripts/migrate.mjs up --role <client id do SP do app>
```

Para `DATABRICKS_TOKEN`, use o token OAuth do usuário (`databricks auth token -p <PROFILE>`).
Não cole o token em logs nem em issues. Nunca deixe o passo 2b sem o passo 5: se uma execução parar
no meio, rode `node scripts/migrate.mjs close --role <client id do SP do app>` (só revoga).

### 6.2 Rollback

O rollback normal é de **código**: **faça o redeploy da release anterior** (a tag ou o zip
2.0.x). Não há chave de boot para voltar: desde a 2.1.0 o app tem um único caminho de boot
(AppKit, `node server-dist/appkit.mjs`) e o listener Express antigo foi removido. O schema do
banco só volta junto com o código quando a versão nova trouxe uma migração que a antiga não
aguenta (ver [§6.4](#64-migrações-do-banco)).

1. Identifique a release anterior (tag ou SHA) que tinha `client/dist` e `server-dist`
   consistentes, ou o zip dela.
2. **Schema:** compare `server/migrations/` das duas versões. Se a versão nova não trouxe
   migração, ou se a migração nova só acrescenta (tabela ou coluna que a versão antiga
   ignora), não mexa no banco: a versão antiga sobe normalmente sobre um banco mais novo
   (a cada boot o log avisa `the database has versions this code does not know`). Se a migração nova
   muda algo que a antiga lê, rode o `down` **com o código novo ainda em mãos**, antes de
   trocar o código: `node scripts/migrate.mjs down --to <última versão da release antiga> --yes`.
3. Faça checkout dos artefatos bons em uma branch de hotfix (não reescreva `main`).
4. Repita o [§6.1](#61-deploy) a partir do passo 1.
5. Confirme com `npm run smoke`.

*Atenção:* o `down` de uma migração pode apagar dados que só a versão nova gravou. Leia o
arquivo `.down.sql` antes de rodar.

**Por ambiente.**

| Ambiente | Quem pode fazer rollback | Como | Checagens extras |
|---|---|---|---|
| Desenvolvimento local | A pessoa desenvolvedora | `git checkout`, depois `node --env-file=.env.local scripts/migrate.mjs status`; `down --to <N> --yes` é aceitável num banco de teste | Confira a linha `target:` que o comando imprime antes do `down` |
| CI / banco efêmero | Ninguém: descarte o banco | Recrie-o | `down --to 0` só é aceitável aqui |
| Target `dev` (`AI_PRISM_TARGET=dev`) | O responsável técnico | Passos 1-5 acima com os artefatos anteriores; `down` só para uma migração incompatível | Avise quem está testando; o `dev` prefixa os nomes dos recursos com o nome de usuário de quem faz o deploy |
| Target `prod` | O responsável técnico, com o responsável de custo/dados informado ([fleet-governance.md §2](fleet-governance.md#2-dono-e-responsáveis)) | Passos 1-5 acima a partir de uma branch de hotfix; `down` **só** depois de ler o `.down.sql` e, se ele apagar dados, depois de anotar um ponto de restauração point-in-time do Lakebase | Rode `npm run smoke` contra a URL do app; registre o SHA do commit no inventário |

Se os artefatos estão bons mas os dados estão errados (por exemplo, um `retentionDays`
reduzido), o rollback de código não ajuda: a restauração point-in-time do Lakebase é o único
caminho de volta ([§6.8](#68-retenção-instruções-da-organização-e-trilha-de-auditoria-de-admin)).

### 6.3 Parar e iniciar a App

```bash
databricks apps get ai-prism -p <PROFILE>
databricks apps stop ai-prism -p <PROFILE>
databricks apps start ai-prism -p <PROFILE>
```

Confira `databricks apps --help` na versão da CLI instalada.

### 6.4 Migrações do banco

O schema do Lakebase é versionado em arquivos SQL:

<!-- i18n: code-translated en=72cf80e8695f -->
```
server/migrations/NNNN_<nome>.up.sql     mudança (obrigatório)
server/migrations/NNNN_<nome>.down.sql   rollback dela (obrigatório)
```

A tabela `schema_migrations(version, name, checksum, applied_at)` registra o que já foi
aplicado. A versão `0001_baseline` é exatamente o schema que a 1.4 criava no boot.

**A numeração tem lacunas intencionais.** As versões `0004`, `0013`, `0022` e `0023` não existem (foram reservadas e nunca publicadas), então `0001`..`0030` são **26 migrações**, não 30. Ver 26 linhas em `schema_migrations` após uma instalação nova está correto, não é falha.

**No boot (automático).** O primeiro request de cada processo roda `ensureSchema`, que
aplica as migrações pendentes em ordem. Cada uma roda numa transação junto com a sua linha
em `schema_migrations`: ou entra inteira e registrada, ou não entra. Um advisory lock do
Postgres deixa só um processo migrar por vez; os outros esperam e encontram tudo aplicado.
Com tudo aplicado, o custo são dois `SELECT`s e nenhum lock. A espera pelo lock tem limite
(2 min): passado esse tempo, o request falha com `[MIGRATION_LOCK_TIMEOUT]` e o próximo
tenta de novo. Como cada arquivo roda numa transação, comandos que o Postgres recusa em
transação (`CREATE INDEX CONCURRENTLY`, `VACUUM`) não podem ir numa migração.

**Banco criado por uma versão 1.x.** Sem `schema_migrations`, o runner confere no catálogo
do Postgres cada tabela, coluna, índice e constraint (com a definição) que o `0001` cria.
Se tudo está lá, registra a versão 1 sem rodar nenhum DDL (log
`recorded 0001 baseline for an existing 1.x schema`). Se falta qualquer item (uma 1.x mais
antiga, ou um schema parcial), roda o `0001` inteiro, que é idempotente e completa o que
falta sem tocar nos dados, e loga o que faltava (`existing 1.x schema is incomplete`).
O `0001` não recria tudo: uma constraint apagada à mão, por exemplo, continua faltando.
Nesse caso o log diz `the schema still differs from the baseline` com a lista, e o app
segue; corrija à mão.

**Identidade.** Quem cria `schema_migrations` e roda DDL precisa ser o dono das tabelas.
Se o app sobe com o service principal num banco criado por outra identidade, e o schema
1.x já está completo, o app segue funcionando e loga
`migrations: no privilege to record the schema version`. Nesse caso, rode `up` uma vez
como o dono (abaixo). Se houver uma migração nova pendente e o SP não puder aplicá-la, o
erro aparece. Um `permission denied` (42501) no SP não troca mais para a identidade do
usuário: o app loga `lakebase: permission denied for the service principal (…); identity unchanged`,
devolve o erro e pede uma rodada de grants (no máximo a cada 5 minutos). Num app
deployado essa rodada não faz nada, porque o SP não pode conceder privilégios a si mesmo.
A correção é `node scripts/migrate.mjs grants --role <SP>` como dono das tabelas (abaixo).

**Schema dedicado e menor privilégio (0002).** A migração `0002_schema_ai_prism` move as
20 tabelas do app e a `schema_migrations` do `public` para o schema `ai_prism`. As
sequências, os índices (inclusive o índice vetorial HNSW) e as linhas vão junto. O `down`
traz tudo de volta e apaga o schema vazio. O app conecta com
`search_path = ai_prism, public` (o `vector` continua no `public`). Bancos já deployados
têm donos misturados: o SP é dono da maioria das tabelas e a identidade do deploy é dona
de `app_admins`. Por isso o deploy passa as tabelas para um role neutro `NOLOGIN`, o
`ai_prism_owner`, em três etapas: `prepare` (o job de
auto-config e depois `migrate.mjs prepare` no `deploy.sh`/`deploy.ps1`, antes de publicar o
código), `0002` (a primeira requisição do SP) e `grants` (`migrate.mjs up --role` depois do
smoke, em qualquer saída com o hand-off aberto; os scripts só terminam com sucesso com o SP
fora do `ai_prism_owner`). Depois do `grants`, o SP tem `USAGE` em
`ai_prism`, DML nas tabelas do app, `USAGE/SELECT` nas sequências e `SELECT` em
`schema_migrations`. Não é dono de nenhuma tabela, não tem grant explícito no `public` e
não é membro do `ai_prism_owner`. Isso fecha a metade de privilégio da linha G2 do threat
model; a metade de isolamento (row-level security) é a W2-1. Sem o `prepare`, a `0002`
para antes de mudar qualquer coisa
(`migrations: 0002 schema_ai_prism deferred … ownership not normalized`): o app continua
no `public` e tenta de novo um minuto depois. Os roles e os comandos manuais estão em
[onboarding-deployment.md](onboarding-deployment.md#sobre-os-roles-e-grants-do-lakebase).

**Pela linha de comando.** `scripts/migrate.mjs` usa as variáveis padrão do Postgres
(`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE`) e os mesmos
`PG_SSL_CA` e `PGSSL_ALLOW_UNVERIFIED` do app (a cadeia é verificada por padrão; `PG_SSL_VERIFY=0` e `PG_SSL_REJECT_UNAUTHORIZED=0` são nomes antigos da exceção). No
Lakebase, use como `PGPASSWORD` uma credencial de banco do dono das tabelas
(`databricks postgres generate-database-credential <endpoint>`).
O token da CLI não é aceito. Todo comando imprime primeiro o alvo
(`target: <host>:<porta>/<banco> as <usuário>`): confira antes de seguir, sobretudo se o
`.env.local` aponta para o mesmo Lakebase do app.

```bash
# o que está aplicado, pendente ou alterado (sai com 1 se um arquivo aplicado mudou)
node scripts/migrate.mjs status

# upgrade: aplica as pendentes (o mesmo que o boot faz)
node scripts/migrate.mjs up

# rollback: desfaz, da mais nova para a mais antiga, toda versão acima de N
# (sem --yes ele só mostra o alvo e para)
node scripts/migrate.mjs down --to <N> --yes

# grants de menor privilégio do SP do app no ai_prism (idempotente; o deploy.sh roda como up --role)
node scripts/migrate.mjs grants --role <app SP client id>

# hand-off de dono antes de publicar código novo (o job de auto-config roda)
node scripts/migrate.mjs prepare --role <app SP client id>

# só revoga: o SP do app sai do role dono (a limpeza do deploy antes de publicar o código)
node scripts/migrate.mjs close --role <app SP client id>

# banco local de desenvolvimento
node --env-file=.env.local scripts/migrate.mjs status
```

`down --to 0` desfaz o `0001_baseline`, ou seja, **apaga todas as tabelas e os dados do
app**, e por fim remove a própria `schema_migrations`: o schema fica vazio. Use só em banco
de teste ou de CI. Em produção, o rollback de schema é de uma
migração específica, planejado ([§6.2](#62-rollback)).

**Arquivo alterado depois de aplicado.** O runner guarda o SHA-256 de cada `.up.sql`
aplicado (fim de linha CRLF e BOM não contam). Se o arquivo mudou, o boot e o `up` param
com `migrations: applied file changed … [MIGRATION_CHECKSUM]` e nada mais roda: dois
bancos com a mesma versão e schemas diferentes seriam piores que um app parado. Restaure
o arquivo da release e coloque a mudança numa migração nova.

**Mudança de schema (desenvolvedores).** Nunca edite um arquivo já lançado nem coloque DDL
em `server/db.ts`. Crie o próximo número (`NNNN_<nome>.up.sql` e `.down.sql`), com o
`down` testado: `server/migrate.test.ts` e `server/schemaAiPrism.test.ts` mostram os testes
de ida e volta em banco temporário, o segundo com donos de tabela misturados.
Consultas de uma feature nova ficam em `server/db/<feature>.js`, usando `withTx` de `server/db/pool.ts` (um teste de lint em `server/rls.test.js` rejeita `withClient(` fora desse arquivo).

**`0010_admin_usage_read` (tile de custo da busca na web).** Adiciona uma política SELECT em
`usage_ledger` (`aipa_admin_read`, presa à flag de admin e a uma identidade presente) e o índice
`idx_usage_ledger_kind_time (kind, created_at)`. O índice é um `CREATE INDEX` simples, não
`CONCURRENTLY` (a migração roda numa transação), então **bloqueia os inserts do razão enquanto é
construído**: segundos no volume atual. Se o razão for grande, faça o deploy numa janela tranquila. O
rollback é `node scripts/migrate.mjs down --to 0009`: remove a política e o índice e não toca nos dados.
Só `server/db/adminUsage.ts` lê o razão com a flag de admin, e devolve agregados.

**`0030_live_sharing` (compartilhamento ao vivo, lado do servidor).** Ela transforma as políticas ao vivo adormecidas da 0027 em um recurso que funciona. Adiciona `aip_sharing_max_rank()` (o `sharing.maxRole` do admin, lido a cada comando; um valor ausente ou inválido vale `manage`) e substitui três funções da 0027 (`aip_share_rank`, `aip_my_live_session_ids`, `aip_my_live_artifact_ids`) para que todo rank que calculam seja limitado por ele; adiciona duas políticas de UPDATE chamadas `aips_live_post_update` (em `chat_sessions` para rank ao vivo 2, e em `chat_messages` para rank ao vivo 2 nas linhas que quem chama enviou: todo turno grava `variant_group`, `updated_at` e `chart_candidates` por elas); e substitui `aipj_session_guard` pela lista de colunas por rank (edit: `updated_at`, `chart_candidates`; manage soma `title`, `system_prompt`, `model`, `enabled_tools`; só o criador muda `user_email`, `project_id`, `ephemeral`, `embedding`) e por uma trava de que uma conversa com compartilhamento ao vivo válido não pode ser movida para um projeto. O modo ao vivo continua **desligado** até um admin definir `sharing.live` como `on`. O `down` remove as duas políticas pelo nome exato, restaura os corpos das funções e do guard da 0027, remove `aip_sharing_max_rank()` e não apaga dados; depois dele o turno de um editor ao vivo deixa de gravar, então desligue o ao vivo antes (`sharing.live: off`). **Resíduo:** a trava de turno por conversa (`server/domains/chat/turnLock.ts`) vive só no processo: com mais de uma instância do app, duas pessoas podem iniciar um turno na mesma conversa ao mesmo tempo; os dois gravam, em ordem, e nada se perde.

**`0029_share_owner_admin` (experiência de compartilhar snapshots).** Quem criou uma conversa passa a ver e revogar um snapshot dela feito por um gerente do projeto (`aips_source_owner_read`, `aips_source_owner_revoke`; essa pessoa não muda mais nada, e o `aips_share_guard` agora deixa só o criador do próprio compartilhamento mudar a validade). O cartão de compartilhamento do administrador lê e revoga compartilhamentos por duas funções SECURITY DEFINER, `aip_admin_list_shares` (só metadados: sem título, sem token, sem snapshot) e `aip_admin_revoke_share` (grava só `revoked_at`), ambas condicionadas à flag de admin da transação (`app.is_admin`, definida só depois da checagem de admin do app); de propósito **não há política de admin em `shares`**, porque uma política não consegue esconder a coluna do snapshot. A `aipa_share_audit_insert` é substituída com um único ramo a mais: o criador da conversa pode registrar a própria ação `share.revoke` sobre a cópia de um gerente, e nenhuma outra ação `share.*` sobre ela (as demais ações mantêm o predicado da 0027, então ela não consegue forjar um `share.create` ou `share.view` de um compartilhamento alheio). Só DDL, sem dados. O `down` remove as duas políticas e as duas funções pelos nomes exatos e devolve o guard e a política de auditoria aos corpos da 0027: depois dele quem criou a conversa não vê mais o snapshot de um gerente e o cartão de admin não tem o que chamar. Rollback: `node scripts/migrate.mjs down --to 28`.

**`0027_shares` (núcleo de compartilhamento e snapshot).** Ela cria `shares` e `share_recipients`, seis funções `aip_*`, as políticas `aips_*`, quatro gatilhos, e uma política de INSERT em `admin_audit` (`aipa_share_audit_insert`), e troca o corpo de `aipj_session_guard`. A trava de exclusão de artefatos (`aips_session_owner_delete`, `aips_owner_delete_gate`) é da `0026_artifact_audit` e não é tocada. O `down` remove tudo isso (pelos nomes exatos que ela criou), **apaga todos os compartilhamentos e todos os snapshots** (e com eles qualquer acesso ao vivo, quando o modo ao vivo existir) e devolve `aipj_session_guard` ao corpo da 0005; as linhas `share.*` já gravadas em `admin_audit` ficam. As cópias dos destinatários ("Fazer minha cópia") ficam, porque são conversas comuns. Nada mais precisa ser feito antes: `migrate.mjs down --to 26` desfaz só ela; as políticas e o gatilho da 0026 ficam.

**`0026_artifact_audit` (aba Artefatos).** O dono de um artefato é quem criou o chat de origem, seja quem for o autor. Ela adiciona `aips_session_owner_delete` (uma política permissiva de DELETE nas quatro tabelas de artefatos, para que o criador do chat apague o artefato de outro membro) e `aips_owner_delete_gate` (a gêmea RESTRITIVA: só o criador do chat apaga, mesmo com SQL do papel do app; o apagar do próprio chat passa em cascata de qualquer forma), um trigger `AFTER DELETE` (`aipa_artifact_deleted`, SECURITY DEFINER, search_path fixo) que grava a linha `artifact.delete` de `admin_audit` para uma exclusão que realmente aconteceu, na mesma transação (alvo `artifact:<tipo>:<id>`, sem detalhes), e a política `aipa_artifact_audit_insert`, que só admite essa linha vinda de dentro do trigger, de modo que o papel do app não consegue gravar uma sozinho. O ator da auditoria é sempre derivado de `app.user_email` com o hash sem chave; nada que o chamador defina chega a ele (a forma com chave `h2:` das outras linhas de auditoria não é usada neste evento). Só DDL, sem dados e sem lock além das políticas e dos triggers. O rollback é `node scripts/migrate.mjs down --to <versão anterior>`: remove o trigger, a função e as políticas, inclusive a trava (depois disso só o autor apaga um artefato de novo) e mantém as linhas `artifact.delete` já gravadas (a tabela é só de inserção).

**`0020_sharing_hardening` (endurecimento dos projetos, D84).** Ela passa a chave de `chat_genie_conversations` para
(sessão, space, usuário), adiciona as colunas de seed e os índices da aba de artefatos (`CREATE INDEX` simples: levam
segundos e bloqueiam brevemente as escritas nessas quatro tabelas) e uma política de INSERT em `admin_audit`
(`aipa_project_audit_insert`) para que um membro grave as linhas `project.*` da própria mutação. A chave primária antiga
`(session_id, space_id)` não comporta as linhas de vários usuários para o mesmo space (a tabela não tem chave primária depois da
0020, só o índice único por expressão; não adicione uma), então o `down` da 0020 se recusa enquanto essas linhas existirem.

O alvo do rollback é 19 e ele desfaz **todas** as migrações aplicadas acima de 19, da mais nova para a mais antiga, cada uma na
própria transação: não para na 0020. Hoje são `0030_live_sharing`, `0029_share_owner_admin`, `0028_uc_skill_prefs` (apaga os modos de skills do UC de cada usuário e o registro de qual skill do UC guiou cada resposta), `0027_shares`, `0026_artifact_audit`, `0024_ds_owner_edits_global`, `0021_artifact_concurrency` e `0020_sharing_hardening`;
no 2.0.0 inclui também qualquer migração posterior. A `0019_model_removed` e tudo abaixo ficam. As migrações mais novas são
desfeitas **antes** de o runner chegar à 0020, então, se a 0020 se recusar depois, elas já se foram: confira a pré-condição antes e
só comece o rollback quando ela valer.

1. Confira, só leitura, com a identidade que roda o `migrate.mjs` (o `down` da 0020 faz a mesma checagem):

   ```sql
   SELECT session_id, space_id, count(*) AS conversations
     FROM ai_prism.chat_genie_conversations
    GROUP BY session_id, space_id
   HAVING count(*) > 1;
   ```

   Sem linhas: vá ao passo 3. Com linhas: faça o passo 2 antes.
2. Como dono, fora do horário: `node scripts/migrate.mjs dedupe-genie-conversations`. Mantém uma linha por (conversa, space), a do criador da conversa primeiro, depois a atualizada mais recentemente; imprime só contagens e é idempotente (na dúvida, rode de novo). Pega um lock `ACCESS EXCLUSIVE` em `chat_genie_conversations` e `chat_sessions` até o commit. As linhas removidas são só ids de thread do Genie: o próximo turno daquele usuário abre uma nova conversa Genie.
3. `node scripts/migrate.mjs down --to 19 --yes`. As linhas `project.*` já gravadas em `admin_audit` ficam (a tabela é só de inclusão).
4. Recuperação, só se o passo 3 ainda parar na 0020 (um segundo usuário gravou uma conversa Genie depois da checagem): as migrações mais novas que a 0020 já foram desfeitas e, sem a `0024_ds_owner_edits_global`, a guarda de escopo de design systems que ela instalou também se foi. Não deixe o banco assim: rode `node scripts/migrate.mjs up`, que as reaplica (a 0020 continua aplicada), e repita a partir do passo 1.

### 6.5 Tokens e Lakebase

| Sintoma (log ou resposta) | Causa provável | Ação |
|---|---|---|
| HTTP 401 em `/api/*` | Token ausente ou expirado | Gerar token novo e repetir |
| HTTP 401 `{"code":"identity_mismatch"}` ou `{"code":"invalid_token"}` | O e-mail do proxy não é o dono do token, ou o workspace recusou o token (`server/identityBinding.ts`) | Se atinge usuários legítimos, defina `IDENTITY_BINDING=warn` no `env` do `app.yaml`, faça deploy e leia as linhas `identity-binding:` antes de voltar para `enforce` |
| HTTP 503 `{"code":"identity_unverified"}` | O workspace não conseguiu verificar o token (`SCIM /Me` fora do ar ou lento) e a requisição é uma mutação ou rota de admin (S-01) | Tente de novo em cerca de 30 s; se persistir, verifique o workspace e o escopo OBO. Leituras não são afetadas |
| HTTP 403 `{"code":"cross_site_request"}` | Escrita em `/api/*` vinda de outra origem (`server/csrfGuard.ts`) | Esperado para outro site. Se for o próprio app, conferir se `DATABRICKS_APP_URL` e o `Host` repassado pelo proxy batem com a URL aberta no navegador |
| HTTP 302 na raiz ou no smoke ("redirect de login") | O proxy não aceitou a credencial | Verificar o profile/token e o acesso ao app |
| `External authorization failed` ou SQLSTATE `28000` | Host do Lakebase errado para este workspace | Conferir os recursos e a injeção de `PG_ENDPOINT`/`PGHOST` (ver comentário em `app.yaml`). Não fixar host no `app.yaml` |
| `permission denied` no banco | GRANTs do SP ainda não aplicados, ou não reaplicados depois de uma migração | Rodar `node scripts/migrate.mjs grants --role <SP>` como dono das tabelas ([§6.4](#64-migrações-do-banco)); o `deploy.sh`/`deploy.ps1` faz isso depois do smoke |
| `OAuth token does not have required scopes: genie` | Escopo OBO faltando | Ajustar `user_api_scopes` no **bundle** (o `app.yaml` não é aplicado) e reconsentir |
| `python tool setup failed` | Warehouse indisponível, grant de `CREATE FUNCTION` ou escopo `sql` faltando | O chat segue sem a ferramenta Python; corrigir a causa |

### 6.6 Processo travado ou sem resposta

1. `databricks apps get ai-prism -p <PROFILE>` e confira o estado.
2. `databricks apps logs ai-prism -p <PROFILE>` e procure a última linha de
   `AI Prism listening on`.
3. Se o processo estiver de pé mas sem resposta, reinicie com `stop`/`start` (§6.3) e
   rode o smoke.
4. Se o problema voltar após o restart, o suspeito é o Lakebase. Confira o endpoint no
   console (estado e CU) antes de mexer no app.

### 6.7 Diagnosticar um turno lento

O turno tem várias partes com custos diferentes:

- **Antes do primeiro token:** gravação da mensagem do usuário, leitura do histórico
  (Lakebase), recuperação de histórico por embedding (gateway), chamada ao modelo.
  O evento `meta` sai logo depois da gravação do usuário. Se `meta` demora, o gargalo é
  o banco. Se `meta` sai rápido e o `token` demora, é o modelo ou uma ferramenta.
- **Durante a resposta:** tools. Cada tool gravada tem `duration_ms` em `chat_tool_calls`
  (consulta abaixo). Os eventos `tool_call` e `tool_progress` do SSE mostram o andamento.
- **Depois do último token:** o evento `done` só sai depois de embedding, indexação e
  título (`Promise.all` em `server/app.ts`). Um `done` tardio com resposta completa
  quase sempre vem daí, não do modelo.

**Quais tools estão lentas.** Prefira os traces: com a exportação de telemetria ligada ([§3](#3-telemetria-opentelemetry)), cada span `tool.call` carrega seu `duration_ms`, e lê-los não exige acesso às linhas dos usuários (veja *Pelo trace* abaixo).

Para ler `ai_prism.chat_tool_calls` diretamente, saiba o que a row-level security faz com uma conexão de operador. A tabela tem row-level security forçada, e suas linhas pertencem a usuários (diretamente ou por um projeto). Uma conexão sem identidade de usuário, portanto, vê **0 linhas, sem erro**, mesmo como dono da tabela, porque o `FORCE` limita também o dono (migração 0003). Só um superusuário ou um papel com `BYPASSRLS` vê todas as linhas. No Lakebase, a identidade que faz o deploy, cuja credencial de banco o `migrate.mjs` usa ([§6.4](#64-migrações-do-banco)), tem `BYPASSRLS` ([performance.md §2.1](performance.md#21-preparação)). Ainda não existe um papel de diagnóstico somente leitura mais restrito.

1. Conecte-se como a identidade que faz o deploy, com as variáveis de conexão da [§6.4](#64-migrações-do-banco), e confirme que essa conexão ignora a row-level security:

   ```sql
   SELECT current_user, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user;
   ```

   Se ambos forem `false`, pare. A consulta abaixo retornaria 0 linhas, e isso não significaria que não houve chamadas de tool. Em um banco local ou de CI, use o superusuário que o criou.
2. Rode a agregação em uma transação somente leitura. Selecione apenas estas colunas: `arguments` e `result` guardam conteúdo do usuário e não são necessárias para diagnosticar latência.

   ```sql
   BEGIN READ ONLY;
   SELECT tool_name, status, count(*) AS calls,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms,
          max(duration_ms) AS max_ms
   FROM ai_prism.chat_tool_calls
   WHERE created_at >= now() - interval '24 hours'
   GROUP BY tool_name, status
   ORDER BY p95_ms DESC NULLS LAST
   LIMIT 20;
   COMMIT;
   ```

Não obtenha as linhas de nenhum outro modo:

- nunca com as credenciais do service principal do app;
- nunca definindo as configurações de transação do app. `app.user_email` lê os dados de um usuário como esse usuário. `app.is_admin` não abre nenhuma linha por usuário. `app.maintenance` pertence à varredura de retenção e abre apenas chats pessoais expirados, não chamadas de tools;
- nunca com `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`: ele pega um lock `ACCESS EXCLUSIVE` que segura toda requisição de chat até o commit.

Essa conexão ignora todas as políticas. Use-a apenas para esta consulta e para as checagens da [§6.10](#610-papéis-e-segurança-em-nível-de-linha-rls), e nunca para o tráfego da aplicação.

Para a latência do gateway de uma resposta específica, junte `system.serving.endpoint_usage`
com `system.ai_gateway.usage` por `databricks_request_id = request_id` (o mesmo join do
dashboard `ai-ops`). Há atraso de ingestão de alguns minutos.

**Pelo trace** (com a exportação de telemetria ligada, §3): pegue o `request_id` do evento SSE
`meta` ou do cabeçalho `x-request-id` da resposta, encontre em `otel_spans` o span `chat.turn`
com esse `request_id` e leia os filhos pelo `trace_id`. Cada `llm.call` é uma rodada do modelo
(ou um slide de deck, o título, o classificador de intenção), cada `tool.call` uma tool com seu
`duration_ms`; o intervalo entre eles é tempo no banco ou no servidor. Um `chat.turn` com
`status = 'cancelled'` foi parado pelo usuário ou por uma conexão que caiu: as chamadas ao
gateway e às tools foram canceladas e nada foi gravado.

### 6.8 Retenção, instruções da organização e trilha de auditoria de admin

Admins definem duas configurações da organização com `PUT /api/admin/settings` (gravadas em
`app_settings`, migração 0007):

- `retentionDays`: `0` = desligada (o padrão), ou de 1 a 3650. Uma conversa cuja **última
  atividade** é mais antiga que isso é apagada com tudo o que
  tem: mensagens, chamadas de ferramenta, embeddings, compactações, threads do Genie, decks,
  planilhas, documentos e imagens. As linhas de custo de `usage_ledger` ficam (o `session_id`
  vira `NULL`), então o dashboard de custos mantém o histórico. Os arquivos de imagem no UC
  Volume são apagados depois das linhas do banco.
  A última atividade é a mais recente entre: a atualização da própria conversa
  (`chat_sessions.updated_at`, que toda nova mensagem e todo salvamento no estúdio atualizam), a mensagem mais nova e a
  última edição dos decks, planilhas e documentos dela. Uma conversa com qualquer um desses
  dentro do período fica, inclusive as que têm `updated_at` desatualizado de antes desta
  versão.
- `orgInstructions`: até 8.000 caracteres, adicionadas a todo turno como uma mensagem de
  sistema. Um valor vazio remove a mensagem. As outras instâncias do app veem a mudança em
  até um minuto.

**A varredura** (`server/retention.ts`) não tem timer, então um app ocioso nunca acorda o banco:
a primeira requisição autenticada depois de uma hora inicia a rodada de manutenção em segundo
plano (`server/maintenance.ts`; as varreduras de retenção, de chats temporários, de
compartilhamentos e de turnos), nunca no caminho dessa requisição, e um carimbo gravado mais um
advisory lock fazem N instâncias iniciarem uma só rodada. A varredura de retenção em si roda no
máximo uma vez por dia somando todas as instâncias. `RETENTION_SWEEP=off` desliga a rodada. Ela roda dentro de um
`pg_try_advisory_xact_lock`: se uma segunda instância tentar enquanto uma roda, ela pula e
registra `retention sweep: skipped (locked)`. Cada execução registra uma linha com as
contagens, por exemplo `retention sweep: done sessions=12 users=3 images=4 files_deleted=4
files_failed=0 retention_days=90`, e grava uma linha `retention.sweep` (ator `system`) na
trilha de auditoria. Uma conversa com turno em andamento nesta instância fica para a próxima
execução. `files_failed` conta arquivos de imagem que não puderam ser apagados. Eles ficam
órfãos no volume e não há nova tentativa. Uma execução apaga no máximo 100.000 conversas,
em comandos de 500. Um acúmulo maior registra `capped=true`, e as próximas execuções diárias
terminam o trabalho.

- **Desligar durante um incidente:** defina a variável de ambiente `RETENTION_SWEEP=off` no
  app e reinicie. A configuração continua gravada, então a varredura volta quando a variável
  sair.
- **Ver a última execução:** `GET /api/admin/settings` devolve `retentionLastSweepAt`, e
  `GET /api/admin/audit` lista as linhas `retention.sweep` com as contagens.
- **Reduza a retenção com cuidado:** passar de 365 para 30 dias apaga, na próxima execução,
  toda conversa parada há mais de 30 dias. Não há desfazer. O point-in-time restore do
  Lakebase é o único caminho de volta.

A varredura não tem identidade de usuário: a transação dela define `app.maintenance = 'on'`
(local à transação), e as políticas de row-level security da 0007 deixam que ela veja e
apague **só** conversas já expiradas, e leia os caminhos de imagem dessas conversas. Uma
transação com usuário (toda requisição) nunca tem esse acesso.

**Trilha de auditoria.** Toda mutação de admin grava uma linha em `admin_audit` na mesma
transação da mudança: admins, catálogo MCP, política de ferramentas, escopo de template,
edição e exclusão de templates e skills globais, endpoints de modelo (incluindo a carga
inicial) e as configurações acima. Uma linha tem `at`, `actor_hash`, `action`, `target` e
`details`. `actor_hash` é um hash do e-mail, nunca o e-mail. **Com `APP_AUDIT_HASH_KEY` definida**, é
`h2:` + 12 hex de um HMAC com esse segredo, e **não** é igual ao `user_hash` dos logs
(§2), de propósito: a tabela de auditoria não pode ser conferida contra uma lista de e-mails sem o segredo.
Sem a chave (e nas linhas gravadas antes de 2026-11-19), é o mesmo hash de 12 caracteres sem sal
de `user_hash`, e uma linha se junta às suas linhas de log por esse valor. Um alvo que é usuário é hasheado do mesmo jeito.
Para localizar uma pessoa conhecida nas duas fontes, ou para ligar uma linha a uma requisição, siga
[security-threat-model.md §6.1](security-threat-model.md#61-correlacionando-a-trilha-de-auditoria-com-os-logs).
Mantenha a mesma chave entre deploys: depois de trocar a chave, as linhas antigas deixam de casar com os novos hashes. A
ausência da chave registra um aviso no boot (`APP_AUDIT_HASH_KEY is not set`); como configurá-la está descrito em
`bundle/optional/audit-hash-key-secret.yml.example`. Para o papel do app a tabela só aceita inserção (nenhuma política de
update ou delete, e esses privilégios são revogados). `GET /api/admin/audit?limit=50&cursor=<nextCursor>`
pagina do mais novo para o mais antigo (no máximo 200 linhas por página). `migrate.mjs down`
abaixo da versão 7 apaga a tabela: exporte antes se precisar guardá-la.

### 6.9 Sondar quais modelos aceitam esforço de raciocínio

A flag `reasoning` de um modelo do catálogo (`server/llm.ts`, `MODELS`) liga o controle **Esforço de
raciocínio** na lista de modelos. Ela só é definida com evidência: rode a sonda no workspace em que
você faz o deploy sempre que adicionar um modelo ou o gateway mudar.

```bash
node scripts/probe/reasoning-effort.mjs --profile <databricks-cli-profile> \
  [--models id1,id2] [--shape auto|openai|anthropic|anthropic-budget|gemini] \
  --out /path/outside/the/repo/reasoning-effort-probe.json
```

Para cada modelo de chat curado, ela envia cinco requisições pequenas e sem streaming (sem tools,
`max_tokens` 2048, uma pergunta curta que exige raciocínio): uma sem o parâmetro, uma para cada um
de `low`, `medium` e `high`, e uma com valor inválido como controle negativo. Grava uma linha por
requisição (`model`, `shape`, `level`, `accepted`, `status`, `usage`, `error` truncado) em `--out`
e imprime uma tabela. Chama só `serving-endpoints/chat/completions`; não cria, altera nem apaga
nada. O token vem de `databricks auth token` e nunca é impresso nem gravado. É uma ferramenta
manual e nunca roda na CI.

Defina a flag num modelo quando `low`, `medium` e `high` forem aceitos **e** o valor inválido for
rejeitado (o endpoint valida o campo, então a aceitação é real), e houver efeito visível no uso ou
documentado pelo provedor. `param` é o formato de corpo que foi aceito: `openai`
(`reasoning_effort`), `anthropic` (`thinking: adaptive` mais `output_config.effort`),
`anthropic-budget` (`thinking.enabled` com orçamento de tokens) ou `gemini` (`thinking_config`).

### 6.10 Papéis e segurança em nível de linha (RLS)

Um único papel Postgres atende todos os usuários (decisão D1): o service principal do app. Ele
não é dono de nenhuma tabela e não tem `BYPASSRLS`. Toda tabela do app no schema `ai_prism` tem
row-level security habilitada e forçada (migração 0003; `project_members` é a única exceção
documentada, veja
[security-threat-model.md TB9](security-threat-model.md#3-fronteiras-de-confiança)). A identidade
do usuário chega às políticas por transação: o `withTx` (`server/db/pool.ts`) define `app.user_email`,
`app.is_admin` e `app.user_groups` com `set_config(..., true)` (local à transação), então
uma query sem identidade não vê nenhuma linha. As tabelas pertencem ao papel `NOLOGIN`
`ai_prism_owner`; o deploy dá ao SP participação nele só durante a janela de hand-off (`prepare` … `up --role`).

Checagens de rotina (como dono das tabelas, com as variáveis de conexão da [§6.4](#64-migrações-do-banco)):

```bash
# versions applied, pending or changed
node scripts/migrate.mjs status

# re-apply the least-privilege grants (idempotent) after a migration or a permission denied
node scripts/migrate.mjs grants --role <app SP client id>
```

```sql
-- the app role must have rolbypassrls = false and rolsuper = false
SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = '<app SP client id>';

-- tables of the app schema WITHOUT forced row-level security (expected: project_members and schema_migrations)
SELECT c.relname
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'ai_prism' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity);

-- the SP must not be a member of the owner role once the deploy has finished
SELECT pg_has_role('<app SP client id>', 'ai_prism_owner', 'member');   -- expected: false
```

| Sintoma | Significado | Ação |
|---|---|---|
| Um usuário vê uma lista vazia que deveria ter linhas | A requisição rodou sem identidade (uma rota fora do `withTx`), ou o usuário não é o dono | Confira a linha de log daquele `request_id`; o teste de lint `server/rls.test.js` ("no withClient( call outside server/db/pool.ts") deveria ter pegado uma rota nova |
| `permission denied` para o SP | Grants não aplicados depois de uma migração | `migrate.mjs grants --role <SP>` como dono ([§6.5](#65-tokens-e-lakebase)) |
| 503 `service_unavailable` e a linha de log `lakebase: per-user fallback refused` | O service principal está indisponível e o papel do fallback por usuário é superusuário ou tem `BYPASSRLS` (a identidade que faz o deploy). O app falha fechado em vez de rodar fora das políticas (G15) | Restaure o service principal ([§6.5](#65-tokens-e-lakebase)). Não há configuração para desativar a checagem |
| A consulta `pg_has_role` retorna `true` | A janela de hand-off ainda está aberta (um deploy parou no meio) | `node scripts/migrate.mjs close --role <SP>` |

Nunca rode o tráfego da aplicação como `ai_prism_owner` ou como um papel com `BYPASSRLS`: as
políticas deixariam de valer. As migrações de dados que precisam ler as linhas de todos os usuários (`migrate.mjs
backfill-usage`) rodam só como dono, à mão.

### 6.11 Alertas para ações

| Alerta ([§5.2](#52-regras-de-alerta-propostas)) | Primeiro comando | Depois |
|---|---|---|
| A1 o smoke pós-deploy falha | A tabela de saída do `npm run smoke`; `databricks apps logs ai-prism -p <PROFILE>` | Faça rollback ([§6.2](#62-rollback)); não libere tráfego |
| A2 mais de 5% de respostas 5xx ou erros de login | `databricks apps logs ai-prism -p <PROFILE>` e filtre por `status` ≥ 500 (cada linha é JSON: `route`, `status`, `request_id`) | Tabela de token/Lakebase ([§6.5](#65-tokens-e-lakebase)); uma rota lenta: [§6.7](#67-diagnosticar-um-turno-lento) |
| A3 `lakebase: service-principal login unavailable` | `databricks apps get ai-prism -p <PROFILE>` e o estado do endpoint do Lakebase no console | [§6.5](#65-tokens-e-lakebase), depois [§6.6](#66-processo-travado-ou-sem-resposta) |
| A4 Lakebase em 16 CU por 15 min | Console do Lakebase (CPU, conexões) | Procure uma query lenta na [§6.7](#67-diagnosticar-um-turno-lento); só suba o teto depois de medir ([§7](#7-escala-e-limites-conhecidos)) |
| A5 custo diário acima de 2× a média de 7 dias | Dashboard `ai-costs`: usuário e endpoint | Se for um usuário: confira `GET /api/admin/audit` por uma mudança recente de modelo ou política, depois o volume do usuário; considere o orçamento por usuário ou grupo no AI Gateway (G4) |
| A6 volume de usuários acima do esperado | Dashboard `ai-ops`, aba por usuário | O mesmo da A5; o rate limit por processo (429) não é um teto de custo |
| Linha de retenção ausente | `GET /api/admin/settings` (`retentionLastSweepAt`) e a linha de log `retention sweep:` | [§6.8](#68-retenção-instruções-da-organização-e-trilha-de-auditoria-de-admin); `RETENTION_SWEEP=off` é a chave de desligamento |

### 6.12 Contexto do projeto no turno

Todo turno de uma conversa em um projeto leva as instruções do projeto (sempre por inteiro) e os arquivos
dele, até um orçamento de tokens (`server/domains/projects/projectContext.ts`, ADR 0013).

- `PROJECT_CONTEXT_FILES_MAX_TOKENS` (padrão `32000`, de `0` a `120000`): o orçamento de arquivos por turno.
  `0` desliga os arquivos e mantém as instruções. É a chave de desligamento dos arquivos e o botão do custo:
  os tokens são contados de forma conservadora (ASCII 0,5 token por caractere), e o custo aparece por turno
  em `usage_ledger` (`prompt_tokens`, `cache_read_tokens`); as rodadas de ferramenta dentro de um turno leem
  o texto do projeto do cache de prompt.
- Arquivos acima do orçamento são nomeados ao modelo e marcados por `GET /api/projects/:id/files`
  (`context: "excluded"`). Se isso ocorre em mais de cerca de 20% dos projetos ativos, é o sinal para
  construir recuperação sobre os arquivos.
- Uma leitura mais lenta que 1,5 s, ou que falha, é registrada como `project context: read failed` e o
  turno segue sem o projeto. A leitura também leva um limite de tempo no servidor logo abaixo desse valor,
  então o Postgres cancela a consulta lenta e a conexão volta ao pool. Uma sequência constante disso aponta
  para o banco.
- A migração `0009_project_context` adiciona `project_files.context_tokens` e `chat_messages.sent_by`
  (carimbado por um trigger a partir da identidade da transação). Exige o dono da tabela e não prende
  locks longos. `migrate.mjs down --to 8` remove as duas colunas, e a autoria gravada se perde.

### 6.13 Busca de sessões com candidatos HNSW (`SEARCH_VECTOR_ANN`)

A busca da barra lateral (`GET /api/search`, `searchSessionsByVector` em `server/db.ts`) ordena as sessões pela
melhor correspondência entre os vetores das suas mensagens. Por padrão é uma varredura exata dos vetores de quem
chama, sob a RLS, e cresce com o quanto a pessoa já escreveu (cerca de 0,5 s com 70.000 vetores).

- `SEARCH_VECTOR_ANN=on` (padrão desligado, lido uma vez na partida, qualquer outro valor é desligado) faz a
  busca partir do índice `idx_msg_emb_hnsw`: lê as `K = max(400, limit*20)` mensagens mais próximas entre as
  sessões de quem chama, agrupa por sessão e, quando poucas sessões enormes ocuparam todo o `K`, lê novas
  rodadas que pulam as sessões já achadas (no máximo 8). Ajusta `hnsw.ef_search` e `hnsw.iterative_scan` com
  `SET LOCAL`, então nada vaza para o pool. O escopo (sessões próprias, participação em projeto, sem chats
  temporários) e o formato do resultado são os mesmos da consulta exata.
- Nunca confia numa rodada curta: a varredura HNSW é aproximada e pode devolver menos linhas do que o pedido
  mesmo havendo linhas elegíveis. Quando as rodadas não conseguem mostrar que estão completas (qualquer rodada curta ou
  vazia, mesmo que tenha `limit` sessões, ou o teto de 8 rodadas atingido com menos de `limit` sessões acima do piso de similaridade), aquela
  chamada é respondida pela consulta exata, e uma linha de log em nível debug (sem dados de usuário) avisa.
  Quem tem poucos vetores acaba, na maioria das vezes, no caminho exato, que é barato para essas pessoas.
- Exige pgvector 0.8 ou mais novo (varredura iterativa). Com versão mais antiga o app registra uma vez
  `SEARCH_VECTOR_ANN=on needs pgvector 0.8 or newer` e mantém a consulta exata.
- Medido com 100.000 embeddings reais (75 perguntas fora do corpus, com um papel sem `BYPASSRLS`): para quem
  tem 70.000 vetores a consulta exata levou p50 483 ms e o caminho HNSW p50 51 ms, com sobreposição do top-20
  de sessões média 0,997 (p5 0,95, mínimo 0,95): cerca de 1 consulta em 19 troca uma sessão no fim da lista.
  Quem tem poucos vetores recebe um plano exato de qualquer forma. Rode `scripts/bench/q5-ann.mjs` num branch
  descartável com os seus dados antes de ligar.
- Desligado por padrão e sem migração: desligar de novo é remover a variável. O índice permanece.

### 6.14 Execuções sem supervisão: identidade

Um agente agendado roda um turno de chat sem ninguém ao teclado. Esta subseção diz de quem é a identidade de cada
parte dessa execução. O agendador (`server/domains/schedules/index.ts`) inicia o núcleo da execução (`server/domains/schedules/run.ts`,
`runTurnHeadless` em `server/domains/chat/turn.ts`) somente com `AGENTS_ENABLED=1`; sem a variável nada o inicia, as rotas de
agentes respondem 404 `agents_disabled` e a interface fica oculta. As três rotas interativas de turno se comportam
exatamente como antes. Ativar, monitorar e reverter: [6.15](#615-agentes-agendados-ativar-permissões-monitorar-desativar-reverter).

| Camada | Identidade numa execução sem supervisão |
|---|---|
| Chamadas ao modelo, ferramentas, MCP | o service principal do app (o token dele é o `req.token` da execução); `withRunIdentity({ runAs: 'app_sp' })` envolve a execução inteira |
| Chat, mensagens e artefatos da execução | a identidade de segurança por linha **do dono**, então as linhas são exatamente as do dono, como se ele tivesse enviado a mensagem |
| Custo | o taxímetro do dono: linhas do ledger com `kind = 'scheduled'` e o chat da execução; a chamada ao gateway leva `usage_context.ai_prism_run_kind = 'scheduled'`, `ai_prism_agent_id` e `ai_prism_agent_run_id` (nunca um e-mail) |

O que uma execução pode: criar um chat novo para o dono, gravar as mensagens, as chamadas de ferramenta e os
artefatos desse chat, ler o template de apresentação e o modelo de imagem escolhidos pelo dono e chamar o modelo e
as ferramentas admitidas.

O que uma execução não pode (cada item tem teste):

- Ler os outros chats do dono (sem recuperação de histórico; o chat é novo) nem usar memórias, contexto de
  projeto, skills autorais ou o classificador de intenção. Provedores de contexto e hooks de conclusão são
  ignorados, a menos que registrados com `{ headless: true }`; nenhum está nesta versão.
- Usar qualquer credencial por usuário. Numa execução `app_sp`, os pontos de entrada de conexão pessoal falham
  fechados com `sp_no_user_credentials`: um serviço MCP que não seja da classe `databricks`, as conexões adotadas
  pelo dono e o aquecimento de MCP. A admissão recusa serviços `per_user`, `shared` e `unverified` e o
  `web_search` quando a política da organização o desliga, e confere o modelo de novo, antes de a execução criar
  qualquer coisa.
- Usar a ferramenta Python embutida, nem uma capacidade que o agente não listou (um prompt que menciona uma
  apresentação não concede `artifact:deck`).

**Governança de dados.** `genie_one` e os serviços MCP da classe `databricks` rodam com as permissões do Unity
Catalog **do service principal**, não do dono. Um agente pode, portanto, ver dados que o dono não vê, se o service
principal tiver recebido acesso, e não ver dados que o dono vê, se não tiver. Conceda ao service principal apenas
dados que todo dono de agente pode ver. Este trabalho não adiciona nenhuma permissão.

**Interromper uma execução.** Um timeout, o teto de custo por execução e um desligamento abortam o turno no
próximo limite de chamada. O gasto já aconteceu, então as linhas do ledger do turno são gravadas (elas só são
descartadas quando uma pessoa cancela um chat interativo) e a resposta parcial é gravada com um aviso. Um modelo
sem preço é limitado a 200.000 tokens em vez de dólares e marcado como `unpriced`.

**Códigos de resultado.** Uma execução guarda um código, nunca o texto de uma mensagem. Permanentes (o agendamento
é desligado na hora): `approval_expired`, `approval_changed`, `tool_not_admitted`, `model_not_allowed`,
`sp_model_denied`, `sp_no_user_credentials`, `owner_permission_denied`. Transitórios (três seguidos desligam):
`sp_unavailable`, `gateway_error`, `timeout`, `lease_lost`, `lease_expired`, `db_error`. Nenhum dos dois:
`cost_cap` e `shutdown`.

### 6.15 Agentes agendados: ativar, permissões, monitorar, desativar, reverter

O que segue foi observado em um workspace real em 2026-11-23 (dois apps construídos do mesmo commit, ligados a uma
branch descartável do Lakebase e a um banco, fazendo o papel de duas réplicas). A evidência fica guardada com a
mudança que introduziu esta seção; o que este runbook não conseguiu observar está marcado como **não verificado**.

**Ativar (dois interruptores, os dois são necessários).**

1. O operador define `AGENTS_ENABLED` como `'1'` no `app.yaml` (as linhas comentadas já estão lá) e republica o app. Sem isso o
   agendador não inicia e `GET /api/agents/status` responde `{ "enabled": false, "reason": "env_off" }`.
2. Um administrador liga o recurso em Configurações (ou `PUT /api/admin/agents/settings` com `{ "enabled": true }`).
   Até lá o status é `admin_off`, e um agente aprovado não pode ser ativado (`agents_setting_off`).

O dono escreve o agente e o envia, um administrador aprova a definição exata (`expectedHash`) e o dono o ativa. O
primeiro slot agendado é o próximo horário do relógio após a ativação (um agente de hora em hora, no minuto 0, ativado
às 04:03 UTC recebeu `next_run_at` 05:00 UTC). **Executar agora** enfileira uma execução manual que é assumida em cerca
de um segundo.

**Permissões.** O agente roda como o service principal do app, então o service principal (não o dono) precisa de:

- Seu papel no Lakebase e as permissões do app (as mesmas do próprio app; nada extra).
- Permissão para chamar o modelo do agente. No workspace de teste o service principal chamou o endpoint pay-per-token
  `databricks-claude-haiku-5-5` por `chat/completions` **sem nenhuma permissão extra e sem recurso de serving endpoint
  declarado no app**. Outro workspace pode restringir o endpoint; uma execução que termina em `sp_model_denied` é o
  sinal, e a correção é dar ao service principal do app `CAN_QUERY` nesse endpoint (essa permissão **não foi
  exercitada** na prova).
- Os dados que uma ferramenta `genie_one` ou `mcp:` de classe `databricks` deve enxergar: a execução usa as permissões do
  service principal, não as do dono (veja 6.14). Dê a ele apenas dados que todo dono de agente pode ver.

**O que foi medido (agente de hora em hora, 3 slots agendados, dois apps).**

| Verificação | Observado |
|---|---|
| Uma execução por slot | Slots 05:00, 06:00 e 07:00 UTC: 3 linhas em `agent_runs` com `trigger = 'schedule'`, 3 `slot_at` distintos. As execuções das 05:00 e das 07:00 foram assumidas pelo app B, a das 06:00 pelo app A (B estava parado nessa); nenhum slot rodou duas vezes |
| Identidade | O gateway registrou o service principal do app como solicitante de toda execução, com `usage_context` `ai_prism_run_kind = scheduled`, `ai_prism_agent_id`, `ai_prism_agent_run_id` e `ai_prism_app` (sem e-mail). `system.serving.endpoint_usage` mostrou as linhas cerca de uma hora depois das chamadas; confira de novo antes de concluir que não há nada |
| Custo | Uma linha do ledger por execução com `kind = 'scheduled'`, o e-mail do dono e o chat da execução (`session_id`); o taxímetro (`GET /api/usage/summary`) as incluiu. Um prompt minúsculo no modelo mais barato do catálogo custou 0,00022 USD por execução |
| Auditoria | `admin_audit` tem linhas `agent.approve`, `agent.run.start` e `agent.run.finish`. Campos vistos em `details`: a linha de aprovação tem `days`, `hash` e `expiresAt`; a de início da execução tem `runId`, `slotAt` e `trigger`; a de fim tem `runId`, `status`, `trigger`, `disabled` e `errorCode`; `target` é `agent:<id>`. Nenhuma linha traz texto de mensagem (a linha de auditoria do próprio revoke não foi coletada) |
| MCP pessoal | Um serviço de classe `per_user` é recusado ao salvar o agente (`mcp_class_refused`); um serviço `shared` ou ausente dá `mcp_not_in_catalog`; uma referência no estilo de conexão pessoal dá `tool_unknown`. Forçar a linha por fora da API também não funciona: um `UPDATE` que pôs um serviço `per_user` na definição de um agente aprovado (mesmo como a identidade admin sem usuário) devolveu a linha a `draft` com a aprovação limpa, e executar agora respondeu `409 not_approved` sem criar execução. O caminho `sp_no_user_credentials` em tempo de execução **não** foi exercitado ao vivo |

**Uma réplica que para no meio de uma execução.** Parar um app que segurava uma execução não gravou uma linha
`cancelled/shutdown`: a linha ficou `running` até a lease (120 s) expirar **e** uma réplica sobrevivente acordar. Esse
despertar não é imediato: o agendador dorme até `AGENT_SCHEDULER_MAX_SLEEP_MS` (padrão 15 minutos; o atraso observado é
coerente com esse sono, mas a causa não foi isolada), e a execução foi registrada como `failed/lease_expired` 14 minutos e 48 segundos
depois de começar. Ela não foi repetida, e o slot seguinte rodou no app sobrevivente. Duas consequências para o
operador: uma linha de execução pode aparecer como `running` por até cerca de 15 minutos depois que o app morreu
(reduzir `AGENT_SCHEDULER_MAX_SLEEP_MS` deve encurtar isso; não testado), e a chamada ao modelo que estava em andamento
foi cobrada pelo gateway (3.145 tokens de saída em `system.serving.endpoint_usage`) mas não gravou linha no ledger,
então o taxímetro subestima o gasto de uma execução interrompida. `lease_expired` conta para o desligamento após três
falhas seguidas.

**O Lakebase suspende: não demonstrado.** O endpoint estava com o tempo de suspensão padrão do bundle (`600s`). De 05:18
a 05:55 UTC (37 amostras de um minuto, só chamadas do plano de controle, nenhum agente a executar) ele informou `ACTIVE`
em todas, mais do que o tempo configurado. O agendador rodava em um app e uma aba de navegador abriu esse app às 05:42 e
às 05:56, então a prova de "suspende entre as verificações" **não** foi obtida: as leituras periódicas do agendador ou a
aba o mantiveram acordado, e os dois não foram separados. Planeje a computação do Lakebase como se ela não escalasse a
zero enquanto um app com `AGENTS_ENABLED=1` estiver rodando, até que uma medição limpa diga o contrário.

**Monitorar.** O agendador registra uma linha por assunção e por resultado de execução. No banco (como o papel dono):

```sql
-- as execuções do último dia
SELECT id, agent_id, trigger, slot_at, status, error_code, started_at, finished_at, cost_usd
  FROM ai_prism.agent_runs WHERE created_at > now() - interval '1 day' ORDER BY id DESC;
-- o que o agendador gravou na auditoria
SELECT at, action, target, details FROM ai_prism.admin_audit WHERE action LIKE 'agent.%' ORDER BY id DESC LIMIT 50;
```

e para o lado faturado (as tabelas de uso têm atraso de cerca de uma hora):

```sql
SELECT request_time, requester, usage_context
  FROM system.serving.endpoint_usage
 WHERE usage_context['ai_prism_run_kind'] = 'scheduled' AND request_time > current_timestamp() - INTERVAL 1 DAY;
```

**Desativar e reverter, do menos ao mais drástico.**

1. Revogar ou desativar um agente: o revoke de um administrador define `enabled = false`, limpa `next_run_at` e grava
   `disabled_reason = 'revoked'` na hora (visto na resposta da API). Que o slot seguinte então **não** rodou **não foi
   verificado**: o banco descartável expirou antes de o slot das 08:00 UTC poder ser lido.
2. Desligar o recurso em Configurações (suave: nada novo é assumido nem ativado).
3. Remover `AGENTS_ENABLED` e republicar (duro: sem agendador, as rotas respondem 404).
4. Voltar à versão anterior; o esquema permanece. A migração `0015_agents` para baixo apaga todas as definições e
   execuções e **não** é uma reversão de rotina.

### 6.16 MCP Apps: o que a verificação ao vivo mostrou

O MCP Apps fica desligado até um administrador ligá-lo (`docs/mcp-apps.md`). Em 2026-11-23 um app de teste construído do
mesmo commit foi publicado em um workspace e verificado pelo proxy do Databricks Apps e pelo Unity AI Gateway. Parte da
pergunta foi respondida; o resto está marcado como **não verificado**.

| Pergunta | Resultado |
|---|---|
| O Unity AI Gateway repassa a capacidade `extensions`, o `_meta` das tools e o `resources/read` de um servidor MCP App? | **Sim, os três.** Um servidor MCP App de teste (hospedado como Databricks App, registrado como serviço MCP do Unity Catalog sobre uma conexão OAuth M2M) recebeu `initialize` com `extensions["io.modelcontextprotocol/ui"].mimeTypes = ["text/html;profile=mcp-app"]`, o `tools/list` manteve `_meta.ui.resourceUri` e `visibility`, e o `resources/read` devolveu o HTML `text/html;profile=mcp-app`. A montagem exigiu uma permissão: o service principal do próprio app de teste precisa de `CAN_USE` nesse app, senão o proxy do Apps responde 401 e o gateway informa `-32006` |
| O app consegue capturar uma View desse serviço? | **Não com essa montagem.** O serviço usa uma conexão OAuth M2M, então sua credencial é uma identidade compartilhada; a regra de admissão do app o classifica como `shared` (aqui `unverified`, porque os metadados não puderam ser lidos) e não oferece ao modelo nenhuma de suas ferramentas, e um turno de chat que pediu a ferramenta respondeu que ela não estava disponível. Falta um serviço com credencial por usuário ou com a própria identidade Databricks de quem chama para ver a captura de ponta a ponta; isso não foi tentado |
| O proxy do Apps mantém nossos cabeçalhos de resposta? | **Sim, para a View.** Um registro de View foi armazenado (inserido no banco de teste, porque a credencial M2M do fixture impede que um turno de chat capture uma) e aberto no Chromium headless dentro de um iframe `sandbox="allow-scripts allow-forms"` pelo proxy do Apps. A resposta foi `200` (a rota responde 400 sem `Sec-Fetch-Dest: iframe`, então o navegador o enviou) e seu `Content-Security-Policy` (começando por `sandbox allow-scripts allow-forms; default-src 'none'; ...; frame-ancestors 'self'`), `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy`, `Cache-Control: no-store` e `Content-Type` foram idênticos, byte a byte, ao que o próprio código do app calcula para esse registro; o `Content-Security-Policy-Report-Only` do app inteiro não apareceu na View, como previsto. O proxy não acrescentou nenhum cabeçalho de segurança; `X-Content-Type-Options: nosniff` também estava presente (sua origem, proxy ou middleware global do app, não foi isolada). De dentro do quadro, `window.parent.document` gerou um `SecurityError` |

**Hospedar um servidor MCP no Databricks Apps.** A conexão do Unity Catalog que fica na frente do servidor se autentica como
um principal; esse principal precisa de `CAN_USE` no Databricks App que hospeda o servidor. Com uma conexão OAuth M2M esse
principal é o service principal do próprio app hospedeiro, que **não** está na lista de acesso do app por padrão: dê a ele
`CAN_USE` nesse app, ou o proxy do Apps responde 401 e o gateway informa `-32006` ("rejeitou a credencial desta conexão").
Visto ao vivo; a permissão resolveu.

**Desfecho.** O gateway repassa o que o MCP Apps precisa e o proxy não mexe nos cabeçalhos da View, então não é preciso nem o
desfecho "sai desligado porque o gateway não repassa" nem a origem de sandbox dedicada. O recurso continua saindo desligado por
padrão, como projetado. O que esta verificação não cobriu: capturar uma View em um turno de chat real (exige um serviço com
credencial por usuário ou com a identidade Databricks de quem chama) e a View rodando sua ponte dentro de uma conversa real.

---

### 6.17 CSP de saída (2.0.0): permitir uma origem, interruptor de emergência, ler os logs

A partir da 2.0.0 o navegador carrega imagens, fontes, estilos, mídia, conexões e frames apenas do próprio app (mais `data:` e `blob:`). Um texto que o modelo ou uma ferramenta escreve em uma resposta, documento ou deck (`![x](https://host/p.png?d=<dados>)`) não consegue mais fazer o navegador chamar um host de fora sem nenhum clique. Versões anteriores à 2.0.0 não têm essa proteção: a resposta para "estamos expostos?" é **atualizar para a 2.0.0**.

**Permitir uma origem (um design system que usa mesmo uma fonte ou imagem remota).**
- **Cartão de admin, sem novo deploy:** Configurações > Administradores > *Origens externas de recursos*. Adicione uma origem `https://host[:porta]` (sem curinga, caminho, endereço IP nem host da Databricks) e salve. A mudança chega a todas as réplicas em cerca de 15 s e vale para páginas carregadas depois disso. Cada mudança entra na trilha de auditoria de admin (`egress.settings`).
- **`app.yaml`, para infraestrutura como código:** `EXTERNAL_ASSET_ORIGINS` (origens separadas por espaço ou vírgula). É um piso: o cartão soma a ele e não consegue removê-lo. Uma entrada inválida é descartada, nunca emitida.
- Uma origem permitida abre **só** `img-src`, `font-src` e `style-src`. Nunca abre `connect-src`, `media-src`, `frame-src`, `default-src` nem `script-src`. Tudo que uma origem permitida recebe em uma URL pode ser lido por quem a opera; adicione só hosts que a sua organização controla, nunca hospedagem compartilhada nem serviços de formulário ou de script. Um design system que precisa de uma biblioteca de script deve embuti-la no zip.

**Interruptor de emergência.** `CSP_EGRESS=report` no `env` do `app.yaml` e redeploy **do mesmo build** (sem rebuild; o `config.env` do bundle não chega ao app). O valor precisa ser exatamente `report`: qualquer outro (`Report`, `report `, um erro de digitação) mantém a CSP aplicada e grava um aviso na subida. Ele remove só a parte do navegador: as diretivas de saída e de script saem do cabeçalho aplicado e a política Report-Only continua vigiando. Ele **não** desliga as outras camadas, que seguem ligadas: o marcador de imagem externa no chat e nos documentos, o sanitizador de decks (ao salvar e ao ler), a regra de URL do `web_fetch` e a regra do prompt de sistema. Use por pouco tempo, corrija a causa (em geral, uma origem a permitir) e remova.

**Ler os logs** (`databricks apps logs <app> -p <PROFILE>`; cada linha é um objeto JSON, veja o [§2](#2-logs)):

```bash
# o navegador bloqueou um carregamento (enforce) ou bloquearia (report): só diretiva e origem, nunca caminho nem query
grep -o '{"ts".*}' app.log | jq -r 'select(.msg | startswith("csp report:")) | .msg | sub("^csp report: "; "") | fromjson | [.disposition, .directive, .blocked, (.document // "")] | @tsv' | sort | uniq -c | sort -rn

# o servidor removeu ou recusou uma referência externa: superfície, tipo e host
grep -o '{"ts".*}' app.log | jq -r 'select(.msg | contains("egress_blocked")) | .msg | fromjson | [.surface, .kind, (.hosts | join(","))] | @tsv' | sort | uniq -c | sort -rn
```

- `csp_violation` (`csp report: {...}`): `directive` (`img-src`, `font-src`, `style-src`, `script-src`...), `blocked` (a origem, ou `inline`, `eval`, `data`, `blob`; cortado em 120 caracteres, então uma origem muito longa pode ser truncada, sem marcador), `document` opcional (`about:srcdoc` para um frame) e `disposition` (`enforce` ou `report`). Há limite por usuário (`CSP_REPORT_PER_MIN`, padrão 60). Uma origem `blocked` recorrente vinda de um design system é o sinal para permiti-la; um host desconhecido que aparece logo depois de um turno do modelo é a tentativa que esta versão impede.
- `egress_blocked`: `surface` (`answer`, `deck`, `document`, `web_fetch`), `kind` (`image`, `link`, `css`, `handler`, `url`), `hosts` (só nomes de host), `count`, `route` e `truncated` quando um teto de tamanho foi atingido. Há limite por usuário (`EGRESS_LOG_PER_MIN`, padrão 60; `0` = sem limite). `request_id` e `user_hash` vêm da requisição, então a linha se liga ao turno sem carregar o conteúdo.

**Argumentos de ferramentas (o que a regra do navegador não cobre).** A CSP protege o navegador. Uma ferramenta roda no servidor e pode enviar o que o modelo lhe dá:
- Mantenha restritiva a **política de rede serverless** do workspace, para que a ferramenta Python (função do UC) não tenha rede de saída. O app não consegue verificar isso por você.
- Revise quais **ferramentas MCP externas** podem escrever ou publicar (postar mensagem, criar ticket, enviar e-mail, subir arquivo) e desative as que não são necessárias (as conexões MCP e a política de ferramentas em Configurações). Um conteúdo que o modelo leu pode pedir que ele as chame.
- A **busca web** envia a consulta ao provedor que o admin escolheu ([web-search.md](web-search.md)). O `web_fetch` só abre uma URL que um usuário digitou ou que um resultado de `web_search`/`web_fetch` listou; outros resultados de ferramenta (Genie, MCP, arquivos) não contam.

**Resíduo conhecido.** Script inline em um frame isolado (cartões de design system, slides) ainda pode abrir uma conexão WebRTC (um pacote STUN chegou a um listener de loopback em uma sonda no Chromium). A navegação do frame para um host de fora é bloqueada por `frame-src`. Fechar o WebRTC exige esses frames em origem e política próprias (previsto para a 2.x).

### 6.18 Roteador de intenção (2.0.0): `INTENT_ROUTER` e o endpoint OpenJev

O turno decide sobre o que ele trata (deck, documento, planilha, imagem, dados da empresa) com um classificador Haiku nos turnos que os regex não conseguem ler ([web-search.md](web-search.md) e a política de ferramentas não mudam). O roteador também pode consultar o OpenJev (Qwen3.5 4B no System One), um modelo pequeno de decisão que responde perguntas de sim/não em uma única requisição em lote (cerca de 0,3 s, cerca de US$ 0,04 por 1.000 turnos).

| Variável | Valores | Efeito |
|---|---|---|
| `INTENT_ROUTER` | `race` (padrão), `shadow`, `haiku` | `race`: os dois saem juntos; quando o OpenJev está confiante, as regras dele decidem e a requisição ao Haiku é abortada, senão o Haiku decide; se os dois falham, decidem os regex. `shadow`: o Haiku continua decidindo; o OpenJev roda em paralelo, nunca é aguardado e só escreve o evento de telemetria `intent_router`. `haiku`: só o classificador Haiku, como antes (a reversão). Qualquer outro valor vale `haiku`. |
| `INTENT_OPENJEV_ENDPOINT` | padrão `system.ai.openjev-qwen35-4b` | O modelo System One usado por `shadow` e `race`. Valor vazio desliga o OpenJev. Se o workspace não tem o endpoint (HTTP 404), o roteador registra uma linha `intent router: OpenJev endpoint not found`, usa o Haiku e tenta de novo após 10 minutos. |

`race` é o padrão, então uma instalação nova funciona sem configurar nada (re-score offline em 40 itens held-out: race 40/40, igual ao Haiku, recall de deck nos pedidos multi-rota 7/7). Para reverter, defina `INTENT_ROUTER=haiku` no `env` do `app.yaml` (a linha comentada já está lá) e faça o redeploy do mesmo build; não há migração, e isso é todo o rollback.

- **Falhas são registradas:** um erro HTTP, timeout, erro de rede ou resposta ilegível do OpenJev escreve um aviso `intent router: OpenJev <tipo>; the Haiku classifier decides this turn` por tipo a cada 10 minutos (nunca a mensagem), e o turno segue com o Haiku.
- **O que ele nunca faz:** remover uma ferramenta habilitada ou a busca na web. O veredito do OpenJev sobre ferramentas e web é uma dica gravada na telemetria, nada além disso.
- **Ledger:** cada chamada ao OpenJev é uma linha `intent_openjev` (entrada US$ 0,042 por 1M de tokens, saída 0). O modelo não é de chat e nunca aparece no seletor. A chamada não leva `usage_context`, então não entra no escopo por app do dashboard de custos.
- **Telemetria:** um span `intent_router` por turno classificado, com `mode`, `gate`, `regex`, `haiku`, `openjev_probs`, `resolved`, `confident`, `chosen_source` (`openjev`, `haiku` ou `regex`), `ms_openjev`, `ms_haiku`, `haiku_empty`. Leva só probabilidades e decisões, nunca o texto da mensagem.
- **Antes de `race` virar o padrão:** compare `resolved` com `haiku` no shadow (concordância nas políticas de artefato, parcela de turnos `confident`, p95 de `ms_openjev`).

### 6.19 Geração de imagem: chave geral e o conjunto habilitado

O modelo de imagem de um turno é sempre um que o admin habilitou (Configurações → modelos): a escolha do cliente, senão a salva do usuário, senão o padrão da organização (`databricks-gemini-3-1-flash-image`), senão o primeiro habilitado; um id desabilitado nunca vai ao gateway. Quando o cliente indica um modelo de imagem que não está mais habilitado (seletor desatualizado), o turno não falha: usa o fallback acima e acrescenta uma linha curta à resposta (`O modelo de imagem X não está mais disponível; usei Y.`, enviada também como evento `notice`; X só aparece quando o id pedido é um modelo do catálogo, senão a linha diz "o modelo de imagem solicitado", então nenhum texto da requisição chega à resposta salva; um `imageModel` que não seja texto ou seja longo demais é ignorado) no chat, no continuar e no regenerar. Se o admin desabilitar todos os modelos de imagem, a geração de imagem fica desligada (sem fallback curado); uma falha ao ler o catálogo também não oferece modelo de imagem naquele turno. `PUT /api/image-models/selected` responde 400 para um id fora do conjunto habilitado.

`IMAGE_GENERATION=off` (literal exato, no `env` do `app.yaml`; é lido a cada requisição) desliga a geração de imagem: a tool `generate_image` não é oferecida e `GET /api/image-models` devolve lista vazia. Qualquer outro valor, ou ausente, mantém ligada.

### 6.20 Exportação do resultado completo da Genie: `GENIE_FULL_EXPORT` e a verificação P1b

"Baixar o resultado completo (CSV)" de uma resposta da Genie One executa de novo o SQL que a Genie rodou, como a pessoa que clica, e transmite o resultado inteiro (a própria Genie entrega ao app só 50 linhas de amostra). Ela sai **desligada**: nem o `app.yaml` nem o bundle a definem, então um novo deploy não a oferece até que um operador decida.

`GENIE_FULL_EXPORT=on` (literal exato `on`, sem espaços nas pontas, qualquer caixa, no `env` do `app.yaml`, depois republique: é lido a cada requisição) a liga. Ausente, vazio, `off` ou qualquer outro valor a mantém desligada: as quatro rotas de exportação respondem 404 como se não existissem, e o payload das mensagens não traz `exportRefs`, então o cliente não tem o que mostrar. Exige que o usuário tenha CAN USE no warehouse `SQL_WAREHOUSE_ID` e SELECT nas tabelas da consulta; `GENIE_EXPORT_MAX_BYTES` só pode baixar o teto de 1 GiB.

Só respostas do Genie One são exportáveis: uma resposta que rodou SQL pelo Genie One. Um turno respondido por um Genie space (a ferramenta Genie por espaço) não oferece a exportação completa; ali o link direto para a Genie continua sendo o caminho para o resultado completo.

O statement roda com o token do usuário trocado pelo escopo somente leitura `sql:restricted-query` em `/oidc/v1/token`. A troca foi medida com um token OAuth de usuário, **não** com o token on-behalf-of de um app implantado, então confira uma vez no deploy real (P1b) antes de deixar o recurso ligado:

1. Faça o deploy com `GENIE_FULL_EXPORT=on`, pergunte à Genie One algo que devolva uma tabela e inicie uma exportação (`POST /api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export`).
2. Leia a resposta e o log:

| Resultado | Significado | Ação |
|---|---|---|
| `202`, depois o status vira `ready` e o arquivo baixa | O workspace aceita o token on-behalf-of do app para `sql:restricted-query`. | Deixe ligada. |
| `503` `readonly_unavailable`, e a linha de log `genie_readonly_exchange_failed` com o status HTTP e o código de erro OAuth | A troca foi recusada. Nenhum statement foi enviado (nunca há retorno ao token do próprio usuário). | Volte `GENIE_FULL_EXPORT` para `off` e republique; "Abrir na Genie" continua. Informe o status e o código de erro OAuth. |
| `202`, `ready` em segundos, e depois o pedido do arquivo responde `502` com `genie_export_file_failed (link_invalid: scheme_<classe>, upstream_status=200)` no log | O workspace respondeu ao pedido do chunk com 200 e um link que não é `https`. `<classe>` é a classe do esquema do link, de uma lista fixa (`https`, `http`, `dbfs`, `s3`, `relative`, `other`); o valor nunca é registrado. Só links pré-assinados `https` são uma forma documentada da Statement Execution API, e `http` nunca é buscado como veio; veja o parágrafo sobre links `http` abaixo. | Reporte a classe da linha de log; não desligue o recurso só por isso, a exportação em si rodou. Veja a tabela de etapas abaixo. |
| `409` `not_exportable` | A resposta não tem o que exportar (o statement da Genie não teve sucesso, ou não é uma consulta única), ou o Databricks recusou o statement na sessão somente leitura. | Nenhuma: esperado para essa resposta. |

A linha de log traz só o motivo, o status HTTP e o código de erro OAuth, nunca um token. Para desligar a exportação a qualquer momento, remova a variável ou use `off`, e republique.

**O caminho do download e seus modos de falha.** `GET /api/full-exports/:id/file` é o último passo: para cada pedaço (chunk) do resultado o app pede ao workspace um link novo com o token da própria pessoa (`GET /api/2.0/sql/statements/{id}/result/chunks/{n}`; o token somente leitura é recusado aí), depois busca esse link pré-assinado no armazenamento em nuvem **sem** cabeçalho `Authorization` e envia os bytes ao navegador. Uma falha antes do primeiro byte responde `502 {"error":"failed"}` (um erro de rede do workspace no link do chunk continua respondendo `500`) e grava exatamente uma linha `warn`, `genie_export_file_failed (<etapa>[: <código>, upstream_status=<n>])`. O `status` dela é o status HTTP que o app responde; `upstream_status` é o que o workspace ou o armazenamento disse, quando diferem. O código é um de uma lista fixa (`NOT_FOUND`, `PERMISSION_DENIED`, `ECONNRESET`, `ENOTFOUND`, ...) ou `other`; a linha nunca traz um link, uma assinatura, um token, SQL ou o texto de mensagem do outro lado:

| Etapa no log | Significado | O que verificar |
|---|---|---|
| `chunk_link` (status, código de erro) | O workspace recusou dar o link do chunk (por exemplo `NOT_FOUND` para um statement fechado ou inexistente, 4xx/5xx). | O id do statement e o escopo do token do usuário (`sql`); tente a exportação de novo. |
| `chunk_link_network` (código de erro) | O app não alcançou o host do workspace. | A política de rede de saída do app para `DATABRICKS_HOST`. |
| `link_invalid` (`no_link`; `scheme_<classe>` ou `malformed_<classe>`, classe entre `https`, `http`, `dbfs`, `s3`, `relative`, `other`; para `http`, `scheme_http_host_<classe-do-host>` ou `scheme_http_port`) | O workspace respondeu sem um link `https` utilizável. A classe diz o que veio no lugar (nunca o valor). Para um link `http`, `<classe-do-host>` diz para qual host ele apontava: `ip`, `localhost` ou `other` (não é um host de armazenamento em nuvem conhecido), para que a próxima sonda revele o host sem o log imprimi-lo. | Reporte o código: o formato da resposta não é o link `https` pré-assinado documentado. |
| `storage` com `redirect` (`storage: redirect, upstream_status=<3xx>`; `storage: upgraded_https:redirect, upstream_status=<3xx>` para um link promovido) | O armazenamento respondeu ao link pré-assinado com um redirecionamento. O app nunca segue um (poderia sair do host verificado ou cair para `http`) e recusa o download. | Reporte o status: o link pré-assinado deve ser respondido diretamente pelo host de armazenamento. |
| `storage` / `storage_network` com `upgraded_https` (`storage: upgraded_https, upstream_status=<n>`; `storage_network: upgraded_https:<código>`) | O link veio como `http`, foi promovido a `https` (abaixo) e essa busca falhou. Qualquer outra falha de armazenamento não leva a marca. | A promoção não funcionou para este host: reporte o status ou o código; confira se o host de armazenamento aceita https a partir da rede do app. |
| `storage` (status) | O armazenamento recusou o link pré-assinado (um 403 é tentado de novo uma vez com link novo). | O firewall de armazenamento ou a política de rede do workspace deve permitir o endereço de saída do app para o host de armazenamento. |
| `storage_network` (código de erro como `ENOTFOUND`, `ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`) | O app não conseguiu conectar ao armazenamento em nuvem. | A política de rede de saída do app: o host de armazenamento dos links do resultado precisa estar acessível. |
| `stream` / `stream_broken` | O corpo quebrou antes / depois do primeiro byte. | Tente de novo; se repetir, reporte o código. |

Os links apontam para o armazenamento em nuvem, não para o host do workspace, e expiram cerca de 15 minutos depois de emitidos.

**Links `http`.** Um link pré-assinado assina host, caminho e query, não o esquema; por isso, quando o workspace entrega um link com esquema `http`, o app não o busca como veio nem o recusa às cegas: se o host do link é um host de armazenamento em nuvem conhecido (correspondência exata de sufixo no hostname já interpretado: `*.amazonaws.com`, `*.blob.core.windows.net`, `*.dfs.core.windows.net`, `storage.googleapis.com`, ou o próprio host do workspace), troca apenas o esquema para `https` (mesmo host, caminho e query; um `:80` explícito é removido) e busca esse endereço, ainda sem `Authorization`, com a mesma nova tentativa única após um 403. Qualquer outro caso (endereço IP, `localhost`, um host parecido como `evil.amazonaws.com.attacker.io`, um host desconhecido ou uma porta fora do padrão) é recusado como `link_invalid` com `scheme_http_host_<classe-do-host>` (`ip`, `localhost`, `other`) ou `scheme_http_port`, e nada é buscado. O log nunca traz o link nem o host.

### 6.21 Host de renderização de slides: `DECK_VISUAL_REVIEW` e o navegador headless

A revisão de decks (2.0.0) mede cada slide num navegador de verdade no servidor, para ler o mesmo layout que a pessoa vê. O host de renderização (`server/slideRender/`) é dono desse navegador. Ele sai **ligado**: o `app.yaml` define `DECK_VISUAL_REVIEW` como `full`, então um app deployado revisa todo deck gerado. Um administrador desliga colocando `off` no `env` do `app.yaml` (ou `check` para só as verificações de geometria e contraste, sem a passada de visão) e fazendo o deploy de novo; com `off` nada é iniciado e nada é baixado em tempo de execução. O padrão vem do `app.yaml`: o código do servidor trata a variável ausente como `off`, então um servidor de desenvolvimento local, ou um deploy cujo `app.yaml` não tenha essa entrada, roda sem revisão.

`DECK_VISUAL_REVIEW` aceita `off` (o que o servidor faz quando ela está ausente; qualquer outro valor também significa off), `check` (só verificações de geometria e contraste) ou `full` (verificações mais uma passada de visão por slide; o padrão do `app.yaml`). Mude no `app.yaml` e faça o deploy de novo. Ligada, cada slide gerado é renderizado e verificado assim que fica completo, corrigido pelo modelo do próprio deck quando o verificador acha algo (a correção só é mantida se a nota melhora de verdade, nunca tira nem inventa um número e nunca mexe numa imagem do design system) e olhado uma vez pelo modelo rápido de visão (`full`). O deck nunca é bloqueado: o que não dá para corrigir é entregue e informado. As chamadas de modelo da revisão entram no razão com o tipo `deck_review` e contam nos orçamentos.

Cada limite tem padrão e teto, e se define no `env` como o modo: `DECK_REVIEW_LINT_FIXES` (2 por slide, máx. 4), `DECK_REVIEW_VISION_FIXES` (1 por slide, máx. 2), `DECK_REVIEW_FIX_CALLS` (24 chamadas de correção por deck, máx. 100), `DECK_REVIEW_TAIL_MS` (90000: quanto a revisão pode durar depois que o último slide é gerado, máx. 600000) e `DECK_REVIEW_MAX_TOKENS` (400000 tokens de chamadas da revisão por deck, máx. 5000000). Um valor que não seja inteiro positivo é ignorado. Os limites são aplicados antes de cada chamada: uma chamada de modelo reserva seus tokens (uma estimativa conservadora da entrada, com margem de 25%, mais uma saída limitada) antes de começar, a requisição leva esse limite de saída como `max_tokens`, slides concorrentes nunca admitem mais do que resta, uma chamada cuja entrada estimada mais a saída mínima útil já não cabe é recusada e o prazo da cauda aborta as chamadas ainda em andamento. O uso real é sempre registrado quando o gateway o devolve (nunca cortado), e uma resposta com uso ausente ou parcial é cobrada pela reserva inteira. O provedor conta a entrada por conta própria, então o teto de tokens não é absoluto: a única forma de passar dele é uma estimativa de entrada baixa demais. O excesso é no máximo a soma dos erros de estimativa de entrada das chamadas em andamento naquele momento (até 4 workers de slide ao mesmo tempo), e depois de atingido o teto nenhuma outra chamada é admitida. Uma revisão com qualquer achado restante, ou com algum slide não verificado, é registrada como `incomplete` na versão.

`DECK_FIT` (ligado por padrão; `off`, `0`, `false` ou `no` desligam) faz o host de renderização ajustar cada slide por conta própria, na página que renderiza, antes que o verificador o leia: fonte e espaçamento menores até um piso legível (18 px no corpo e 13 px em qualquer texto no palco de 1280×720) e figuras de gráfico redesenhadas no tamanho da sua caixa, nunca escaladas. Roda na primeira renderização de cada slide e de novo a cada correção que o modelo propõe, não custa nenhuma chamada de modelo e deixa o resultado no slide como estilos inline e uma marca `data-prism-fit`, então um slide ajustado renderiza igual com o ajuste desligado. Com `DECK_FIT=off` a revisão é exatamente o que era. A linha de revisão do Studio informa quantos slides foram redimensionados para caber.

**Custo e limites conhecidos do padrão (2.0.0).** Medido em 60 decks gerados (10 prompts, 2 sistemas de design, 3 execuções, `databricks-claude-sonnet-5-5`): um deck custa cerca de US$ 0,29 com a revisão contra cerca de US$ 0,15 sem ela, e as chamadas `deck_review` são cerca de metade disso. Os tokens por deck sobem de 66% (sistema de design de controle) a 96% (sistema de design de referência). A revisão leva o estouro de texto a zero em 97% a 100% dos decks, mas **não** atinge as outras metas: os achados de contraste chegam a zero em apenas 13% (referência) e 50% (controle) dos decks, contra a meta de 95%; o primeiro elemento visível continua levando cerca de 14 s, que é latência do modelo antes do primeiro token do slide, não da revisão; e um logo claro sobre fundo claro não é detectado por nenhuma regra. A maioria dos decks termina a revisão como `incomplete` (um achado fica e é informado, nunca escondido). Se esse custo não for desejado, use `off`.

O que o host faz, e os limites que importam:

- **Preguiçoso e limitado.** O navegador inicia no primeiro render, nunca no boot. No máximo 2 páginas renderizam ao mesmo tempo, 16 esperam na fila e o 19º trabalho é recusado na hora (o slide fica como não revisado, o deck é entregue). Cada trabalho tem 10 s. O navegador fecha após 5 min parado.
- **Offline.** Cada trabalho roda num contexto novo: toda requisição é abortada, service workers ficam bloqueados e o documento traz uma política (`default-src 'none'`) que impede scripts e handlers da página. Fontes e imagens precisam estar embutidas (`data:`) para valer.
- **Nenhum segredo no navegador.** O processo filho recebe só `PATH`, `HOME`, `TMPDIR`, `LANG`, `LD_LIBRARY_PATH` e o caminho de fontes: nenhum token, nenhum `DATABRICKS_*`, nenhum `PG*`. O sandbox do Chromium continua ligado.
- **Quedas.** Um navegador que cai é reiniciado após um recuo (250 ms, dobrando, até 5 s). Três quedas ou falhas de início em 5 min abrem um disjuntor: a renderização fica desligada por 10 min e depois tenta de novo.
- **Indisponível não é erro.** Se o navegador não consegue iniciar, `available()` é falso e a revisão informa `renderer_unavailable`; o deck é entregue do mesmo jeito.

No Databricks Apps (x86_64, sem navegador no sistema) o host usa `@sparticuz/chromium` (cerca de 60 MB instalados do npm, cerca de 190 MB descompactados em `/tmp` no primeiro uso). O spike S0 mediu o sandbox real funcionando (namespaces de usuário disponíveis), cerca de 110 ms por slide e 230 MB (PSS) para 2 páginas. O host define `AWS_EXECUTION_ENV` sozinho antes de carregar o pacote, o que o faz descompactar as bibliotecas de sistema que o Apps não tem, e apaga um `/tmp/{chromium,al2023,fonts}` velho deixado por um início anterior sem elas. O `/tmp` é pequeno, então o host roda com `--disable-dev-shm-usage` e nunca grava capturas em disco. Em qualquer outro lugar usa o Chromium do Playwright ou, se faltar, o Google Chrome instalado. `SLIDE_RENDER_BROWSER` (`sparticuz`, `playwright` ou `chrome`) força um deles.

Se o primeiro render num deploy novo responder `renderer_unavailable`, leia a linha de log `slide_render_unavailable` (a causa, nunca o texto do slide). As causas usuais são uma biblioteca ausente (a descompactação não rodou) ou uma plataforma sem namespaces de usuário; não existe chave que desligue o sandbox em produção.

### 6.22 Central de Observabilidade (2.0.0): o que os admins veem e fazem

A Central de Observabilidade é uma página de admin que mostra o que acontece na plataforma sem mostrar o que as pessoas escreveram.
Tem quatro abas: **Atividade**, **Compartilhamentos**, **Aprovações de agentes** e **Auditoria**.

**Quem abre e como.** Somente administradores. O menu da conta tem uma entrada **Observabilidade** para admins (clique no seu nome ou avatar;
o menu mostra um chevron, e um ponto enquanto houver aprovações de agentes pendentes); quem não é admin não tem a entrada. A página fica em `#/observability` e cada aba em
`#/observability/<aba>` (`activity`, `shares`, `agentApprovals`, `audit`). Quem não é admin e abre o link à mão vê o painel
**Apenas administradores** e nada mais: o servidor responde `403` a `GET /api/admin/observability/meta` e a página não faz outra
requisição. Uma aba desconhecida ou oculta na URL cai na primeira aba visível.

**Somente metadados.** Os admins veem contagens, tipos, e-mails e datas, nunca o título nem o conteúdo de um chat ou de um artefato. A
página diz isso sob o título. Em Atividade, Compartilhamentos e Auditoria o banco garante: essas leituras passam por funções
`SECURITY DEFINER` de colunas fixas que não devolvem nenhuma coluna de conteúdo. Uma exceção deliberada: para decidir sobre um
pedido de compartilhamento de agente, o admin vê a **definição** da versão exata do agente que está aprovando (grafo e
configurações), para aprovar o que leu. É só a definição do agente: nunca uma execução, um chat, uma saída ou um artefato.

| Aba | O que mostra | Origem |
|---|---|---|
| **Atividade** | Totais do período (usuários ativos, chats, turnos, artefatos criados e editados, imagens, chamadas e erros de ferramentas, chamadas de modelo, tokens, custo estimado, chamadas sem preço), turnos por dia, uma tabela dos 100 primeiros usuários (por custo e depois turnos) e quebras por tipo, modelo, ferramenta e tipo de artefato. O período é de 7, 30 (o padrão) ou 90 dias, ou um intervalo livre de no máximo 90 dias que termina hoje ou antes. | `GET /api/admin/observability/activity?from=&to=` |
| **Compartilhamentos** | Todo compartilhamento da plataforma: dono, destinatários, tipo do item, versões, acesso, validade, criação, status e última visualização. Filtre por status (`active` por padrão, `expired`, `revoked`, `all`) e pelo e-mail completo do dono. Nenhum título, token ou snapshot é devolvido. | `GET /api/admin/shares?status=&owner=&limit=&cursor=` |
| **Aprovações de agentes** | A fila de agentes do Studio cujo dono pediu para compartilhá-los com todo o workspace ou toda a conta: aprovar, rejeitar ou revogar. | `GET /api/admin/agent-share-requests` e as rotas de decisão |
| **Auditoria** | A trilha de auditoria de admin, da mais nova para a mais antiga, filtrada por prefixo de ação (por exemplo `share.`) e por hash do ator. | `GET /api/admin/audit` (§6.8) |

- **A consulta por usuário é auditada.** Em Atividade, abrir um usuário da tabela lê `activity?user=<e-mail exato>`. O servidor grava
  uma linha `observability.user_view` (o usuário como hash com chave, nunca o e-mail, mais o período) **antes** de ler os dados. Se a
  gravação da auditoria falhar, a requisição falha e não devolve dados. A página diz "Esta consulta fica registrada na auditoria."
- **Revogar um compartilhamento.** Em Compartilhamentos, o admin revoga um compartilhamento ativo com `POST /api/admin/shares/:id/revoke`.
  É obrigatório um **motivo de 1 a 500 caracteres** (depois de aparar os espaços): motivo vazio responde `400 reason_required`, um
  motivo maior responde `400 reason_too_long`. A revogação, a notificação ao dono e a linha de auditoria `share.revoke`
  (`{ by: 'admin', reason }`) são gravadas numa só transação, então nenhuma existe sem as outras. Um compartilhamento desconhecido,
  expirado ou já revogado responde `404 share_not_found`. O dono vê "Um administrador revogou um compartilhamento seu." no sino de
  notificações (nada é enviado quando o admin revoga um compartilhamento dele mesmo).
- **Rejeitar ou revogar o compartilhamento de um agente.** Em Aprovações de agentes, rejeitar um pedido e revogar um compartilhamento
  aprovado também exigem um motivo de 1 a 500 caracteres. Cada decisão grava a linha de auditoria `agent.share.*` e a notificação ao
  dono no sino, juntas. Aprovar exige o hash que o admin revisou (`409 hash_mismatch` se o agente mudou), e um admin não decide o
  próprio pedido (`403 own_request`).
- **Selo de pendências.** O número de pedidos à espera de decisão aparece na aba **Aprovações de agentes** e na entrada da barra
  lateral (aparece a partir de 1 e mostra `99+` acima de 99). Vem de `pendingAgentRequests` em `GET /api/admin/observability/meta`
  e é atualizado a cada troca de rota e depois de cada decisão.
- **Com agentes desligados.** A aba Aprovações de agentes fica oculta, e nenhum selo aparece, se `agent_studio_enabled` ou
  `agent_broad_share_enabled` estiver explicitamente `false` nas configurações do app, ou se as tabelas de agentes não existirem. As
  outras abas não mudam, e o `meta` informa `agentApprovals: false` com `pendingAgentRequests: null`.
- **Erros.** Um período inválido ou maior que 90 dias responde `400 bad_period`, um e-mail malformado `400 invalid_user`, e uma
  consulta que passa do limite de 10 s do banco `503 activity_timeout` (a página pede um período menor). Toda resposta das rotas
  `observability` e `shares` leva `Cache-Control: private, no-store`: sucessos, erros das rotas e as recusas de admin (401, 403, 404).
  A recusa global de CSRF (403) e a de JSON malformado (400) do app acontecem antes dessas rotas e não carregam dados, então não há
  nada a guardar em cache.

**O endurecimento das leituras de admin (migração 0046, "O1").** Antes da 2.0.0 duas políticas de segurança por linha deixavam só a
flag de admin ler todo o `admin_audit` (0007) e todo o `usage_ledger` (0010). Essa flag é uma configuração por transação que o próprio
app grava, então uma flag forjada lia todas as linhas. As duas políticas deixaram de existir. As leituras de admin agora usam quatro
funções `SECURITY DEFINER` (`aip_admin_list_audit`, `aip_admin_audit_count`, `aip_admin_bootstrap_seen`, `aip_admin_ledger_rollup`)
sobre uma política, `aipo_definer_read`, que só vale dentro dessas funções. Cada função exige a flag, e todas menos a verificação do
boot exigem também uma identidade de usuário, senão não devolvem nada; nenhuma devolve coluna de conteúdo. A migração é idempotente e
tem `down`; volte o código antes de rodar o `down`, porque a versão anterior lê as tabelas cruas (§6.4).

**Os agendamentos não estão na central.** Não há aba Agendamentos na 2.0.0. O espaço existe no código, mas fica oculto por uma flag de
build, e um link para `#/observability/schedules` cai na primeira aba visível. Uma visão de todos os agendamentos com custo médio por
execução, frequência, data do último acesso e **pausa** pelo admin **não foi entregue**: vem na 2.x. Hoje os agendamentos são geridos em
outros lugares:

- Cada dono gere os próprios agentes agendados em `#/agents/schedules` (**Agentes agendados** na barra lateral e na aba Agentes), onde liga ou
  desliga um agendamento e lê o histórico de execuções (veja [agents.md](../agents.md#scheduled-agents)).
- Os admins aprovam, rejeitam ou revogam um agente agendado, e definem o teto de custo, com `GET /api/admin/agents`, suas rotas
  `approve`, `reject` e `revoke` e `PUT /api/admin/agents/settings` (§6.15).

Do que o pedido trazia, os compartilhamentos são a parte que a central lista e também permite agir hoje: o admin pode cancelar um
compartilhamento ali.

### 6.23 Eventos em tempo real (2.1.0): `EVENTS_PUSH`, `EVENTS_POLL_MS`

Toda aba aberta e visível fica sabendo, sem recarregar, que uma execução de tarefa agendada, de agente agendado ou um turno de chat em segundo plano do seu
usuário terminou: o ponto de não lido, a lista de chats e um toast. O fluxo é `GET /api/events` (server-sent events, atrás da mesma identidade do proxy do
resto de `/api`).

- **Como funciona.** O resultado da execução e uma linha de evento pequena (ids e um status; nunca texto nem títulos de chat) são gravados na mesma transação
  (`user_events`, migração 0062). A instância que produziu avisa as próprias abas em menos de um segundo. Toda instância com ao menos uma aba conectada
  também pergunta ao banco, a cada `EVENTS_POLL_MS` (padrão 3000 ms), quais dos seus usuários têm um evento mais novo; assim uma aba ligada à instância 1
  fica sabendo o que a instância 2 produziu (ADR-0032). Sem ninguém conectado nada roda e o banco nunca é tocado, então o Lakebase ainda escala a zero.
- **Reconectar não perde nada.** Cada evento tem um número de sequência por usuário, enviado como o `id:` do SSE. O navegador reconecta com `Last-Event-ID`,
  em qualquer instância, e os eventos perdidos são reenviados da tabela. As linhas ficam 7 dias e no máximo as 500 mais novas por usuário (varredura
  preguiçosa). Quem ficou para trás disso recebe `resync` e recarrega as listas.
- **Configurações.**

  | Variável | Padrão | Significado |
  | --- | --- | --- |
  | `EVENTS_PUSH` | ligado | `0` remove a rota (responde 404), para de gravar eventos e o cliente mantém os recarregamentos no foco. É o comportamento de hoje. |
  | `EVENTS_POLL_MS` | `3000` | A consulta entre instâncias. `0` é o modo de instância única: sem consulta, só a instância que produziu o evento avisa as próprias abas. Com escala horizontal, deixe o padrão. |
  | `EVENTS_MAX_CONN` | `2000` | Fluxos por instância. Acima disso a rota responde `503 events_busy`. |
  | `RATE_LIMIT_EVENTS_PER_MIN` | `30` | Conexões por usuário por minuto, por instância (`429` com `Retry-After`). |

- **Custos a conhecer.** Uma consulta pequena por instância a cada ciclo enquanto alguém está conectado. Um fluxo é rotacionado a cada 10 minutos (±20%) para
  rebalancear as conexões entre instâncias; um usuário tem no máximo 4 fluxos (o mais antigo recebe `superseded`). A aba fecha o fluxo quando está oculta ou
  parada por 10 minutos (a mesma regra do keep-alive).
- **Logs.** A cada 5 minutos, enquanto há fluxos abertos, o hub registra `events hub stats` (assinantes, usuários, consultas, entregues, resyncs). Os logs
  levam o hash do usuário, nunca um e-mail.
- **Reversão.** `EVENTS_PUSH=0` e novo deploy, ou `EVENTS_POLL_MS=0`. A migração é aditiva; o arquivo down (`0062_user_events.down.sql`) apaga as duas tabelas e a
  função de heads.

---

## 7. Escala e limites conhecidos

- **Pool do service principal:** um pool compartilhado com `max: 8` conexões
  (`POOL_OPTS` e `getSpPool`, `server/db/pool.ts`). Com muitos usuários simultâneos, as
  consultas esperam por conexão. Meça antes de aumentar o teto. O teto está no código: não
  existe variável `PG_POOL_MAX` (`PG_POOL_IDLE_TIMEOUT_MS` é a única configuração do pool lida
  do ambiente). Na execução medida da [performance.md §3](performance.md#3-resultados-de-carga),
  50 usuários virtuais mantiveram as 8 conexões abertas com no máximo 2 ativas e latência de
  leitura estável: o pool não foi o gargalo.
- **Ociosidade:** conexões ociosas são fechadas após 2 min por padrão (`PG_POOL_IDLE_TIMEOUT_MS`, de 1 s a 30 min). O Lakebase suspende
  após 10 min sem uso por padrão (variável do bundle `lakebase_suspend_timeout`, `600s`).
- **Warehouse:** 2X-Small, `max_num_clusters: 1`, auto-stop de 10 min. Aumentar o
  máximo aumenta o custo da UDF e das UC Functions.
- **Limites de entrada:** os corpos JSON têm uma classe por rota: 1 MB por padrão, 4 MB para o
  salvamento de planilha, 40 MB para a importação de design system, 46 MiB para as escritas do
  estúdio de deck com mídia; os uploads do chat vão até 80 MB e 10 arquivos. O boot AppKit lê
  todo corpo JSON até 64 MB antes da checagem por rota (`JSON_ROUTE_LIMITS`, `APPKIT_BODY_LIMIT`
  em `server/middleware/security.ts`; a tabela está em
  [security-threat-model.md C11](security-threat-model.md#5-controles-presentes)).
- **Rate limits:** por usuário e por processo, 120 requisições `/api`/min e 12 turnos/min
  (`RATE_LIMIT_API_PER_MIN`, `RATE_LIMIT_TURNS_PER_MIN`; `0` desliga). Com várias instâncias
  do app o teto se multiplica, e ele não é um teto de gasto (G4). O fluxo de eventos tem o próprio balde (`RATE_LIMIT_EVENTS_PER_MIN`, [§6.23](#623-eventos-em-tempo-real-210-events_push-events_poll_ms)).
- **Varredura de retenção:** no máximo 100.000 conversas por execução, em instruções de 500 ([§6.8](#68-retenção-instruções-da-organização-e-trilha-de-auditoria-de-admin)).
