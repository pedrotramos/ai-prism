<!-- i18n: source=RELEASE.md source-hash=973d0cc83eb3b6038643b15fdb958cfa66ecac0f status=current -->
# AI Prism 2.0.0

[English](../../RELEASE.md) · **Português (Brasil)** · [Español](../es/RELEASE.md)

A 2.0.0 é a primeira versão major desde a 1.4.0. A lista completa das mudanças está em [CHANGELOG.md](../../CHANGELOG.md); esta
página é a versão curta: o que há de novo, o que fazer ao atualizar, o que ainda não existe e como o gasto é governado.

## Destaques

### Versionamento de artefatos

- Apresentações, planilhas e documentos têm um **histórico de versões**. Toda gravação é uma versão do mesmo artefato, com uma
  identidade só entre o chat e o estúdio; os estúdios têm o botão **Versões**, e dá para salvar uma versão e restaurar outra
  (migração `0036`).
- Um compartilhamento pode dar acesso de edição, leitura de **todas as versões** (as futuras também) ou uma cópia congelada
  de **só as versões escolhidas** (de 1 a 20 versões salvas), escolhido no diálogo de compartilhar.
- As cópias antigas que vieram de edições no chat são ligadas à atual por um comando do operador, nunca mescladas nem apagadas:
  veja [artifact-versions-backfill.md](artifact-versions-backfill.md).

### Agentes e A2A

- Uma aba **Agentes** lista todo agente que a pessoa pode usar, com um selo da origem: **Studio**, **A2A** ou **Unity Gateway**.
  Qualquer um pode ser chamado no chat (o `@` no campo de mensagem, ou como ferramenta que o modelo chama).
- O **Agent Studio** é um editor de grafos para criar agentes. Cada gravação é uma versão imutável; **Publicar** fixa a versão
  que as pessoas com quem você compartilhou vão executar; um nó de aprovação pausa a execução até a pessoa aprovar.
- **Compartilhamento:** um agente do Studio é privado do dono, ou compartilhado com pessoas ou grupos como editor ou como
  usuário. Um compartilhamento com todo o workspace ou toda a conta só vale depois que um administrador aprova.
- Os **agentes A2A** (agentes externos) são cadastrados por um administrador com uma de três estratégias de credencial:
  `databricks-obo`, `oauth2-user` (cada pessoa entra no provedor) e `app-credential` (o cartão mostra **Executa como o app**).
  Um token do Databricks nunca vai a um host externo.
- Os **agentes agendados** rodam sem ninguém, como o service principal do app, desligados por padrão (`AGENTS_ENABLED`), com
  aprovação do admin e um teto de custo por execução. Veja [agents.md](agents.md).
- Um turno agora **continua rodando quando a aba é recarregada ou fechada**, e a resposta é salva; o cliente se reanexa a ele
  (`TurnRunner`, migração `0039`). **Parar** o cancela, e um turno dura no máximo 10 minutos (`TURN_MAX_MS`).
- **Roteamento inteligente:** a escolha do modelo `auto` pode decidir o nível do modelo e o esforço de raciocínio com o
  OpenJev. Ele sai em modo **sombra** (a decisão é registrada, nunca aplicada). O roteador de intenção agora usa `race` por
  padrão (OpenJev e o classificador Haiku juntos).

### Slides e a revisão visual

- Os slides são gerados **ao vivo**: cada slide chega em streaming e o estúdio mostra o título e depois os blocos à medida que
  o modelo escreve.
- Os slides carregam o CSS do próprio design system, e os decks podem ter **gráficos** (o modelo escolhe o tipo; o slide guarda
  só o dado) e **mapas** (coroplético e de pontos, com a geometria embutida offline; o `.pptx` recebe um PNG do mapa).
- O **host de renderização** (`server/slideRender/`) mede cada slide num navegador headless no servidor, e o verificador de
  slides (`shared/slideLint`) aponta estouro, sobreposição, quase-alinhamento, espaçamento irregular, contraste, fontes fora do
  design system, imagens quebradas e slides vazios.
