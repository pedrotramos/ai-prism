<!-- i18n: source=docs/schedules.md source-hash=443d3a2bc196961cc1892a315fee42adb78b8dbc status=current -->
# Tarefas agendadas

[English](../schedules.md) · **Português (Brasil)** · [Español](../es/schedules.md)

Uma tarefa agendada é um prompt que o AI Prism executa para você no horário que você escolher (toda segunda-feira às 8h,
todo dia 1º do mês). A resposta cai em um chat seu, com um ponto de não lido em **Meus agendamentos**. O turno roda
**como você**: com as suas próprias permissões em cada tabela, ferramenta e modelo, exatamente como se você tivesse
digitado o prompt com a sessão aberta.

Esta página explica como isso funciona, o que um administrador precisa saber antes de ligar, o que o app pode e não
pode fazer, quanto custa, como limpar e como corrigir cada código de erro.

> **Status: desligado por padrão.** Defina `SCHEDULES_ENABLED` como `'1'` no `app.yaml` (há uma linha comentada),
> faça o redeploy e peça a um administrador que ligue o envelope em Configurações. Veja
> [Ligar e desligar](#ligar-e-desligar).

## Como funciona

Os Databricks Apps só recebem a identidade de um usuário enquanto ele está no navegador. Para executar um turno depois,
como o usuário, sem guardar senha nem refresh token, o AI Prism usa um pequeno auxiliar por pessoa, chamado **bridge**.

```mermaid
sequenceDiagram
    participant S as AI Prism (scheduler)
    participant J as Bridge job (runs as the user)
    participant A as AI Prism (/api/schedules/fire)
    S->>J: run-now (dispatch id) as the app service principal
    J->>J: exchange its own run credential for a token (the app's scopes, 1 h)
    J->>A: fire {dispatchId}, authenticated as the user
    A->>A: the turn runs as the user, in a new chat per schedule
```

1. **Uma bridge por usuário.** Na primeira vez que alguém liga o agendamento, executa uma vez uma página de ativação
   (veja [Ativação](#ativação)). Ela cria **um job serverless na própria pasta pessoal da pessoa no workspace**, de
   propriedade dela, executando como ela, **sem cron**, com uma execução simultânea, uma fila, sem retentativas e sem
   e-mails de notificação. Um script, `bridge.py`, fica em `/Users/<você>/.ai-prism/`.
2. **Run-now.** No horário previsto, o service principal do app chama a API de Jobs `run-now` nesse único job, com um
   só parâmetro, um id de despacho (um UUID). O id é o token de idempotência, então uma retentativa nunca inicia uma
   segunda execução. Se dois agendamentos da mesma pessoa vencem no mesmo minuto, compartilham **um** despacho (até 5
   execuções).
3. **Fire.** O script troca a própria credencial de execução por um token do usuário cujos escopos são exatamente os
   escopos atuais do app (nunca `all-apis`) e chama `POST /api/schedules/fire` no app com o id de despacho. O app só
   aceita um despacho do próprio chamador, ainda `dispatched`, com no máximo 30 minutos.
4. **O turno roda como o usuário.** Cada agendamento vencido inicia o próprio chat pelo mesmo caminho de turno do
   `/api/chat`, com a identidade, as ferramentas, as verificações de admissão e o teto de custo do usuário. O app nunca
   executa um turno agendado com a identidade do próprio service principal.
5. **Falhas ficam visíveis.** Se a bridge nunca dispara, um watchdog em despacho + 30 minutos registra
   `bridge_run_failed`, e o AI Prism mostra isso na execução (a plataforma não envia e-mail).

Sem cron no job, **uma bridge ociosa ou órfã não custa nada.** O próprio scheduler só lê o banco na inicialização, em
um horário vencido, no watchdog ou aproveitando uma requisição de usuário.

## Ativação

O agendamento é opt-in por pessoa.

1. O usuário abre **Meus agendamentos** (ou salva um agendamento a partir de um card do chat) e seleciona **Ativar**. O
   diálogo abre a página de ativação no workspace (nova aba). O link é montado a partir de `DATABRICKS_HOST` e
   o caminho de ativação. `deploy.sh` / `deploy.ps1` gravam esse caminho (`<arquivos do bundle>/bundle/schedules/activate`) em
   `bundle/schedules/_app.json`, que é sincronizado com o app e lido pelo servidor na inicialização; a variável de ambiente
   `SCHEDULES_ACTIVATE_PATH` o sobrepõe. Se nenhum dos dois existir (por exemplo, após um `bundle deploy` puro), o diálogo
   não mostra link e exibe a mensagem de estado quebrado (falha fechada).
2. A pessoa executa a(s) célula(s) da página uma vez. É preciso ter **notebooks serverless** e **permissão para criar
   jobs**.
3. A página grava o `bridge.py`, cria o job, concede ao service principal do app `CAN_MANAGE_RUN` (nada além) e
   registra o job no app. O app lê o job como service principal e o recusa, a menos que seja exatamente o que a
   ativação cria (veja os códigos abaixo).
4. O diálogo consulta o estado (a cada 5 segundos, no máximo 5 minutos, só enquanto aberto) e mostra **ativo**.

Um agendamento salvo antes da ativação fica pausado (`paused_system('not_activated')`) e retoma sozinho quando a bridge
é verificada.

**Desativar:** o usuário executa a página de desativação (ela apaga o job e o script) e seleciona **Desativar**; o app
apaga só o próprio registro e pausa os agendamentos da pessoa. O app não consegue apagar o job (não tem verbo de
escrita).

## O que o service principal do app pode e não pode fazer

| Pode | Não pode |
|---|---|
| Iniciar o job de bridge do usuário (`run-now`) e ler seu estado (`CAN_MANAGE_RUN`) | Editar o código, a tarefa, o cronograma, o `run_as`, as tags ou as permissões do job |
| Ler as configurações do job (`jobs/get`) para verificá-lo a cada 24 h | Gravar o `bridge.py` ou qualquer coisa na pasta pessoal do usuário |
| Receber a chamada `fire` do usuário | Gravar na pasta `schedules` do bundle (ele **não** tem nenhuma permissão ali) |

- **Somente `CAN_MANAGE_RUN`. Nunca amplie essa ACL.** `CAN_MANAGE` (ou a propriedade) permitiria ao app, ou a quem
  tivesse essa concessão, trocar o código que roda **como o usuário**. Usuários e administradores nunca devem conceder
  ao service principal do app, nem a qualquer outro principal, mais do que `CAN_MANAGE_RUN` em um job de bridge.
- A verificação de registro recusa uma bridge em que o service principal tenha mais (`sp_permission_too_broad`).
- **Nunca `workspace.workspace`, `jobs` ou `all-apis`** em `user_api_scopes` (um teste quebra o build). O app não
  consegue criar jobs como um usuário nem gravar na pasta pessoal dele.
- Nada secreto é armazenado: nenhum segredo novo, nada no Lakebase, nada nos parâmetros do job além do id de despacho.
  Nenhum prompt nem resposta entra no job.

**Risco residual (registro do design, fatos do T2).** `CAN_MANAGE_RUN` não consegue ler a lista de permissões do job,
então o app não vê edições de ACL feitas *depois* do registro. Só o dono do job ou um administrador do workspace pode
fazê-las (o service principal não eleva o próprio nível). Três mitigações limitam o risco: (1) o app relê as
configurações do job no máximo a cada 24 h e pausa os agendamentos do dono (`bridge_unverified`) se o caminho da tarefa,
o `run_as`, o cron, o trigger ou as tags mudaram; (2) o `bridge.py` roda como o dono e **lê a ACL do próprio job a cada
fire**, e se recusa a disparar (a execução termina FAILED) se o service principal tiver mais do que `CAN_MANAGE_RUN` ou
se outro não administrador puder gerenciar o job; (3) o freio de 1.200 fires / 24 h abaixo. Uma ACL ampliada com o script
inalterado é pega no próximo fire; um script reescrito é pego pela verificação de configurações em até 24 h.

## Custo por fire

- **LLM:** recai sobre o usuário (`requester` = o usuário, com o contexto de uso do app), no ledger de uso com o tipo
  `scheduled`. O teto de custo por execução (`maxRunCostUsd`) e os orçamentos por usuário valem como no chat.
- **Computação da bridge:** uma execução de job serverless por **despacho** (não por agendamento): cerca de
  **0,0035 DBU** por execução na sonda do design. *A ser remedido* com a bridge real em um workspace (o valor é
  substituído após a medição ao vivo). Atribuição: `system.billing.usage`, por `identity_metadata.run_as` e pelas tags
  do job abaixo.
- **Ocioso:** zero. Não há cron no job.

## Limites e o envelope do administrador

- **No máximo um fire por hora por agendamento.** É a regra do produto e um piso rígido: uma cadência (preset, intervalo ou cron) é
  recusada com `frequency_too_high` quando dois fires consecutivos, nos próximos 7 dias, ficariam a menos de 60 minutos um do outro. A
  frequência mínima do administrador só pode subir esse piso. **Não há total por usuário**: três agendamentos de hora em hora são aceitos.
- **1.200 fires por 24 h por bridge** é um freio contra descontrole, não um limite de produto (24 × o teto de 50 agendamentos por
  usuário): o script conta a partir do histórico de execuções do próprio job, que o app não pode editar (`rate_limited`).
- **Por usuário:** um número máximo de agendamentos (envelope), uma execução de bridge simultânea (enfileirada), no
  máximo 5 execuções por despacho.
- **Envelope (administrador, Configurações):** ligado/desligado, custo máximo por execução, máximo de agendamentos por
  usuário, piso de uma hora. Desligar o envelope interrompe os despachos e as leituras do banco nos horários; os
  usuários veem o estado desabilitado. Administradores podem pausar e retomar os agendamentos de um usuário; cada ação
  grava uma linha de auditoria sem conteúdo. A tela é **Configurações → Agentes → Agendamentos**. Ligue ou desligue os
  agendamentos **somente ali** (ou por `PUT /api/admin/schedules/settings`): a escrita de ligar/desligar e cada claim e
  despacho são serializados no banco, então nenhuma execução nova começa depois que o desligar é confirmado (uma
  execução já iniciada termina). Um `UPDATE` manual em SQL da configuração `schedules_enabled` contorna essa proteção e
  pode deixar passar mais um despacho de um claim que já estava em andamento.
- **Degradado:** 3 ou mais `bridge_run_failed` consecutivos no workspace em 24 horas mostram o banner "Agendamentos
  instáveis". Uma causa provável é o acesso de saída bloqueado (veja os
  [Pré-requisitos](onboarding-deployment.md#1-pré-requisitos-5-min)).

## Ligar e desligar

1. Pré-requisitos no workspace: jobs serverless e notebooks serverless habilitados; usuários autorizados a criar jobs
   (o padrão); usuários com `CAN_USE` no app; acesso de saída da computação serverless a `*.databricksapps.com` não
   bloqueado por uma network policy serverless (**não sondado** em todo workspace: sem isso, todo fire falha e o estado
   vira degradado).
2. Defina `SCHEDULES_ENABLED` como `'1'` no `app.yaml` e faça o redeploy. Faça o deploy com `./deploy.sh` /
   `deploy.ps1` (eles gravam o arquivo que a página de ativação lê e executam o job de configuração pós-deploy).
3. Um administrador liga o envelope em **Configurações → Agentes → Agendamentos** (com `SCHEDULES_ENABLED` desligado nada roda, seja qual for o envelope).
4. **Rollback:** remova a linha e faça o redeploy do mesmo build. O dispatcher para, as tabelas ficam, os jobs de bridge
   ficam dormentes (sem cron, sem custo).

**Um `databricks bundle deploy` puro que pule o job de configuração pós-deploy** (`ai_prism_auto_config`) deixa a pasta
`bundle/schedules` apenas com as permissões do deployer. Isso **falha fechado**: os usuários não conseguem abrir a
página de ativação, então continuam *não ativados*, e o app continua sem acesso de escrita. Execute o job (ou use o
`deploy.sh`) para dar ao grupo `users` o `CAN_RUN` na pasta. A mesma etapa faz o deploy falhar se o service principal
do app tiver qualquer permissão nessa pasta. Um deploy que ignora os scripts também deixa de gerar `bundle/schedules/_app.json`, então o link de ativação também falta (a rota devolve `activateUrl: null`) até você implantar com os scripts ou definir `SCHEDULES_ACTIVATE_PATH`.

## Desligamento de pessoas

- **Usuário desativado:** o próximo `run-now` é recusado ("not an active member"), o código é `owner_inactive` e, em uma
  transação, **todos** os agendamentos da pessoa vão para `paused_system('owner_inactive')`. A lista do administrador
  os mostra em "inativos". Nada roda como o service principal.
- **Usuário perde o `CAN_USE` no app:** o proxy recusa o `fire` (403); o watchdog registra `app_access_revoked` e
  pausa da mesma forma.
- **Usuário perde uma concessão de dados:** a ferramenta falha dentro do turno, como no chat.
- **Usuário reativado:** o dono retoma os agendamentos (um administrador retoma os `paused_admin`).
- **App apagado:** o service principal dele desaparece, então nada consegue acionar os jobs. Eles ficam dormentes, sem
  custo; limpe-os com o trecho abaixo.

## Tags e limpeza por tag

Todo job de bridge carrega: `ai_prism_app=<nome do app>`, `ai_prism_kind=schedule_bridge`,
`ai_prism_bridge_version=<N>`, mais as tags de recurso do bundle ([tags](tags.md)). Nenhum e-mail vai em tag
(`run_as` já carrega a identidade).

Liste e apague as bridges de uma instalação (execute como administrador do workspace; revise a lista antes):

```bash
APP=ai-prism   # o nome do seu app (a tag ai_prism_app)
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | "\(.job_id)\t\(.creator_user_name)\t\(.settings.name)"'

# Depois de revisar a lista, exclua:
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | .job_id' \
  | xargs -I{} databricks jobs delete {} -p <PROFILE>
```

Os arquivos de script permanecem em `/Users/<usuário>/.ai-prism/` de cada pessoa; os usuários podem apagá-los.

## Solução de problemas

Todo código abaixo aparece no app (um banner com a correção, ou na execução). "Reativar" significa: abrir **Meus
agendamentos** → **Ativar** e executar a página de novo.

### A página de consentimento mostra um nome ilegível e a autorização falha

Uma integração criada por um deploy antigo tem um nome com ponto médio. A página de consentimento do Databricks o mostra ilegível e depois recusa a autorização
(`Unexpected consent data received`), então nenhum callback chega. O deploy agora a nomeia em ASCII puro (`AI Prism - <app> - agendamentos`). Rodar de novo
`./deploy.sh --account-profile ...` reconhece a antiga e avisa, mas não a substitui, porque substituí-la encerra todas as autorizações guardadas. Rode com
`--recreate-integration` quando estiver pronto: todo usuário então autoriza de novo.

### Códigos da bridge (o registro e a verificação de 24 h)

| Código | Significado | Correção |
|---|---|---|
| `not_run_as_owner` | O job foi criado por, ou executa como, alguém que não é o dono | Desativar e ativar de novo, como o dono |
| `sp_permission_too_broad` | O service principal do app (ou outro não administrador) tem mais do que `CAN_MANAGE_RUN` | Remover a concessão extra (nunca ampliar) e reativar |
| `sp_permission_missing` | O service principal do app não consegue iniciar o job (sem `CAN_MANAGE_RUN`) | Reativar; verificar se o service principal do app não foi removido |
| `script_outside_home` | O script da tarefa não é um arquivo simples em `/Users/<dono>/.ai-prism/` | Reativar; não editar a tarefa do job |
| `script_outdated` | O `bridge.py` é mais antigo do que o app aceita | Reativar para gravar o script atual |
| `owner_inactive` | O dono não é um membro ativo do workspace | Reativar a conta e retomar os agendamentos |
| `bridge_missing` | O job não existe mais | Reativar (o usuário pode tê-lo apagado) |
| `serverless_unavailable` | A computação serverless não está disponível para este usuário | Um administrador habilita jobs e notebooks serverless |
| `bridge_unverified` | O job se afastou do que a ativação cria (cron ou trigger adicionado, notificações, concorrência, fila, retentativas, tarefas, tags) ou o autorrelato está ausente ou malformado | Reativar; não editar o job |

### Códigos de despacho (um horário vencido)

| Código | Significado | Tratamento e correção |
|---|---|---|
| `bridge_missing` | O `run-now` diz que o job não existe | Os agendamentos pausam; reativar |
| `bridge_unverified` | A verificação pré-despacho falhou | Os agendamentos pausam; reativar |
| `owner_inactive` | "not an active member" | Todos os agendamentos do dono pausam |
| `sp_permission_missing` | 403: o service principal não tem `CAN_MANAGE_RUN` | Reativar |
| `sp_permission_denied` | 403 em `run_as` ou em uma regra mais estrita | Reativar; verificar as políticas do workspace sobre service principals |
| `jobs_unavailable` | 5xx de Jobs ou falha de rede (transitório) | Retentado pelo próximo tick dentro do prazo de tolerância; depois a execução é `skipped` |
| `rate_limited` | 429 de Jobs ou limite de concorrência (transitório) | Igual ao anterior |
| `bridge_run_failed` | A execução começou, mas nunca disparou o fire em 30 minutos | Verifique a execução na página do job; em geral é acesso de saída bloqueado a `*.databricksapps.com`, um pool serverless indisponível ou um erro do script |

### Códigos de fire e de armazenamento/link

| Código (HTTP) | Onde | Significado |
|---|---|---|
| `feature_off` (200, campo `capability`) | `GET /bridge` | `SCHEDULES_ENABLED` não é `'1'`: a leitura responde normalmente e a interface mostra o estado desativado |
| `schedules_disabled` (404) | `POST` / `DELETE /bridge`, `POST /fire` | `SCHEDULES_ENABLED` não é `'1'` |
| `internal_error` (500) | qualquer `/api/schedules/*` | Falha inesperada ao ler, registrar, remover ou disparar; o log do servidor tem a causa. Tente de novo e, se persistir, verifique o banco e o log do app |
| `invalid_bridge` (400) | `POST /bridge` | Corpo de registro malformado |
| `jobs_unavailable` (503) | `POST /bridge` | O app não conseguiu ler o job (transitório); tente de novo |
| `invalid_dispatch` (400) | `POST /fire` | O id não é um UUID |
| `schedules_unavailable` (503) | `POST /fire` | O caminho de fire não está ligado neste processo (banco ou executor indisponível) |
| `not_found` (404) | `POST /fire` | Não existe esse despacho para o chamador (não é dele, ou é desconhecido) |
| `not_dispatched` (409) | `POST /fire` | O despacho não está no estado `dispatched` |
| `dispatch_expired` (410) | `POST /fire` | Mais antigo que 30 minutos; a execução fica `failed` |
| `activateUrl: null` | `GET /bridge` | Falta `SCHEDULES_ACTIVATE_PATH` ou `DATABRICKS_HOST`: o diálogo não mostra link |
| `token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed`, `no_turn_starter` | a execução | O turno falhou ou não conseguiu iniciar: o chat mostra o erro; `turn_limit` espera uma vaga livre. Após o limite de falhas, o agendamento pausa como `failing` |

Um segundo `POST /fire` do mesmo despacho não é um erro: responde 200 com `{status: 'already_started'}` e nada roda duas vezes.

Motivos de saída do script da bridge (visíveis na página da execução do job): `bad_dispatch_id`, `bad_args`,
`exchange_failed_<status>`, `exchange_no_token`, `acl_unreadable`, `acl_too_broad`, `bad_scopes`, `bad_app_name`, `bad_app` (o app respondeu com nome ou formato inesperado: confira se o `_app.json` e o script
correspondem ao app implantado e ative de novo), `rate_limited` (o
freio de 1.200 / 24 h). Uma execução que termina FAILED depois de o fire ter sido recebido não é uma falha do agendamento.

Erros da página de ativação: `app_unavailable`, `app_unreachable_<status>`, `script_outdated`, `register_<status>`,
`unregister_failed`, `unregister_<status>`, ou o código de bridge que o app devolve.

## Referências

- [Modelo de ameaças de segurança](security-threat-model.md): a nova aresta e as alternativas rejeitadas.
- [Tags e atribuição de custo](tags.md): as três tags da bridge.
- [Deploy](onboarding-deployment.md): os pré-requisitos.
- [Agentes](agents.md): agentes agendados (outro recurso: o scheduler da plataforma, sem bridge).
