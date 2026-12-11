<!-- i18n: source=RELEASE.md source-hash=7d84b56548d42276382311787aeb69c06e611a51 status=current -->
# AI Prism 2.0.0

[English](../../RELEASE.md) · **Português (Brasil)** · [Español](../es/RELEASE.md)

A 2.0.0 é a primeira versão major desde a 1.4.0. A lista completa das mudanças está em [CHANGELOG.md](../../CHANGELOG.md); esta
página é a versão curta: o que há de novo, o que fazer ao atualizar, o que ainda não existe e como o gasto é governado.

> **Esta página é um rascunho.** A revisão de slides (seção "Slides") descreve a base como ela está integrada hoje. Ela fica
> pronta quando o orquestrador da revisão, a tela de revisão e o padrão de `DECK_VISUAL_REVIEW` entrarem, e as seções
> marcadas como *pendente* são reescritas nessa hora.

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
- *Pendente:* o laço de revisão que usa isso (o estado "revisando" com navegação livre e sem nova versão do artefato, e as
  correções automáticas) e o padrão de `DECK_VISUAL_REVIEW`. Nesta base a variável é `off` e nenhum turno usa o host ainda.
- Os artefatos têm **miniaturas** (`ARTIFACT_THUMBNAILS`).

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
- As notas de versão são montadas a partir de **fragmentos de changelog** (`changelog.d/`), conferidos pelo job `Changelog (G-cl)`.

## Atualizando da 1.4.0

### Antes do deploy

1. **Node 22.18 ou mais novo** para desenvolvimento, testes, QA e `npm run dev*` (`engines` no `package.json`). O app roda no
   runtime do Databricks Apps como antes.
2. Faça o deploy com a **CLI do Databricks na versão 1.20 ou mais nova**: o `deploy.sh` e o `deploy.ps1` falham logo numa mais
   antiga.
3. Leia as **Notas de deploy** da [seção 2.0.0 do changelog](../../CHANGELOG.md): as notas de lá são a lista completa.

### Banco de dados

- **As migrações rodam no boot, até a `0052`.** Um banco novo tem 47 migrações; os números `0004`, `0013`, `0022`, `0023` e
  `0041` não existem. As migrações desde a 1.4.0 vão de `0031` a `0052` (compartilhamentos que nunca expiram, custo por
  mensagem, preferências do usuário, tour, versões de artefatos, roteamento de modelo, execuções de turno, conexão OAuth,
  agentes do Studio e compartilhamento de agentes, o catálogo de agentes, endurecimento da leitura de admin, observabilidade e
  o registro do `state` do OAuth A2A, entre outras).
- Toda migração tem um `down`. Depois do deploy, como dono das tabelas, rode `node scripts/migrate.mjs grants` (ou a sequência
  completa `prepare`/`up --role`): veja [operations.md](operations.md), seção 6.4.
- A `0047` cria cinco índices que bloqueiam gravações por alguns segundos: aplique numa janela calma.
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

### Padrões que mudaram ou são novos

| Configuração | Padrão na 2.0.0 | Notas |
|---|---|---|
| CSP de saída | **aplicada** | Interruptor de emergência: `CSP_EGRESS=report` (exatamente esse valor) e redeploy do mesmo build. Um design system que perdeu uma fonte ou imagem remota: permita a origem dele no cartão de admin. [operations.md](operations.md), seção 6.17 |
| `INTENT_ROUTER` | `race` | OpenJev (`system.ai.openjev-qwen35-4b`) e Haiku começam juntos. Volte com `INTENT_ROUTER=haiku`. Um workspace sem o endpoint usa o Haiku. |
| `MODEL_ROUTER` / modo do roteamento | `shadow` | As decisões são registradas, nunca aplicadas. `MODEL_ROUTER=off` desliga. O `on` exige os três níveis definidos por um admin. |
| `TURN_RUNNER` | ligado | `TURN_RUNNER=0` restaura o comportamento anterior, anexado, sem mudança de esquema. `TURN_MAX_MS` (600000) e `TURN_MAX_ACTIVE_PER_USER` (3) limitam um turno. |
| `DECK_VISUAL_REVIEW` | `off` | `check` ou `full` para ligar. Com `off` nada é iniciado. |
| `GENIE_FULL_EXPORT` | desligado | O "baixar resultado completo (CSV)" das respostas da Genie One não é oferecido até você definir `GENIE_FULL_EXPORT=on`. |
| `ARTIFACT_THUMBNAILS` | ligado | `off` desliga as miniaturas, ou `deck:off`, `spreadsheet:off`, `document:off` para um tipo só. |
| `AGENTS_ENABLED` | desligado | Veja acima. |

### O que muda o comportamento

- **Os budgets mensais foram removidos** (a aba Budgets, as regras por usuário e por grupo, o bloqueio de turnos e o anel do
  taxímetro). `/api/admin/budgets*` não existe mais e `/api/usage/summary` não devolve mais `budget` nem `display`.
- **O botão de Configurações saiu do cabeçalho e o botão de tema saiu da barra lateral**; ambos estão no menu da conta no fim
  da barra lateral e em Configurações.
- **`DELETE /api/admin/shares/:id` foi removida** (404). Use `POST /api/admin/shares/:id/revoke` com um `reason`.
- **`ensureSpGrants` foi removida:** os grants são feitos por `migrate.mjs grants`.
- **O build do servidor** agora grava cerca de 30 arquivos em `server-dist/` (cerca de 21 MB, contra um arquivo de cerca de
  8,6 MB), incluindo `archive-worker.mjs`. O boot tem rollback: veja as Notas de deploy (`APPKIT_BOOT`).
- **Novas dependências de runtime:** entre outras `echarts`, `d3-geo`, `sanitize-html`, `yauzl`, `@xyflow/react`,
  `playwright-core` e `@sparticuz/chromium` (cerca de 190 MB descompactados em `/tmp` no primeiro uso, e só com a revisão de
  slides ligada). Os avisos estão em [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Limites conhecidos e o que vem na 2.x

- **Os agendamentos na Central de Observabilidade não estão na 2.0.0** (decisão D66). Não há aba **Agendamentos**: a visão de
  todos os agendamentos com custo médio por execução, frequência, último acesso e **pausa** pelo admin vem na 2.x. Até lá, cada
  dono gerencia os seus em `#/schedules`, e os admins aprovam, rejeitam ou revogam um agente agendado e definem o teto de
  custo pelas rotas de admin de agentes ([operations.md](operations.md), seções 6.22 e 6.15).
- **A conexão OAuth do app** (agendamentos offline que leem dados da empresa com a permissão do dono, e o uso do consumo de
  budget) está prevista para uma versão futura, não para a 2.0.0 ([oauth-connection.md](oauth-connection.md)). O menu do
  usuário reserva um lugar para o consumo de budget, e nenhuma API de budget é chamada.
- **WebRTC a partir de frames com sandbox:** um script em linha num cartão de design system ou num slide ainda pode abrir uma
  conexão WebRTC; fechar isso exige esses frames na própria origem e política (previsto para a 2.x).
- Um limite de requisições não é um teto de gasto: os limites de taxa são por usuário e por processo, então várias instâncias
  multiplicam o teto.
- A revisão de slides ainda não está completa nesta página (veja a nota de rascunho acima).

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
- **Budgets da revisão de decks:** *pendente*. A revisão visual gasta chamadas de modelo (a passada de visão só no `full`); os
  budgets dela são documentados aqui quando o orquestrador da revisão entrar. Com `DECK_VISUAL_REVIEW` em `off`, a revisão não
  gasta nada.
