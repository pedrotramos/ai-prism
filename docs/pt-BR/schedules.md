<!-- i18n: source=docs/schedules.md source-hash=92c76612404449cac122c4de58b1f15aca21ee28 status=current -->
# Tarefas agendadas

[English](../schedules.md) · **Português (Brasil)** · [Español](../es/schedules.md)

Uma tarefa agendada é uma pergunta que o AI Prism refaz para você no horário que você escolher (a cada hora, toda segunda
às 8h). Cada resposta cai em um chat seu, com um ponto de não lido em **Meus agendamentos**, **mesmo quando você não está
conectado**. O turno roda **como você**: com as suas próprias permissões em cada tabela, ferramenta e modelo, exatamente
como se você tivesse digitado o prompt.

Esta página explica como isso funciona para o usuário, o passo único do deploy, por que não há nada a rotacionar depois, o
que fica guardado onde, como desligar, como corrigir cada código de erro, como auditar e o que fazer em um incidente.

> **Status: desligado por padrão.** Defina `SCHEDULES_ENABLED` como `'1'` no `app.yaml` (há uma linha comentada), faça o
> redeploy, conclua o [passo único do deploy](#o-passo-único-do-deploy) e peça a um administrador que ligue o envelope em
> Configurações. Veja [Ligar e desligar](#ligar-e-desligar).

## Como funciona (para o usuário)

1. **Pergunte no chat.** Você recebe uma resposta e diz "repita isso a cada hora".
2. **Confirme o card.** O assistente propõe um **card de agendamento** (pergunta, frequência, próxima execução). Selecione
   **Agendar**.
3. **Uma janela de autorização, uma vez.** Na primeira vez, uma janela pequena abre, diz "Conectando com a sua conta…" e
   se fecha sozinha em um ou dois segundos. Você está autorizando o AI Prism a executar seus agendamentos com as suas
   permissões enquanto você estiver offline. Os agendamentos seguintes não abrem janela. Se o navegador bloquear a
   janela, o card oferece **Autorizar**, que faz o mesmo na mesma aba e traz você de volta ao chat.
4. **Roda com você offline.** Nada aparece e nada depende do seu navegador. A cada horário o app executa o turno como você,
   pelo mesmo caminho do `/api/chat` (suas ferramentas, verificações de admissão e teto de custo).
5. **Os resultados são chats.** Cada execução é um chat, com a pergunta e a hora no título. **Meus agendamentos** mostra a
   última execução e a abre.

**A tela de consentimento, uma vez.** Na primeira vez que um usuário autoriza, o Databricks mostra a própria tela de consentimento com o que o AI Prism pode usar em nome dele. Toda autorização seguinte, incluindo **Renovar**, é silenciosa: a janela abre e fecha sozinha.

**O que um turno agendado pode e não pode usar.** As permissões dele são mais estreitas que as de um chat: não escreve arquivos, não inicia jobs e não toca o workspace. Uma ferramenta que precisa de mais é retida, nunca tentada, e o card avisa antes de você confirmar (veja [o que uma execução agendada pode usar offline](#o-que-uma-execução-agendada-pode-usar-offline)).

**Renovar.** A autorização dura 365 dias. Nos últimos 30 dias um banner mostra a data e diz que seus agendamentos continuam até lá, com um botão **Renovar**: um clique abre a mesma janela que se fecha sozinha e começa mais 365 dias. Depois da data, os agendamentos pausam até você renovar.

**Desative** quando quiser em **Meus agendamentos**: a autorização é apagada e todos os seus agendamentos pausam.

## O passo único do deploy

Duas pessoas, uma vez. Nada aqui se repete.

1. **Um account admin cria a integração** (uma integração de app OAuth pública na sua conta Databricks) e quem faz o deploy
   concede ao service principal do app o que ele precisa no Unity Catalog. Um comando faz as duas coisas:

   ```bash
   ./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>
   ```

   Ele roda `scripts/schedules-oauth.sh`, que é idempotente: encontra a integração pelo nome ou a cria
   (`confidential: false`, PKCE S256, refresh tokens de uso único, refresh deslizante de 90 dias e uma autorização de 365 dias),
   mantém a URL de redirecionamento (`<app url>/api/schedules/grant/callback`) e os escopos em dia com o app, e grava o
   **client id** (não é um segredo) como valor simples `OAUTH_CONNECTION_CLIENT_ID` no `app.yaml`.

   **A integração é criada como conexão "AI agent"** (`is_agent: true`), não como "Standard application". Por quê: o
   turno agendado é um software agindo pelo usuário enquanto ele está ausente; por isso o log de auditoria marca as ações
   como feitas por agente, e as políticas do Unity Catalog que restringem agentes valem **além** das permissões do próprio
   usuário. **Nota para o operador:** uma política de UC que restringe agentes agora também vale para os turnos agendados;
   uma política restritiva aparece como *permission denied* em uma execução agendada (o mesmo prompt digitado no chat não é
   afetado). O campo `is_agent` **não está na referência pública da API**: ele veio da própria requisição do console da
   conta, então o script cria a integração com `databricks api post` e a lê de volta. Se a API rejeitar o campo, o script
   para, imprime os valores, e você cria a conexão à mão em **Settings > App connections** como *AI agent* com esses
   valores e roda de novo (o script a encontra pelo nome). O tipo não pode ser mudado depois, então uma **integração Standard
   existente nunca é apagada nem recriada pelo caminho de migração**: o script avisa e continua com ela (só a flag de incidente `--recreate-integration` apaga uma integração, e então cria a nova como AI agent). Para migrar, rode de novo com
   `SCHEDULES_OAUTH_RECREATE_AS_AGENT=1`; ele cria uma nova integração *AI agent* chamada
   `AI Prism - <app> - agendamentos - agent` ao lado da antiga (nada é apagado) e troca o client id no `app.yaml`. Todos os
   usuários autorizam seus agendamentos de novo. Apague a integração antiga no console da conta quando ninguém mais precisar dela.
2. **Onde o app guarda as chaves de token: a escada do key store.** O deploy decide, uma vez, e grava a resposta como valores
   simples no bloco `schedules-oauth` do `app.yaml` (`SCHEDULES_KEY_STORE` e, quando preciso, `SCHEDULES_KEY_SCHEMA`,
   `SCHEDULES_KEY_SCOPE`, `SCHEDULES_KEY_STORE_REASON`; nenhum é segredo). O app nunca troca sozinho e nunca sonda
   (`scripts/schedules-oauth.sh:8-27`, `server/keyStores.ts:246-264`). Os degraus, em ordem:
   1. **`uc` (o padrão).** O script concede ao service principal do app, no schema do app, o que ele precisa para ser dono dos
      próprios segredos de chave no Unity Catalog (funciona quando quem faz o deploy é dono do schema; senão um dono do schema
      executa isto uma vez):

      ```sql
      GRANT USE CATALOG ON CATALOG <catalog> TO `<app service principal application id>`;
      GRANT USE SCHEMA, CREATE SECRET ON SCHEMA <catalog>.<schema> TO `<app service principal application id>`;
      ```

      Ninguém mais recebe `READ SECRET`. O app é dono do que cria, então pode ler, atualizar e apagar os seus próprios segredos
      de chave.
   2. **`uc` em um schema próprio (desligado por padrão).** Só quando o degrau 1 falha porque o metastore está no modelo de
      privilégios 1.0 (`CREATE SECRET` "não se aplica") e só com `SCHEDULES_OWNED_SCHEMA_RUNG=1`: o script cria
      `<catalog>.ai_prism_keys`, torna o service principal do app dono dele (um dono pode criar segredos sem esse privilégio) e
      grava `SCHEDULES_KEY_SCHEMA=ai_prism_keys`. Fica desligado até ser comprovado ao vivo
      (`scripts/schedules-oauth.sh:98-101,266-287`).
   3. **`secret_scope`.** Só quando o degrau 1 falha por esse mesmo motivo do modelo de privilégios e o degrau 2 está desligado
      ou falha. O service principal do app **cria sozinho o secret scope do workspace**, chamado
      `aiprism-<app name>-schedule-keys`, e o deploy não concede nada. Antes de criar qualquer chave, o app lê a ACL do scope e
      exige que seja **exatamente `{service principal do app: MANAGE}`** (`server/domains/schedules/keyRotation.ts:7-8,144-148`).
      Conceder ACLs de scope exige um workspace Premium ou superior; em um que não possa, a verificação falha fechada (veja
      [os estados](#o-card-do-admin-e-os-estados-do-key-store)).
   4. **Desativado.** Qualquer outra falha de concessão (por exemplo, quem faz o deploy não ser dono do schema) deixa os
      agendamentos **desativados**: o secret scope é para metastores antigos, não um jeito de esconder um problema de permissão
      que você pode corrigir.

   **A verificação é uma linha.** O script imprime `==> key store: <backend> (<ref>), reason: <reason>`: por exemplo
   `key store: uc (<catalog>.<schema>)` ou `key store: secret_scope (aiprism-<app>-schedule-keys), reason: privilege_model_1_0`.
   `<reason>` é `privilege_model_1_0` ou `operator` e não aparece no padrão `uc` simples
   (`scripts/schedules-oauth.sh:370-375`). Leia essa linha depois de cada deploy.

   **Um `uc` registrado nunca é rebaixado.** Se o `app.yaml` já registra `uc` (degrau 1, ou escolha do operador), um deploy
   posterior que veja "não se aplica" não o move para um secret scope: deixa os agendamentos desativados e avisa. O único
   caminho de `uc` para `secret_scope` é a flag do operador `./deploy.sh --account-profile <ACCOUNT_PROFILE>
   --key-store secret_scope <PROFILE>` (uma ferramenta de incidente; `--key-store uc` é a substituição oposta; ambas pulam a
   detecção e aparecem com o motivo `operator`). `scripts/schedules-oauth.sh:344-350,358-361`, `deploy.sh:45-49`.

   **O app foi apagado e recriado (`secret_scope`).** Um Databricks App recriado recebe um service principal **novo**, mas o scope
   `aiprism-<nome do app>-schedule-keys` (com o seu chaveiro) continua existindo e ninguém mais tem ACL nele, então o app registra
   `token key ring: load failed (key_store_unavailable)` e o card diz que o key store está indisponível. Rode o deploy de novo com
   `--account-profile`: quando o key store escolhido é `secret_scope` e o scope já existe, o deploy (rodado por um admin do workspace)
   dá ao service principal do app `MANAGE` nele com `secrets put-acl`. É idempotente, nunca remove outra ACL, nunca lê nem grava um
   segredo e não imprime nenhum principal. A chave existente é **mantida** (as autorizações guardadas são cifradas com ela; girá-la ou
   apagá-la as encerraria). Se o scope ainda não existe, nada muda: o app o cria. Se a ACL não puder ser definida, o script avisa e os
   agendamentos ficam desativados (status de saída 0, como nas outras falhas de grant).

   **O que "desativado" significa e como corrigir.** O `app.yaml` fica sem os valores do key store, os agendamentos aparecem
   como *não configurados* e o script imprime um aviso com a causa e o comando para rodar de novo. A integração continua
   existindo. Corrija a causa (conceda ao service principal do app os grants acima, ou peça a um dono do schema que os
   execute), rode de novo `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --app <app name> <PROFILE>` e faça o
   redeploy. Um metastore que seja atualizado depois não exige nada de especial: o próximo deploy move as chaves por uma
   rotação forçada para o store configurado, e as chaves antigas se aposentam sozinhas.

   **Em um primeiro deploy, uma passada basta:** o passo da conta roda logo depois do auto-config (que cria o catálogo e o
   schema) e antes de o app ser publicado (`deploy.sh:531-533`).

**Sem um account admin**, o `deploy.sh` ainda termina e imprime uma linha com o comando que um account admin executa
(`./deploy.sh --account-profile <ACCOUNT_PROFILE> --schedules-oauth-only <PROFILE>`). Até lá os agendamentos aparecem como
*não configurados*: a aba fica desativada, com um hover que diz que o administrador ainda não os configurou.

**Verificação:** a linha `key store:` acima e Configurações → Administradores, que mostra a integração (pública, client id,
política), o chaveiro e um botão **Verificar** (`POST /api/admin/oauth-connection/verify`, uma chamada propositalmente
inválida, nunca altera nada). Um client conhecido responde `400 invalid_request` "Invalid authorization code"; um client
id desconhecido, `401 invalid_client`.

**Primeiro deploy: a primeira chave aparece sozinha, sem reiniciar.** A primeira requisição depois de um deploy aplica as
migrações do banco, e a primeira chave `k1` precisa da migração 0057. A verificação de rotação de chaves do motor pode rodar
antes disso, então ela primeiro pergunta se o schema está atual (a função `aip_token_key_refs()` existe) e, se não estiver,
**adia**: não cria nada, não toma lock e não gasta o limite de uma hora
(`server/domains/schedules/keyRotationWiring.ts:44-77`). O motor tenta de novo no próximo despertar do banco: uma leitura de boot, um
horário vencido ou uma requisição de usuário, que atualiza o cache do motor no máximo a cada 5 minutos. São até 12 novas
tentativas e depois de hora em hora (`server/domains/schedules/engine.ts:90-94,148-171,355-359`). Quando o schema está atual, o líder
cria a `k1` e registra `key rotation: created k1` (`server/domains/schedules/keyRotation.ts:280`). Ninguém reinicia nada. Como
verificação de sanidade depois do primeiro deploy, procure essa linha (ou uma chave principal no card do admin) antes de
depender dos agendamentos; até ela existir, o estado do key store no card é "ainda não há chave utilizável", o painel de
Tarefas agendadas diz que o key store não está pronto, e um usuário que tente autorizar vê a página "tente novamente em
instantes" (veja [a janela de autorização](#rotas-e-a-janela-de-autorização)).

## Nada a rotacionar

Depois desse passo ninguém rotaciona nada, nunca.

- **Sem client secret.** A integração é um *cliente público*: não há segredo para vencer ou vazar, e nem haveria como
  rotacioná-lo (a plataforma não tem chamada de rotação; o único caminho para um novo segredo é uma nova integração, o que
  faria todo usuário autorizar de novo). A RFC 9700 §2.2.2 aceita um cliente público cujos refresh tokens rotacionam, e
  estes rotacionam.
- **Refresh tokens de uso único.** Cada uso devolve um novo refresh token e o antigo é gasto; o novo é salvo na mesma transação do banco antes de o access token ser usado. A plataforma tolera o reuso de um token gasto por um instante muito curto (cerca de um segundo funcionou na verificação ao vivo), mas não por muito tempo: um reuso após cerca de dois minutos foi recusado e **revogou também o token mais novo**, encerrando toda a autorização. Por isso um token gasto nunca é apresentado de novo, e o app garante isso com um lock de banco por dono e um marcador de operação em andamento (`shared/schedulesOauth.ts:50-51`).
- **Refresh deslizante de 90 dias, autorização de 365 dias.** Um refresh token vale 90 dias a partir do último uso e, com tokens de uso único, a plataforma exige um limite absoluto de no máximo um ano; por isso cada autorização dura 365 dias a partir do momento em que foi dada (o app grava a data final; uma rotação nunca a move). **Renovar** nos últimos 30 dias dá uma nova. Os agendamentos continuam até a data. Uma política alterada vale só para autorizações novas. O app mantém o refresh vivo sozinho: no máximo uma vez por hora, uma autorização não renovada há 7 dias é usada uma vez (o access token é
  descartado), mas só para um dono que ainda tem um agendamento ligado, que continua ativo e que continua com `CAN_USE` no
  app. Um usuário que nunca volta e não tem agendamento não é mantido vivo: a autorização dele expira e a linha é apagada
  junto com o último agendamento.
- **A chave de criptografia se rotaciona sozinha.** Os refresh tokens são criptografados com uma chave que vive no key store
  configurado (veja [a escada](#o-passo-único-do-deploy)): por padrão os **segredos do Unity Catalog**, chamados
  `<catalog>.<schema>.schedules_token_key_k<N>`; em um metastore no modelo de privilégios 1.0, um secret scope do workspace que
  o app criou (`<scope>/schedules_token_key_k<N>_<12 hex>`, um nome novo para cada chave, porque escrever em um scope
  sobrescreve). Nunca em variável de ambiente, arquivo ou no banco (`server/keyStores.ts:1-12`). O app cria a `k1` na primeira vez, cria a `k(N+1)` quando a chave mais nova
  passa de 90 dias, e cada réplica a adota em minutos (a lista de chaves fica em cache por 10 minutos). As linhas passam
  para a chave nova na próxima escrita, que o keep-alive garante ao menos toda semana. A `kN` é apagada quando nenhuma linha
  a usa ou 97 dias depois da sucessora, o que vier primeiro; uma linha que ainda esteja nela nesse ponto ficou 90 dias sem
  renovar e é marcada como expirada. Uma rotação que falha deixa a chave antiga funcionando. Só uma réplica rotaciona por
  vez (um advisory lock) e o banco não guarda material de chave, só ids e datas.

**Nada depende de um administrador.** A chave e o refresh se rotacionam sozinhos; a única ação recorrente é o **Renovar** de um clique do próprio usuário, uma vez por ano, mostrado 30 dias antes. O card do admin tem um botão **Rotacionar chave agora**, só para incidentes (veja o [runbook](#runbook-de-incidente)): ele chama `POST /api/admin/schedules/rotate-key`, só para administradores, e grava uma linha de auditoria `started` **antes** de agir, então, se a auditoria não puder ser gravada, nada é rotacionado; uma segunda linha registra como terminou (`server/domains/schedules/routes/schedulesRotateKey.ts:1-11,39-62`).

## O que fica guardado onde

| O quê | Onde | Observações |
|---|---|---|
| Client id da integração | `app.yaml` (valor simples) | não é um segredo |
| Refresh token, um por usuário com agendamento | Lakebase, tabela `schedule_grants`, criptografado (AES-256-GCM, preso ao dono e ao cliente) | row-level security: só o dono; um administrador vê contagens, nunca linhas |
| Access token (uma hora) | memória, durante um único despacho | nunca guardado, nunca registrado em log |
| Chaveiro de chaves | segredos do Unity Catalog, de propriedade do service principal do app | lido pela API REST do Unity Catalog com a credencial de plataforma do próprio app |
| Ids e datas das chaves | Lakebase, tabela `schedule_token_keys` | sem material de chave |
| Agendamentos, execuções, despachos | Lakebase | sem mudança |
| Prompts e respostas | os chats do próprio usuário | como no chat |

Nenhum token, refresh token, chave ou código é escrito em log, corpo de resposta ou linha de auditoria. Só códigos fixos.

**A lista de escopos permitidos.** Um turno agendado solicita `OFFLINE_SCOPES` mais os escopos de login `BASE_SCOPES` (`openid`, `email`, `offline_access`) e nada além (`server/domains/schedules/offlineGrant.ts:381`). `OFFLINE_SCOPES` (`shared/schedulesOauth.ts:7`) é: model serving, SQL, Genie, vector search, AI Gateway e leitura do usuário
atual. Nunca tem `all-apis`, `jobs`, `workspace`, `sandbox`, `files`, `apps`, `clusters`, `pipelines` ou `postgres`
(`FORBIDDEN_SCOPES`): nada que possa escrever ou executar código como o usuário. Isso é imposto três vezes: o script de
deploy, um teste de lint sobre as duas listas e o callback de autorização, que recusa uma autorização com algum deles (`grant_scope_invalid`). O callback só aceita uma autorização que tenha todos os escopos offline e nenhum dos proibidos; não exige que o eco da plataforma seja idêntico e compara nomes de escopo equivalentes por alias (`SCOPE_ALIASES`, `shared/schedulesOauth.ts:95-100`).

**O que o escopo `genie` pode fazer.** O escopo `genie` da plataforma permite ao AI Prism, agindo como você, também editar espaços do Genie que você pode editar. As execuções agendadas do AI Prism só listam, leem e perguntam: um teste de lint reprova o build se algum código do servidor chamar PATCH, PUT ou DELETE em `/api/2.0/genie/spaces` (`server/domains/schedules/schedule.lint.test.ts:128-142`). `dashboards.genie` não é solicitado.

## O que uma execução agendada pode usar offline

Uma execução agendada só tem a autorização offline, então cada ferramenta é classificada antes da execução (`offlineToolClass`, `shared/schedulesOffline.ts:73-91`). Uma ferramenta `interactive_only` é **retida** da execução, nunca tentada: o card a nomeia antes de você confirmar, o chat da execução começa com um aviso e a execução continua com sucesso. Uma ferramenta retida nunca pausa um agendamento.

| Ferramenta | Offline | Por quê |
|---|---|---|
| Genie One (dados da empresa) | `offline_ok` | funciona com o escopo `ai-gateway` (verificado ao vivo) |
| Busca na web | `offline_ok` | funciona com o escopo `ai-gateway` (verificado ao vivo) |
| Espaços do Genie | `offline_ok` | escopo `genie`; só listar, perguntar e ler |
| Vector Search | `offline_ok` | escopo `vector-search` |
| SQL (tabelas e funções) | `offline_ok` | escopo `sql` |
| Model serving | `offline_ok` | escopo `model-serving` |
| Geração de imagem | `interactive_only` | precisa de Files (o volume do Unity Catalog) |
| Skills do Unity Catalog | `interactive_only` | lidas por Files |
| Files | `interactive_only` | `files` é proibido offline |
| Agentes | `interactive_only` | não comprovado offline |
| Outros serviços MCP do gateway | `interactive_only` | não comprovado offline |

Se a verificação de boot do próprio app descobrir que o gateway recusa a autorização offline, Genie One e busca na web também passam a `interactive_only` (motivo `gateway_mcp`, `shared/schedulesOffline.ts:83`).

## Limites e o envelope do administrador

- **No máximo uma execução por hora por agendamento.** Uma frequência cujas duas próximas execuções, em 7 dias, ficam a menos
  de 60 minutos uma da outra é recusada com `frequency_too_high`. O mínimo do administrador só pode aumentá-lo. **Não há
  total por usuário**: três agendamentos por hora são aceitos.
- **Por usuário:** um máximo de agendamentos (envelope). **Por execução:** o teto de custo (`maxRunCostUsd`) e os budgets do
  usuário, como no chat.
- **Muitos usuários:** em um workspace com muitos usuários, aumente `AGENTS_MAX_CONCURRENT_RUNS` (padrão 2, máximo 20) para que
  as execuções do início da hora não fiquem na fila por minutos.
- **Envelope (admin, Configurações → Agentes → Tarefas agendadas):** liga/desliga, custo máximo por execução, máximo de
  agendamentos por usuário, piso por hora. Desligar para as reivindicações na hora e, enquanto estiver desligado, **nenhum novo uso de credencial de usuário começa por qualquer motivo**: nem execuções, nem emissões do keep-alive, nem a autoverificação de boot (a rotação do chaveiro pode continuar; ela não usa token de usuário). As autorizações continuam envelhecendo: ao ligar, o keep-alive retoma no próximo despertar do banco já existente, e uma autorização que passe da janela de 90 dias de refresh com o envelope desligado exige que o dono faça **Renovar**. Ligue ou desligue os agendamentos só ali (ou por `PUT /api/admin/schedules/settings`):
  a escrita e cada reivindicação são serializadas no banco, então nenhuma execução nova começa depois que o desligamento é
  confirmado. Um `UPDATE` manual de `schedules_enabled` em SQL passa por cima dessa cerca. **O que "desligado" garante.** Toda renovação
  (um horário, um keep-alive, uma nova tentativa) e toda troca de código de autorização lê o interruptor persistido no banco
  imediatamente antes de apresentar uma credencial de usuário, e iniciar uma autorização também o lê. Desligado não apresenta
  nada e responde `admin_off`; um token que volte depois de o interruptor ser desligado é descartado
  (`server/domains/schedules/offlineGrant.ts:432,540`, `server/domains/schedules/routes/schedulesGrant.ts:219,261`). O limite aceito: uma chamada que já
  passou do portão ainda pode sair, então **no máximo uma chamada em andamento por fluxo (a renovação agendada e o callback de
  autorização) por usuário por réplica, ou seja, no máximo duas**, dentro de uma ida e volta ao banco mais o timeout de 10
  segundos do endpoint de token.
- **Nunca rode o motor localmente contra um banco compartilhado.** O motor, o keep-alive e a rotação de chaves só iniciam dentro do deployment de referência (`DATABRICKS_APP_NAME`, conferido com `SCHEDULES_APP_NAME` quando definido), ou com `SCHEDULES_ENGINE_LOCAL=1` em um banco cujo `app_settings` o marque como não produtivo (`server/domains/schedules/engineGuard.ts:1-23`). Um processo local no banco compartilhado apresentaria refresh tokens de usuários reais, o que pode destruí-los. **Uma restauração point-in-time ou uma cópia por branch do banco encerra todas as autorizações** (a cópia guarda refresh tokens já gastos de uma família de uso único): depois de uma, todo usuário seleciona **Renovar** uma vez.
- **Custo.** Zero de compute de job: não há job, notebook nem cluster. O custo do LLM cai no usuário (`requester` é o
  usuário, com o contexto de uso do app) no ledger de uso com o tipo `scheduled`, e os budgets do usuário se aplicam.

## Ligar e desligar

1. Pré-requisitos: um key store que o deploy conseguiu preparar (segredos do Unity Catalog, ou o secret scope de um metastore antigo; veja [a escada](#o-passo-único-do-deploy) e [os estados do card](#o-card-do-admin-e-os-estados-do-key-store)),
   usuários com `CAN_USE` no app, e o app alcançando o host do workspace para o endpoint de token.
2. Faça o [passo único do deploy](#o-passo-único-do-deploy), defina `SCHEDULES_ENABLED` como `'1'` no `app.yaml` e faça o redeploy.
3. Um administrador liga o envelope em **Configurações → Agentes → Tarefas agendadas**.
4. **Interruptores, do mais suave.**
   - *Envelope desligado* (imediato): nada é reivindicado, executado nem emitido para um usuário. Agendamentos e autorizações ficam; ao ligar de novo eles retomam sem recuperar horários perdidos (uma autorização que passou de 90 dias nesse meio-tempo exige **Renovar**).
   - *Remover `SCHEDULES_ENABLED` e fazer o redeploy*: as rotas respondem 404 e o motor para. As tabelas ficam.
   - *Apagar a integração* (um account admin, `databricks account custom-app-integration delete <id>`): todo refresh token
     é recusado: o endpoint de token responde `401 invalid_client` (observado ao vivo; quanto tempo uma autorização ativa leva para parar não foi medido). É o interruptor para todos. Veja o [runbook](#runbook-de-incidente).
   - A concessão é a única identidade: `SCHEDULES_IDENTITY` não existe mais. Um valor sobrando no ambiente de um deploy antigo é ignorado e o servidor registra isso uma vez na inicialização.

## Desligamento de pessoas

- **Usuário desativado:** o refresh é recusado e o app também verifica `active` a cada emissão: o código é `owner_inactive` e,
  em uma transação, **todos** os agendamentos da pessoa pausam como `paused_system('owner_inactive')`. A lista do admin os
  mostra em "inativos". Nada roda como service principal.
- **Usuário perde `CAN_USE` no app:** `app_access_revoked`, a mesma pausa.
- **Usuário perde um grant de dados:** a ferramenta falha dentro do turno, como no chat.
- **Usuário clica em Desativar:** a linha é apagada e os agendamentos pausam como `not_authorized`. A plataforma não tem
  chamada de revogação, então o último access token (uma hora) simplesmente expira; um refresh token roubado sobreviveria a
  ele, e por isso o [runbook](#runbook-de-incidente) apaga a integração.
- **Usuário reativado:** autoriza de novo; os agendamentos retomam sem recuperar horários perdidos.
- **App apagado:** nada consegue emitir token. Apague a integração para encerrar os refresh tokens.

## O card do admin e os estados do key store

Configurações → Administradores mostra, para os agendamentos, a linha da integração (cliente público, client id), a linha do
chaveiro (chave principal, criada, próxima rotação, último resultado; ou "ainda não criado"), um bloco **Armazenamento de
chaves**, o botão **Rotacionar chave agora**, só para incidentes, e um link de como auditar o uso das chaves
(`client/src/components/OauthConnectionAdminCard.tsx:195-282`). O bloco do key store mostra (`:215-246`, lógica de estado em
`client/src/lib/keyStoreCard.ts:33-47`):

- **Backend e Local**: `Unity Catalog secrets` com `<catalog>.<schema>`, ou `Secret scope` com o nome do scope. Nunca uma
  chave, um valor nem o endereço de um. Estas duas linhas, e não o motivo, dizem onde vão as novas chaves.
- **Por quê** (só quando há um motivo): um **código de causa** que registra por que o deploy escolheu este store, não qual
  store é. `privilege_model_1_0` significa que o metastore está no modelo de privilégios 1.0 e `CREATE SECRET` não pôde ser
  concedido no schema do app; ele é gravado tanto pelo degrau do secret scope **quanto pelo degrau do schema próprio**, então
  `backend = Unity Catalog secrets, motivo = privilege_model_1_0` é uma leitura normal do degrau do schema próprio
  (`scripts/schedules-oauth.sh:347-352`). `operator` significa que alguém passou `--key-store`. A frase do card para
  `privilege_model_1_0` fala de um secret scope que o app cria sozinho; leia-a junto com a linha de Backend, que é a verdade
  sobre qual store está em uso.
- **Uma linha de status e, quando há algo a fazer, uma linha de ação.** Exatamente um estado se aplica, nesta ordem de
  precedência (`keyStoreCard.ts:39-44`):

| Estado no card | Quando | O que significa e o que fazer |
|---|---|---|
| "Ainda não há chave utilizável" (`missing`) | o chaveiro não pôde ser carregado (`keyRingState = key_unavailable`) | nada está em cache e ainda não existe chave, ou o store não pôde ser alcançado: transitório. O app cria a primeira chave sozinho logo depois do primeiro acesso (veja [primeiro deploy](#o-passo-único-do-deploy)); se continuar assim, confira se o app alcança o store ou rode o deploy de novo com `--account-profile` |
| "O armazenamento de chaves não está disponível para o app, então os agendamentos estão desativados" (`unavailable`) | `keyRingState = uc_secrets_unavailable` ou `key_store_unavailable`: o app não pode usar os segredos do Unity Catalog (ou não tem um scope utilizável) | **os agendamentos estão desativados.** Corrija a causa e rode o deploy de novo com `--account-profile`. Em um metastore 1.0 o deploy escolhe sozinho o secret scope, então você só deveria ver isto quando a concessão falhou por outro motivo. Depois de apagar e recriar o app em `secret_scope`, o scope existe mas o novo service principal não tem acesso: rode o deploy de novo com `--account-profile` |
| "O armazenamento de chaves não está configurado corretamente, então os agendamentos estão desativados" (`not_configured`) | `keyRingState = not_configured`: os valores do key store estão ausentes ou malformados (`key_store_misconfigured`; falha fechada) | rode o deploy de novo |
| "O secret scope pode ser lido por outras pessoas, então nenhuma chave nova é criada e nada novo é selado" (`exposed`) | a ACL do scope não é exatamente `{service principal do app: MANAGE}`: uma entrada extra, um nome que outra pessoa tomou, ou uma ACL que o app não consegue ler (`key_store_exposed`; `server/keyStores.ts:150-167`, `server/domains/schedules/keyRotation.ts:141-148`) | as autorizações guardadas continuam descriptografando. O app nunca remove a ACL de outra pessoa: um administrador do workspace remove a entrada extra uma vez, e o estado some na próxima verificação da rotação. A visão também lista as entidades extras (`exposedPrincipals`), que o card não mostra |
| "Chaves antigas ainda são lidas de outro lugar depois de uma troca de backend ({n})" (`draining`) | `keyStore.draining > 0` | nada a fazer: elas se aposentam sozinhas |
| "O chaveiro está carregado" (`ok`) | nenhuma das anteriores | nada a fazer |

Quando uma chave registrada não pôde ser lida (`old_key_unreadable`), o card acrescenta "Chaves que não puderam ser lidas:
{n}"; só as autorizações seladas com essa chave são afetadas, e elas mostram `key_unavailable` até a chave voltar a ser
legível. A linha mais antiga "UC secrets indisponível para o app, então os agendamentos estão desativados…" continua para
`uc_secrets_unavailable` (`OauthConnectionAdminCard.tsx:271-275`).

### Prontidão no painel de Tarefas agendadas

Configurações → Agentes → Tarefas agendadas diz **por que os agendamentos ainda não podem rodar**, com as mesmas verificações
que o início da autorização do usuário usa (`client/src/components/schedules/AdminSchedulesPanel.tsx:98-112`,
`server/domains/schedules/routes/adminSchedules.ts:60-86`). A resposta são só booleanos (nenhum client id, host ou nome de escopo sai do
servidor):

- `integration`: a integração de login que o deploy configurou está presente: o client id (`OAUTH_CONNECTION_CLIENT_ID`), o host
  do workspace e o endereço do próprio app para o redirecionamento (`server/domains/schedules/offlineGrant.ts:173-179`);
- `keyStore`: **o chaveiro consegue criptografar**, a mesma verificação que o início da autorização faz. Uma configuração de
  store que o app consegue interpretar não basta: um store sem definição assume Unity Catalog e é interpretado sem erro mesmo
  sem nenhuma chave nele, então "pronto" não diz mais pronto antes de a primeira chave existir;
- `ready`: os dois. Quando não está pronto, o painel lista o que falta e a ação (o administrador da conta roda o deploy de novo
  com `--account-profile`). **Ligar os agendamentos antes disso ainda salva**; eles começam quando a configuração terminar.

O painel espera no máximo **5 segundos** pelo chaveiro. Uma sonda que não respondeu até lá é **indecisa, não "não pronto"**:
é informada como pronta e marcada com `readinessSlow: true` na resposta (o início da autorização, que espera sem prazo, também
não recusou). Só uma resposta é veredito: um chaveiro que rejeita, ou que não consegue criptografar, não está pronto
(`adminSchedules.ts:60-86,117-121`). O próprio painel mostra a linha "pronto" para uma sonda lenta; `readinessSlow` serve ao
monitoramento.

**Quem pode ler a chave.** Com `uc`, só o service principal do app (o dono); metastore admins e quem tem `MANAGE` não leem um
valor, mas podem conceder a si mesmos `READ SECRET`, o que é auditado. Com `secret_scope`, o service principal do app **e todo
administrador do workspace** podem ler o scope sem nenhum grant (a plataforma dá `MANAGE` em todo scope aos administradores do
workspace), e quem um titular de `MANAGE` adicionar. Essas leituras são auditadas, não impedidas. É o custo aceito do degrau do
secret scope em um metastore no modelo de privilégios 1.0.

## Solução de problemas

Cada código abaixo aparece na execução, no card ou na visão do admin. **Renovar** significa: abra **Meus agendamentos** e
selecione **Renovar** (a mesma janela de um clique da primeira vez).

### A página de consentimento mostra um nome ilegível e a autorização falha

Uma integração criada por um deploy antigo tem um nome com ponto médio. A página de consentimento do Databricks o mostra ilegível e depois recusa a autorização
(`Unexpected consent data received`), então nenhum callback chega. O deploy agora a nomeia em ASCII puro (`AI Prism - <app> - agendamentos`). Rodar de novo
`./deploy.sh --account-profile ...` reconhece a antiga e avisa, mas não a substitui, porque substituí-la encerra todas as autorizações guardadas. Rode com
`--recreate-integration` quando estiver pronto: todo usuário então autoriza de novo. Não rode dois primeiros deploys do mesmo app ao mesmo tempo, porque cada um pode
criar uma integração; se isso acontecer, mantenha uma e apague a outra.

### Códigos de autorização (`GrantCode`, `shared/schedulesOauth.ts`)

O que acontece com um horário vencido está em `grantDisposition` (`server/domains/schedules/grantDispatch.ts`): **pausa** (os
agendamentos do dono pausam como `paused_system` com esse motivo), **nova tentativa** (tentado de novo no próximo tick dentro
do período de tolerância; depois a execução é `skipped`; nada pausa) ou **pular** (o horário é pulado; nada é contado como
falha; nada pausa).

| Código | Horário | Significado | Correção |
|---|---|---|---|
| `not_authorized` | pausa | Sem autorização (nunca autorizou, ou Desativar) | Agende de novo ou **Renovar** |
| `grant_expired` | pausa | A autorização de 365 dias terminou, o refresh expirou (90 dias sem uso), ou a linha estava em uma chave aposentada | **Renovar** |
| `grant_revoked` | pausa | A plataforma respondeu que a autorização foi revogada, **ou a integração foi recriada**: o client id da autorização não confere mais, então nada é enviado à plataforma e nada é gravado (`server/domains/schedules/offlineGrant.ts:518`) | **Renovar**; se for inesperado, veja o [runbook](#runbook-de-incidente) |
| `owner_inactive` | pausa | O dono não é um membro ativo do workspace | Reative a conta e depois retome os agendamentos |
| `app_access_revoked` | pausa | O dono não tem mais `CAN_USE` no app | Conceda `CAN_USE` e retome |
| `grant_identity_mismatch` | pausa | A conta que autorizou não é o usuário conectado (um navegador compartilhado) | Entre como o usuário certo e **Renovar** |
| `grant_scope_invalid` | pausa | A autorização não tem um escopo offline ou traz um proibido | Um admin roda o script de deploy de novo (escopos) e depois **Renovar** |
| `grant_undecryptable` | pausa | A linha não pode ser descriptografada (a chave dela sumiu) | **Renovar**; se forem muitos usuários, confira o chaveiro no card do admin |
| `oauth_not_configured` | pular | Nível admin: a integração não existe ou está desativada (`invalid_client`) | Um account admin roda `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --recreate-integration <PROFILE>`; os usuários não são pausados |
| `token_endpoint_unavailable` | nova tentativa | O endpoint de token respondeu 5xx ou excedeu o tempo | Nada; transitório |
| `key_unavailable` | nova tentativa | A API de segredos do Unity Catalog está inacessível e não há chaveiro em cache | Nada; transitório, nunca é culpa do usuário |
| `lease_lost` | nova tentativa | Outro processo estava renovando a mesma autorização | Nada; transitório |

### Rotas e a janela de autorização

| Código (HTTP) | Onde | Significado |
|---|---|---|
| `feature_off` (200, campo `capability`) | `GET /api/schedules/grant` | `SCHEDULES_ENABLED` não é `'1'`; a interface mostra o estado desligado |
| `schedules_disabled` (404) | todas as outras `/api/schedules/grant*` | `SCHEDULES_ENABLED` não é `'1'` |
| `invalid_state` / `state_expired` / `state_used` (400) | callback | O retorno não é o que este navegador iniciou, passou de 10 minutos ou já foi usado. Comece de novo |
| `denied` (400) | callback | O usuário recusou na janela |
| `grant_scope_invalid` / `grant_expired` / `grant_revoked` / `grant_undecryptable` / `not_authorized` (400) | callback | Veja a tabela acima |
| `app_access_revoked` / `owner_inactive` / `grant_identity_mismatch` (403) | callback | Veja a tabela acima |
| `key_unavailable` (503, `Retry-After: 30`) | start, callback | Transitório; tente de novo (`server/domains/schedules/routes/schedulesGrant.ts:151,228`) |
| `token_endpoint_unavailable` (503, `Retry-After: 30`) | callback | Transitório; comece de novo |
| `oauth_not_configured` (503, sem `Retry-After`) | start, callback | Nível admin; o administrador precisa corrigir a integração |
| `admin_off` (403) | start, callback | O interruptor do administrador está desligado: nenhuma autorização começa e nada é trocado (`server/domains/schedules/routes/schedulesGrant.ts:219,261`) |
| `invalid_return` / `invalid_request` (400) | start | A rota de retorno não é uma rota hash permitida |
| `internal_error` (500) | qualquer | O log do servidor tem um código fixo; tente de novo e depois confira o banco e o log do app |

**Quando a janela de autorização não consegue começar.** Uma navegação do navegador para `GET /api/schedules/grant/start` (o
popup, ou o redirecionamento na mesma aba) que seja recusada por qualquer um dos códigos acima recebe **uma página curta
localizada** (português, inglês ou espanhol) em vez de JSON bruto: ela traz só um código fixo e uma de duas frases fixas
("Serviço indisponível no momento. Tente novamente em instantes." para os códigos que admitem nova tentativa,
`key_unavailable` e `token_endpoint_unavailable`, e "Não foi possível concluir a autorização." para qualquer outra recusa,
inclusive a integração não configurada e o interruptor desligado), avisa a página de agendamentos na hora pelo id da aba
(`BroadcastChannel`, com `localStorage` de reserva) e se fecha sozinha, ou, depois de cerca de um segundo, mostra a frase e um
link "Voltar ao AI Prism" se o navegador não a fechar. `Retry-After: 30` só é enviado para os dois códigos que admitem nova
tentativa. A página nunca traz causa, host ou segredo. Chamadores programáticos (fetch/XHR) continuam recebendo o JSON
(`server/domains/schedules/routes/schedulesGrant.ts:59,88-91,121-154,200-235`).

`token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed` e `no_turn_starter` descrevem o turno em si: o chat mostra o
erro, `turn_limit` espera um slot livre e, depois do limite de falhas, o agendamento pausa como `failing`. Um access token
que acaba no meio de um lote é emitido de novo uma vez.

## Auditoria

Toda emissão de token aparece sob a integração no log de auditoria da conta. Toda criação, leitura, atualização e exclusão de um segredo de chave aparece em `system.access.audit`. Com o key store `uc`, com `service_name = 'unityCatalog'` e `action_name` `createSecret`, `getSecret`, `updateSecret` ou `deleteSecret`, o segredo em `request_params['full_name']` e a entidade em `user_identity.email`. Só o service principal do app deveria tocar em uma chave. Em um SQL
warehouse (precisa de acesso às system tables):

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'unityCatalog'
  AND action_name IN ('createSecret', 'getSecret', 'updateSecret', 'deleteSecret')
  AND request_params['full_name'] LIKE '%.schedules_token_key_%'
  AND user_identity.email <> '<app service principal application id>'
```

Com o key store `secret_scope` o serviço é `secrets` e o scope vai em `request_params['scope']` (a chave em
`request_params['key']`); `getSecret`, `putAcl` e `deleteScope` são os que importam:

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'secrets'
  AND action_name IN ('getSecret', 'putAcl', 'deleteScope')
  AND request_params['scope'] = '<scope>'
  AND user_identity.email <> '<app service principal application id>'
```

Um `getSecret` inesperado: faça o passo 1 do [runbook](#runbook-de-incidente). Um `putAcl` inesperado: remova essa entrada de
ACL (o card então limpa `key_store_exposed`). Todo administrador do workspace pode ler este scope sem um grant, então um
`getSecret` de um administrador pode acontecer e é exatamente o que esta consulta mostra. As linhas aparecem cerca de 70
minutos depois do evento. `getSecret` também é registrado para a leitura dos metadados de um segredo, então não distingue a leitura de um valor da de metadados: trate qualquer linha de outra entidade como digna de olhar. Metastore admins e quem tem
`MANAGE` não conseguem ler um valor, mas podem conceder a si mesmos `READ SECRET`; esse grant também é auditado, então crie
um alerta para qualquer linha que esta consulta devolva. O card do admin também conta "possível reutilização de token": um
`invalid_grant` em uma autorização renovada há menos de uma vida de refresh. Ele não se distingue de uma queda entre a
renovação e o commit, que a cerca do banco torna rara; o sinal, portanto, é um pico e não um evento isolado.

## Runbook de incidente

Ações pontuais. Nada aqui é rotina.

1. **Suspeita de comprometimento do app ou de leitura da chave** (uma linha inesperada na consulta de auditoria, ou um pico de
   possível reutilização):
   1. um administrador **desliga** o envelope;
   2. um account admin apaga a integração (`databricks account custom-app-integration delete <id>`): todo refresh token é recusado (`401 invalid_client`);
   3. um administrador seleciona **Rotacionar chave agora** no card do admin (`POST /api/admin/schedules/rotate-key`, auditado antes de agir), para que a próxima chave seja nova;
   4. um account admin roda `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --recreate-integration <PROFILE>` (a integração nova tem um client
      id novo, então toda autorização antiga fica inutilizável por construção);
   5. um administrador **liga** o envelope. Cada usuário seleciona **Renovar** uma vez.
2. **Suspeita sobre a autorização de um usuário:** um administrador apaga a autorização desse dono (a linha some). O token da
   plataforma vive até o TTL de uma hora, a menos que o passo 1.2 seja feito para todos ou o provedor de identidade desative
   o usuário.
3. **Uma chave lida por outra pessoa:** revogue o acesso dessa entidade e depois faça o passo 1.
4. **A integração foi apagada por engano:** faça o passo 1.4. Os usuários fazem **Renovar** uma vez.

**Rejeitado de propósito** (registrado no [modelo de ameaças](security-threat-model.md#322-agendamentos-offline-a-aresta-da-autorização-offline)):
um client secret (não pode ser rotacionado), uma chave em secret scope (texto puro na página Environment do app), um job ou
notebook por usuário (execução de código como o usuário) e qualquer escopo que escreva arquivos ou execute jobs.

## Limpeza de jobs bridge que sobraram

O desenho anterior criava um job bridge serverless por usuário. Se restar algum de um build antigo, ele carrega as tags
`ai_prism_app=<app name>` e `ai_prism_kind=schedule_bridge` e pode ser listado e apagado por tag (rode como administrador do
workspace; revise a lista antes):

```bash
APP=ai-prism   # o nome do seu app (a tag ai_prism_app)
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | "\(.job_id)\t\(.creator_user_name)\t\(.settings.name)"'

# Depois de revisar a lista, apague:
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | .job_id' \
  | xargs -I{} databricks jobs delete {} -p <PROFILE>
```

Os arquivos de script ficam em `/Users/<user>/.ai-prism/` de cada usuário; eles podem apagá-los.

## A página da conexão OAuth, incorporada

Esta página substitui a `oauth-connection.md`. A conexão que aquela página descrevia (uma integração para agendamentos
offline e um aviso de uso de budget) agora é só a integração de agendamentos acima: um cliente público sem nada a rotacionar.
O aviso de uso de budget não faz parte do 2.0.0 e continua oculto. Sem a integração o app funciona por completo, e os
agendamentos aparecem como *não configurados* (a aba fica desativada, com um hover que diz que o administrador ainda não os
configurou).

## Referências

- [Modelo de ameaças](security-threat-model.md#322-agendamentos-offline-a-aresta-da-autorização-offline): a aresta da autorização offline e as alternativas rejeitadas.
- [Onboarding e implantação](onboarding-deployment.md): os pré-requisitos e o passo único.
- [Tags e atribuição de custo](tags.md): as tags dos jobs bridge que sobraram.
- [Agentes](agents.md): agentes agendados (outra funcionalidade, com agendador próprio; elas também rodam como o dono, por esta autorização, ADR-0031).