- A **revisão visual** vem ligada por padrão (`DECK_VISUAL_REVIEW=full` no `app.yaml`). Cada slide gerado é renderizado no host
  de renderização, verificado e, quando o verificador acha algo, corrigido pelo modelo do próprio deck; no modo `full` uma passada
  de visão olha cada slide uma vez. O deck nunca é bloqueado: o que não dá para corrigir é entregue e informado. Uma correção só
  é mantida se a nota melhora de verdade, e ela nunca tira nem inventa um número nem mexe numa imagem do design system. Vale nas
  três rotas do turno (chat, continue, regenerate), no `create_deck` e `update_deck` e na edição por IA do estúdio (`/tweak`).
- **O que você vê.** Cada slide na trilha leva um chip ao vivo (montando, verificando, ajustando, depois ok, ajustado ou "n
  alertas"), e o estúdio mostra um aviso ("Revisando o deck visualmente: você pode navegar; a edição volta ao terminar"). Durante
  a revisão o editor fica desligado, mas a navegação entre slides, a trilha e Apresentar continuam livres. Ao terminar, o estúdio
  e o cartão do chat mostram um resumo (slides verificados e ajustados) e listam cada alerta que sobrou: slide, regra e o trecho
  de texto do elemento, até 20. Uma revisão com alertas restantes, ou com slides não verificados, aparece como aviso, nunca como
  sucesso; uma revisão que não pôde rodar diz que o deck foi entregue sem verificação.
- **Resultados.** Cada versão grava `passed`, `fixed` ou `incomplete`. Os gráficos são desenhados na renderização de checagem com
  o mesmo renderizador do cliente (offline) e revisados como o resto do slide; um slide cujo gráfico não pode ser desenhado (por
  exemplo um mapa sem a geometria) é pulado com o motivo `chart_unrendered`, então o deck fica `incomplete` e nunca `passed`. As
  correções da revisão não criam uma nova versão do artefato: são gravadas na única versão que o turno faz, e essa versão grava o
  resultado (a migração `0053` acrescenta `incomplete`).
- Os artefatos têm **miniaturas** (`ARTIFACT_THUMBNAILS`).

### Agendamentos e chat

- **Os agendamentos rodam com você offline, com a sua própria credencial.** Peça no chat, confirme o cartão do agendamento e o AI
  Prism refaz a pergunta no horário escolhido, como você, com as suas permissões. Isso passa por uma **integração OAuth pública**
  no nível da conta que o `./deploy.sh` (`deploy.ps1` no Windows) cria (`scripts/schedules-oauth.sh`): **não há client secret** para rotacionar. As
  chaves dos tokens ficam por padrão em **segredos do Unity Catalog**, com um fallback para um secret scope pertencente ao service
  principal do app em metastores que usam o modelo de privilégios 1.0. Vem **desligado por padrão** (`SCHEDULES_ENABLED`); um
  administrador define o envelope em Configurações: ligado ou desligado, e a frequência mínima. Cada cartão de agendamento mostra a
  **última execução** (o horário e um ponto verde ou vermelho) e a **próxima**. **Desativar** remove a autorização guardada, e
  **Retomar** pede a autorização de novo. Veja [schedules.md](schedules.md) e [oauth-connection.md](oauth-connection.md).
- **As respostas continuam rodando quando você sai do chat.** Abra outro chat ou comece um novo e a resposta segue; um ponto de não
  lido marca o chat quando ela termina (vermelho se falhou); abrir o chat o apaga. Um turno que termina enquanto você o vê não deixa ponto.
- **O texto em streaming tem ritmo**, então flui com suavidade em vez de chegar em rajadas.
- **Um Parar não confirmado é informado com honestidade:** se o servidor não confirmou a parada em 30 s, o chat mostra um aviso.
- **O diálogo "Gasto no mês" fecha a conta:** as linhas somam o total, o gasto da checagem do deploy é rotulado, os valores são
  arredondados pelo maior resto, e um item sem preço, como a busca na web, diz isso. Veja [cost-reconciliation.md](cost-reconciliation.md).
- O crédito **Powered by** leva à página do Unity Gateway.

### Central de Observabilidade

- Uma página só para admins (`#/observability`) com quatro abas: **Atividade**, **Compartilhamentos**, **Aprovações de agentes**
  e **Auditoria**.
- **Só metadados:** os admins veem contagens, tipos, e-mails e datas, nunca o título nem o conteúdo de um chat ou de um
  artefato. As leituras passam por funções `SECURITY DEFINER` de colunas fixas. Abrir a atividade de uma pessoa é, em si,
  auditado.
- Um admin pode **revogar um compartilhamento** ou **aprovar, rejeitar ou revogar o compartilhamento de um agente**, sempre
  com um motivo de 1 a 500 caracteres; a decisão, a notificação ao dono e a linha de auditoria são gravadas juntas.
- Detalhes: [operations.md](operations.md), seção 6.22.

### Governança de custos

Veja [Governança de custos em produção](#governança-de-custos-em-produção) abaixo. Em resumo: **os budgets mensais do app
acabaram**; os limites e alertas são os budgets nativos do workspace; o razão por chamada, o taxímetro e o dashboard de custos
continuam.

### Endurecimento de segurança

- **CSP de saída aplicada por padrão:** o navegador carrega imagens, fontes, estilos, mídia, fetches e frames só do próprio app
  (mais `data:` e `blob:`), então um texto escrito por um modelo não faz o navegador chamar um host de fora. Um admin permite a
  origem remota de um design system em **Configurações > Administradores > Origens externas de recursos**, sem redeploy.
- **Row-level security** aplicada pelo banco para os dados de usuário, e as leituras de admin da trilha de auditoria e do
  razão de uso deixam de depender só de uma flag por transação (migração `0046`).
- Recusa de escritas cross-site (**CSRF**), **limites de corpo** por rota, **limites de taxa** por usuário, cabeçalhos de
  segurança e um sanitizador para as miniaturas de design system, que agora ficam num frame com sandbox.
- **Guard de ZIP** para documentos Office e pacotes de skills, e **anexos de ZIP e de pasta** lidos por um extrator num worker
  isolado.
- **Hash de auditoria com chave:** com `APP_AUDIT_HASH_KEY`, o ator da trilha de auditoria do admin é um HMAC do e-mail, não
  um hash simples.
- A2A: o token do Databricks da pessoa nunca vai a um host externo, PKCE (S256) com `state` selado, e o texto do agente remoto
  é limitado e tratado como não confiável.

### CI

- Todo pull request para o branch de integração roda um **CI em shards** (a suíte de node e o Playwright, cada um em 4 shards)
  e uma checagem obrigatória, `CI gate`. Um workflow `Lakebase branch` prova as migrações (subir, descer até 0, subir de novo)
  e as suítes de isolamento e de RLS num branch real do Lakebase.
- As notas de versão ficam no `CHANGELOG.md`, em `## [Unreleased]`; o job `Changelog (G-cl)` exige que todo PR o edite (ou tenha `skip-changelog`).

## Atualizando da 1.4.0

### Antes do deploy

1. **Node 22.18 ou mais novo** para desenvolvimento, testes, QA e `npm run dev*` (`engines` no `package.json`). O app roda no
   runtime do Databricks Apps como antes.
2. Faça o deploy com a **CLI do Databricks na versão 1.20 ou mais nova**: o `deploy.sh` e o `deploy.ps1` falham logo numa mais
   antiga.
3. Leia as **Notas de deploy** da [seção 2.0.0 do changelog](../../CHANGELOG.md): as notas de lá são a lista completa.

### Banco de dados

- **As migrações rodam no boot, até a `0060`.** Um banco novo tem 55 migrações; os números `0004`, `0013`, `0022`, `0023` e
  `0041` não existem. As migrações desde a 1.4.0 vão de `0031` a `0060` (compartilhamentos que nunca expiram, custo por
  mensagem, preferências do usuário, tour, versões de artefatos, roteamento de modelo, execuções de turno, conexão OAuth,
  agentes do Studio e compartilhamento de agentes, o catálogo de agentes, endurecimento da leitura de admin, observabilidade, o
  registro do `state` do OAuth A2A, o resultado da revisão de decks, os agendamentos e as chaves dos seus tokens, a reconciliação de custos e as respostas que seguem rodando em segundo plano, entre outras).
- Toda migração tem um `down`. Depois do deploy, como dono das tabelas, rode `node scripts/migrate.mjs grants` (ou a sequência
  completa `prepare`/`up --role`): veja [operations.md](operations.md), seção 6.4.
- A `0047` cria cinco índices que bloqueiam gravações por alguns segundos: aplique numa janela calma.
- A `0053` só troca a função do gatilho `aipv_head_after` (para uma versão poder gravar `incomplete`): DDL idempotente, nenhuma
  linha é tocada, e o `down` dela restaura a função da `0036`.
- As `0054` a `0057` criam as tabelas dos agendamentos, as autorizações offline (o refresh token num envelope AES-256-GCM) e os
  metadados do anel de chaves dos tokens (onde cada chave fica). As `0058` e `0059` acrescentam `usage_ledger.turn_id`, `context` e
  `session_ref` (e um gatilho que preenche `session_ref`) para que todo valor de custo feche a conta. São aditivas; cada uma tem um `down`.
- A `0060` acrescenta dois timestamps anuláveis a `turn_runs`, `backgrounded_at` e `opened_at`, e um índice parcial
  (`turn_runs_unread`). Eles registram que você saiu de um chat enquanto a resposta rodava e quando o abriu de novo, que é o que o
  ponto de não lido lê. Nenhum conteúdo é gravado. DDL idempotente; o `down` os remove.
- A `0048` deixa `project_files.name` ter uma `/` (até 512 caracteres). O `down` dela falha se existirem membros de ZIP com `/`.
- As tabelas `app_budget_settings`, `app_budget_rules` e `user_budget_snapshot` deixam de ser usadas e **não** são apagadas no
  boot. Para limpar, como dono do schema: `DROP TABLE IF EXISTS user_budget_snapshot, app_budget_rules, app_budget_settings;`.
- Os artefatos que já existem não têm histórico de versões. O comando de backfill do operador em
  [artifact-versions-backfill.md](artifact-versions-backfill.md) dá a cada um uma v1 e liga as cópias antigas feitas por
  edições no chat; leia antes de rodar.

### Novos segredos e configurações

| Nome | Onde | Para quê |
|---|---|---|
| `A2A_TOKEN_ENC_KEY` | um recurso de segredo (`bundle/optional/a2a-token-key-secret.yml.example`), `valueFrom: 'a2a-token-enc-key'` no `app.yaml`; 32 bytes aleatórios em base64 | Agentes A2A em `oauth2-user` (sela os tokens de cada pessoa). Use o mesmo valor em todas as réplicas. Nunca um literal no `app.yaml`. |
| `A2A_OAUTH_REDIRECT_BASE` | `app.yaml` (uma origem https) | Só para trocar a base do redirect, que por padrão é `DATABRICKS_APP_URL`. |
| `APP_AUDIT_HASH_KEY` | um recurso de segredo (`bundle/optional/audit-hash-key-secret.yml.example`), `valueFrom: 'audit-hash-key'` | O hash com chave da trilha de auditoria do admin. Sem ela, o app volta ao hash antigo sem sal e registra um aviso no boot (`APP_AUDIT_HASH_KEY is not set`). Mantenha a mesma chave entre deploys: uma chave nova muda todo hash novo. |
| `USAGE_TIMEZONE` | `app.yaml` | O fuso do mês do taxímetro. Se você tinha um fuso nos budgets antigos, defina-o aqui. |
| `AGENTS_ENABLED` | `app.yaml` (`'1'`) | Agentes agendados. Desligado se não definido; um admin também precisa ligar o recurso em Configurações. |
| `SCHEDULES_ENABLED` | `app.yaml` (`'1'`) | Agendamentos que rodam como o usuário. Desligado se não definido; um admin também precisa ligar o envelope em Configurações. Rode `./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>` uma vez (um administrador da conta): veja [schedules.md](schedules.md). |
| `OAUTH_CONNECTION_CLIENT_ID`, `SCHEDULES_KEY_STORE`, `SCHEDULES_KEY_SCHEMA`, `SCHEDULES_KEY_SCOPE`, `SCHEDULES_KEY_STORE_REASON` | `app.yaml`, escritos pelo deploy | O client id da integração e onde o app guarda as chaves dos tokens (`uc` por padrão). Valores simples, nenhum é segredo. |

### Padrões que mudaram ou são novos

| Configuração | Padrão na 2.0.0 | Notas |
|---|---|---|
| CSP de saída | **aplicada** | Interruptor de emergência: `CSP_EGRESS=report` (exatamente esse valor) e redeploy do mesmo build. Um design system que perdeu uma fonte ou imagem remota: permita a origem dele no cartão de admin. [operations.md](operations.md), seção 6.17 |
| `INTENT_ROUTER` | `race` | OpenJev (`system.ai.openjev-qwen35-4b`) e Haiku começam juntos. Volte com `INTENT_ROUTER=haiku`. Um workspace sem o endpoint usa o Haiku. |
| `MODEL_ROUTER` / modo do roteamento | `shadow` | As decisões são registradas, nunca aplicadas. `MODEL_ROUTER=off` desliga. O `on` exige os três níveis definidos por um admin. |
| `TURN_RUNNER` | ligado | `TURN_RUNNER=0` restaura o comportamento anterior, anexado, sem mudança de esquema. `TURN_MAX_MS` (600000) e `TURN_MAX_ACTIVE_PER_USER` (3) limitam um turno. |
| `DECK_VISUAL_REVIEW` | `full` | Definido no `app.yaml`; o código do servidor trata a variável ausente como `off`. `check` mantém as checagens de geometria e contraste e tira a passada de visão; `off` desliga a revisão. Faça o redeploy depois de mudar. Custo e limites: veja [Governança de custos](#governança-de-custos-em-produção). |
| `GENIE_FULL_EXPORT` | desligado | O "baixar resultado completo (CSV)" das respostas da Genie One não é oferecido até você definir `GENIE_FULL_EXPORT=on`. |
| `ARTIFACT_THUMBNAILS` | ligado | `off` desliga as miniaturas, ou `deck:off`, `spreadsheet:off`, `document:off` para um tipo só. |
| `AGENTS_ENABLED` | desligado | Veja acima. |
| `SCHEDULES_ENABLED` | desligado | Veja acima. |
| `SCHEDULES_OWNED_SCHEMA_RUNG` | desligado | Lido pelo deploy, não pelo app (`scripts/schedules-oauth.sh`). Com `1`, o deploy tenta um schema do próprio app (`<catalog>.ai_prism_keys`) quando um metastore no modelo de privilégios 1.0 recusa `CREATE SECRET`; sem isso, esse caso cai num secret scope. Deixe desligado até a sua equipe de plataforma comprovar ao vivo ([schedules.md](schedules.md)). |

### O que muda o comportamento

- **Os budgets mensais foram removidos** (a aba Budgets, as regras por usuário e por grupo, o bloqueio de turnos e o anel do
  taxímetro). `/api/admin/budgets*` não existe mais e `/api/usage/summary` não devolve mais `budget` nem `display`.
- **O botão de Configurações saiu do cabeçalho e o botão de tema saiu da barra lateral**; ambos estão no menu da conta no fim
  da barra lateral e em Configurações.
- **`DELETE /api/admin/shares/:id` foi removida** (404). Use `POST /api/admin/shares/:id/revoke` com um `reason`.
- **`ensureSpGrants` foi removida:** os grants são feitos por `migrate.mjs grants`.
- **O build do servidor** agora grava cerca de 30 arquivos em `server-dist/` (cerca de 21 MB, contra um arquivo de cerca de
  8,6 MB), incluindo `archive-worker.mjs`. O boot tem rollback: veja as Notas de deploy (`APPKIT_BOOT`).
- **A revisão visual de decks fica ligada depois da atualização.** Um deploy que usa o `app.yaml` como está roda o navegador
  headless e faz as chamadas de modelo da revisão (registradas como `deck_review`) para todo deck gerado. Para manter o
  comportamento da 1.4.0, defina `DECK_VISUAL_REVIEW` como `off` no `env` do `app.yaml`.
- **Novas dependências de runtime:** entre outras `echarts`, `d3-geo`, `sanitize-html`, `yauzl`, `@xyflow/react`,
  `playwright-core` e `@sparticuz/chromium` (cerca de 190 MB descompactados em `/tmp` no primeiro uso, o que agora acontece por padrão porque a revisão de
  slides está ligada). Os avisos estão em [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Limites conhecidos e o que vem na 2.x

- **Os agendamentos na Central de Observabilidade não estão na 2.0.0** (decisão D66). Não há aba **Agendamentos**: a visão de
  todos os agendamentos com custo médio por execução, frequência, último acesso e **pausa** pelo admin vem na 2.x. Até lá, cada
  dono gerencia os seus em `#/agents/schedules`, e os admins aprovam, rejeitam ou revogam um agente agendado e definem o teto de
  custo pelas rotas de admin de agentes ([operations.md](operations.md), seções 6.22 e 6.15).
- **Primeiros deploys simultâneos** do mesmo app podem criar duas integrações OAuth. Rodar o deploy de novo é seguro. É uma
  condição de corrida conhecida que já existia, e está dispensada na 2.0.0.
- **Respostas em segundo plano:** um chat por vez faz streaming ao vivo numa aba; os outros terminam no servidor e mostram o ponto
  de não lido, que o app procura a cada poucos segundos enquanto uma resposta deixada para trás roda. Um Parar não confirmado após 30 s ainda pode deixar a resposta aparecer ao recarregar.
- **Os resultados dos agendamentos não são ao vivo.** O **ponto de não lido** se atualiza quando você abre o app, muda de página
  ou volta à aba. O **cartão do agendamento** (última e próxima execução) se atualiza quando você abre a página de agendamentos, e
  o **histórico de execuções** de um agendamento quando você o expande; nenhum deles se atualiza enquanto a aba fica aberta em
  outra página. Um canal de push chega na 2.0.1. As respostas de chat em segundo plano são diferentes: enquanto uma resposta
  deixada para trás roda, o app verifica o fim dela a cada poucos segundos.
- **A busca na web por um provedor MCP não tem preço** a menos que um administrador defina `WEB_SEARCH_PRICE_PER_1K_USD` ou um
  override de preço ([web-search.md](web-search.md)); até lá o diálogo diz que ela não tem preço. Brave, Tavily e SearXNG têm
  preços embutidos.
- **WebRTC a partir de frames com sandbox:** um script em linha num cartão de design system ou num slide ainda pode abrir uma
  conexão WebRTC; fechar isso exige esses frames na própria origem e política (previsto para a 2.x).
- Um limite de requisições não é um teto de gasto: os limites de taxa são por usuário e por processo, então várias instâncias
  multiplicam o teto.
- **A revisão de slides tem limites medidos.** Medido em 60 decks gerados (10 prompts, 2 design systems, 3 execuções):
  - O estouro de texto chega a zero em 97% (design system de controle) a 100% (design system de referência) dos decks, mas o
    **contraste** chega a zero em apenas 13% (referência) e 50% (controle), contra uma meta de 95%. 46 dos 60 decks terminam
    `incomplete`: um achado fica e é informado, nunca escondido.
  - Os tokens por deck sobem 66% (controle) a 96% (referência).
  - O primeiro elemento visível leva cerca de **16 a 18 s** (mediana, 12 decks da última execução): é a latência do modelo antes
    do primeiro token do slide, não da revisão. A meta de 3 s não é atingida na 2.0.0; o trabalho de latência passa para a 2.0.x.
  - A **comparação raster do `.pptx` não foi executada** nesta medição: o host de teste não tem LibreOffice.
  - O verificador deixa passar alguns defeitos visíveis: um logo claro sobre fundo claro (quase invisível em 27 das 30 capas da
    referência; nenhuma regra dispara e a passada de visão não corrige), um título de capa escuro sobre fundo escuro, invisível
    (1 deck), um texto cortado sob um painel (1 deck), um rodapé em português dentro de decks em inglês (2 decks) e uma nota de
    rodapé encostada na grade de cartões (3 decks).
  - O `/tweak` (a edição por IA do estúdio) pega o idioma do `Accept-Language` do navegador, não da configuração de idioma do
    app, então uma escolha manual de idioma pode diferir do idioma dos rótulos de gráfico da revisão ali (padrão `pt`).

## Governança de custos em produção

- **Budgets e alertas são os budgets nativos do workspace** (console da conta, *Usage > Budgets*, e políticas de budget
  serverless). O AI Prism 2.0.0 não aplica mais budgets próprios. Defina um budget por usuário ou grupo no Unity AI Gateway
  antes de abrir o app para muita gente.
- **O razão por chamada** (`usage_ledger` no Lakebase) registra uma linha por chamada de modelo com o custo
  (`NUMERIC(14,6)`), e alimenta o taxímetro, o custo por chat e a página de Custos do admin. Chamadas de custo fixo, como a busca
  na web e a chamada de intenção do OpenJev, têm linhas próprias. O razão é uma estimativa: o total faturado vem de
  `system.billing.usage`, e a divisão por usuário é uma alocação ([fleet-governance.md](fleet-governance.md), seção 5, e
  [cost-reconciliation.md](cost-reconciliation.md)). Não some o razão ao total faturado.
- **Tags** levam o custo do app para os seus relatórios (`AI_PRISM_RESOURCE_TAGS`, [tags.md](tags.md)).
- **Tetos que existem:** uma execução de agente agendado para na próxima chamada ao modelo ao atingir
  `agents_max_run_cost_usd` (padrão 1,00, faixa de 0,05 a 50) e mantém a resposta até ali com um aviso; uma execução também é
  limitada por `AGENT_RUN_TIMEOUT_MS` e `AGENTS_MAX_CONCURRENT_RUNS`; um turno de chat, por `TURN_MAX_MS` e
  `TURN_MAX_ACTIVE_PER_USER`; e há os limites de taxa por usuário de turnos e de requisições (`RATE_LIMIT_TURNS_PER_MIN`,
  `RATE_LIMIT_API_PER_MIN`).
- **Budgets da revisão de decks.** As chamadas de modelo da revisão são registradas como o tipo `deck_review`, contam nos
  budgets e aparecem no diálogo de Custos como "Revisão visual do deck". Cada limite tem um padrão e um teto e é definido no
  `env` do `app.yaml`: `DECK_REVIEW_LINT_FIXES` (2 por slide, máx. 4), `DECK_REVIEW_VISION_FIXES` (1 por slide, máx. 2),
  `DECK_REVIEW_FIX_CALLS` (24 por deck, máx. 100), `DECK_REVIEW_TAIL_MS` (90000 ms depois do último slide, máx. 600000) e
  `DECK_REVIEW_MAX_TOKENS` (400000 tokens por deck, máx. 5000000). Eles são aplicados antes de cada chamada: uma chamada reserva
  seus tokens primeiro (uma estimativa conservadora da entrada com margem de 25%, mais uma saída limitada enviada como
  `max_tokens`), slides concorrentes nunca admitem mais do que resta, e depois de atingido o teto nenhuma chamada é admitida.
- **O limite honesto.** O teto de tokens não é absoluto, porque o provedor conta a entrada: o excesso é, no máximo, a soma dos
  erros de estimativa de entrada das chamadas em andamento naquele momento (até 4 workers de slide ao mesmo tempo). O uso real é
  sempre registrado, e uma resposta com uso ausente ou parcial cobra a reserva inteira.
- **O que a revisão custa.** Cerca de US$ 0,29 por deck com a revisão contra US$ 0,15 sem ela (60 decks), com o `deck_review`
  sendo cerca de metade disso, e +66% a +96% de tokens por deck. O diálogo de Custos mostra a linha `deck_review`.
- **Como desligar.** Um administrador define `DECK_VISUAL_REVIEW` como `off` no `env` do `app.yaml` (ou como `check` para só as
  checagens de geometria e contraste, sem a passada de visão) e faz o redeploy. Com `off` nada é iniciado e nenhuma chamada de
  revisão é feita ([operations.md](operations.md), seção 6.21).
