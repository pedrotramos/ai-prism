<!-- i18n: source=docs/agents.md source-hash=dc6e7e3d78df1fd9e14d1422c26439c67dfc3a4d status=current -->
# Agentes

[English](../agents.md) · **Português (Brasil)** · [Español](../es/agents.md)

O AI Prism tem um só lugar para agentes: a aba **Agentes** (`#/agents`). Ela lista todos os agentes que uma pessoa pode
usar, venham de onde vierem, e qualquer um deles pode ser chamado em um chat. Esta página explica as três origens, como
os agentes do Agent Studio são construídos, versionados e compartilhados, como os agentes A2A são registrados e qual
credencial cada um usa, e como funcionam os [agentes agendados](#agentes-agendados).

Duas regras valem para toda origem, e são as que se deve ler antes de qualquer outra coisa:

- **Uma execução age como a pessoa que a iniciou, com as credenciais dela.** Isso vale para agentes do Studio, agentes
  Unity Gateway e agentes A2A em `databricks-obo` ou `oauth2-user`. Compartilhar um agente nunca compartilha acesso a
  dados: quem o executa usa o próprio token, então vê só os dados que já podia ver. Há uma exceção, e ela é visível: um
  agente A2A em `app-credential` executa como o app (mostra **Executa como o app**). Um
  [agente agendado](#agentes-agendados) também age como o seu **dono**, pela autorização offline dele.
- **Um agente que chama outro agente não é permitido.** A execução tem um nível só: dentro dela, nenhum agente do
  Studio, A2A ou Unity é oferecido como ferramenta.

## O catálogo unificado

O catálogo tem três origens. Cada cartão traz um **selo de origem**, a única diferença entre elas na interface.

| Selo | O que é | Quem vê |
|---|---|---|
| **Studio** | Um agente construído no Agent Studio. | O dono, as pessoas e os grupos com quem foi compartilhado e todos de um compartilhamento de workspace ou de conta aprovado por um administrador. |
| **A2A** | Um agente externo que fala o protocolo A2A, registrado e ativado por um administrador. | Todos, enquanto estiver ativo. |
| **Unity Gateway** | Um endpoint de agente do Model Serving do workspace. | Quem tem `CAN_QUERY` no endpoint. |

A aba tem busca e os filtros **Todos**, **Meus**, **Compartilhados comigo**, **Unity Gateway** e **A2A**. O cartão mostra o
estado (**Pronto**, **Requer login**, **Sem acesso**, **Indisponível**, **Cartão inválido**) e, para um agente A2A que usa a
credencial do próprio app, o selo **Executa como o app**. **Usar no chat** (ou `@` no campo de mensagem) coloca o agente na
conversa, e o modelo também pode chamá-lo como ferramenta. Se uma origem estiver lenta ou fora do ar, as outras continuam
listando e a aba diz qual falhou.

A lista vem de `GET /api/agent-catalog`. Só um `false` explícito na configuração `agents_catalog_enabled` desliga o
catálogo inteiro; as rotas passam a responder `404 agents_disabled`.

## Agent Studio

O Agent Studio (`#/agents/studio/:id`, aberto por **Criar agente**) é um editor de grafos. A paleta tem nós em cinco
categorias: gatilho, IA, lógica, **Aprovação** e saída. Você os liga no canvas, ajusta cada nó no inspetor e vê os
problemas marcados nos nós. Uma pessoa pode ter 25 agentes do Studio.

**Todo salvamento é uma versão.** Salvar grava a próxima versão imutável do grafo; nada é sobrescrito. Salvar o que a
última versão já é não cria outra. Duas pessoas salvando ao mesmo tempo recebem `409 version_conflict`, e o editor
oferece recarregar. **Publicar** fixa uma versão existente: a que as pessoas com quem você compartilhou o agente
executam. Publicar nunca cria versão, e um rascunho com problemas abertos pode ser salvo, mas não publicado. **Carregar
como rascunho** copia uma versão antiga de volta para o editor.

O painel lateral tem três abas:

- **Nó**: as configurações do nó selecionado.
- **Executar**: digite uma entrada e clique em **Executar**. Os passos aparecem ao vivo com os tempos de trabalho e de
  espera, e **Parar** cancela. Se o editor tem alterações não salvas, **Salvar e executar** as salva antes como uma nova
  versão, de modo que o que roda é o que você vê. O dono e os editores executam qualquer versão salva; as demais pessoas
  executam a publicada.
- **Versões**: a lista, com **Publicar**, **Executar esta versão** e **Carregar como rascunho**.

**Nós de aprovação.** Um nó **Pedir aprovação** pausa a execução até a pessoa que a iniciou clicar em **Aprovar** ou
**Rejeitar**. Um nó que pode enviar dados para fora do workspace (um conector) também pergunta antes de enviar, e o
diálogo mostra o que está para ser enviado. A execução é limitada pelo tempo ativo (270 s por padrão), pelo tempo que
passa esperando pessoas (300 s e 20 aprovações por padrão) e por um teto total (`agent_studio_wall_budget_ms`, 570 s por
padrão), então quem se ausenta não deixa uma execução aberta. Cada pessoa pode ter três execuções ao mesmo tempo em uma instância do app (cada processo conta as suas, então o limite não é compartilhado entre instâncias).

Só um `false` explícito em `agent_studio_enabled` desliga o Studio (`404 agents_disabled`).

## Compartilhar um agente do Studio

**Compartilhar** no Studio abre o diálogo de compartilhamento. Há dois tipos.

**Pessoas e grupos.** O dono adiciona pessoas (por e-mail) e grupos, cada um como **Usuário** (executa a versão
publicada) ou **Editor** (também edita, salva e publica). Os nomes são conferidos no workspace com o token do dono antes
de qualquer gravação; se o workspace não consegue confirmá-los, nada é salvo. Vale na hora, e cabem até 200 pessoas e
grupos por agente. Só o dono altera a lista. O nome é guardado sem espaços nas pontas e em minúsculas, para pessoas e
grupos, então "Data Team" e "data team" são o mesmo membro; depois de **Salvar acessos** a lista mostra a grafia que foi
guardada.

**Todo o workspace ou toda a conta.** O dono escolhe uma versão e pede a um administrador um compartilhamento de
**workspace** ou de **conta**. É um pedido, não uma concessão:

1. Um administrador o analisa em **Configurações → Agentes → Compartilhamentos amplos de agentes**. A tela mostra a
   definição daquela versão exata (somente leitura) e os conectores para os quais ela pode enviar dados. O agente nunca
   é executado ali.
2. **Aprovar esta versão** envia o hash da versão que o administrador leu. Se o dono mudou qualquer coisa, a resposta é
   `409 hash_mismatch` e nada é aprovado.
3. **Rejeitar** e **Revogar** exigem um motivo de até 500 caracteres.
4. **Não há autoaprovação.** O dono do agente não decide o próprio pedido (`403 own_request`), então uma implantação
   precisa de um segundo administrador.
5. O dono é avisado no sino (**Notificações**). Ele pode retirar um pedido pendente ou **Parar de compartilhar** um
   aprovado a qualquer momento.

Quem recebe o agente por um compartilhamento executa a versão aprovada, com o próprio token. Só um `false` explícito em
`agent_broad_share_enabled` desliga essa fila.

## Agentes A2A

[A2A](https://a2a-protocol.org) é um protocolo aberto para conversar com agentes que rodam em outro lugar. Um
administrador os registra em **Configurações → Ferramentas → Agentes A2A**; depois as pessoas os usam como qualquer outro
agente.

- **O registro** pede a **URL do cartão do agente** (https), como a chamada é executada e um nome de exibição opcional. O
  app lê o cartão sem credencial e só do próprio host. Uma entrada nova fica desligada até o cartão e, se for o caso, o
  segredo serem verificados (**Verificar o cartão e o segredo**); só então um administrador liga **Disponível no chat**.
  Remover um agente tira o acesso na hora.
- **Streaming e polling.** Se o cartão diz que o agente faz streaming, o app usa uma chamada em streaming; senão envia a
  mensagem e consulta a tarefa. **Parar** no chat envia um cancelamento à tarefa remota (`CancelTask`).
- **Segurança.** Toda requisição passa pela proteção de saída do app. O cartão não consegue desviar uma credencial para
  outro host, e o que o agente remoto diz é tratado como texto não confiável: é limitado e nunca vai para um erro ou um
  log.

### As três estratégias de credencial

| Estratégia | Envia | Para quais hosts | A chamada executa como |
|---|---|---|---|
| `databricks-obo` | O token Databricks da própria pessoa. | Só este workspace, seus Apps e hosts listados como `databricks:` em `A2A_ALLOWED_HOSTS`. Nunca um host externo. | A pessoa. |
| `oauth2-user` | O token da própria pessoa no provedor, obtido por uma autorização (PKCE). | Só os padrões de host do provedor. | A pessoa. |
| `app-credential` | Um segredo que o app lê do Unity Catalog. | Só o host do próprio agente. | **O app.** O agente remoto perde a autorização por pessoa, por isso um administrador ativa agente a agente e o cartão mostra **Executa como o app**. |

Um token Databricks nunca é a credencial de um agente externo e nunca é o plano B quando outra estratégia não tem o que
enviar: a chamada falha com um pedido de login.

### Configurar `databricks-obo`

Registre o cartão com **A pessoa que usa (login Databricks)**. O host do cartão deve ser este workspace ou um dos seus
Apps. Para permitir outros hosts Databricks, o operador os lista em `A2A_ALLOWED_HOSTS`, separados por vírgula, cada um
como `databricks:<padrão de host>`. Entradas sem o prefixo `databricks:` são ignoradas.

### Configurar `oauth2-user`

1. O operador define `A2A_TOKEN_ENC_KEY` (32 bytes aleatórios em base64, vindos de um recurso de segredo, nunca um
   literal no `app.yaml`). Ela sela os tokens de cada pessoa em repouso (AES-256-GCM). Defina `A2A_OAUTH_REDIRECT_BASE`
   só para trocar o endereço para o qual o provedor devolve as pessoas; por padrão o app usa `DATABRICKS_APP_URL`.
2. O administrador adiciona o provedor em **Provedores de login (OAuth)**, junto dos agentes A2A (identificador, URLs de
   autorização e de token, client id, escopos, os padrões de host para os quais o token pode ser enviado e, se for o
   caso, o segredo do cliente como referência do Unity Catalog). A tela mostra o endereço de retorno a registrar no
   provedor.
3. O administrador registra o agente com **A pessoa, pelo login de um provedor** e o nome do provedor. Os padrões de host
   do provedor precisam incluir o host do próprio agente.

Para a pessoa: quando o agente precisa de acesso, o chat mostra um cartão com **Autorizar** (**Autorizar de novo** se
expirou). Depois que o provedor a devolve ao app, **Tentar novamente** repete a chamada. **Configurações → Conexões MCP →
Minhas conexões** lista cada provedor com **Conectar**, **Reconectar** e **Desconectar**; Desconectar apaga os tokens
guardados.

Como os tokens ficam seguros: o `state` do fluxo é selado, amarrado à pessoa e ao navegador, vale dez minutos e só pode
ser usado uma vez, registrado em um livro-razão no Postgres para valer em todas as réplicas. Um token é renovado pouco
antes de expirar, e um token expirado nunca é enviado. Se o provedor recusa a renovação (`invalid_grant`), o app apaga
exatamente a credencial que tentou renovar, de modo que uma mais nova salva nesse meio-tempo não se perde, e a pessoa
autoriza de novo. Um provedor que só está fora do ar não desconecta ninguém.

### Configurar `app-credential`

1. No Unity Catalog, crie um segredo (`catalog.schema.secret`) com a credencial do agente.
2. Registre o agente com **O próprio app (um segredo do Unity Catalog)** e a referência. Só a referência é guardada.
3. Se o app ainda não consegue ler o segredo, a entrada mostra o que falta e o comando a executar (**Copiar o GRANT**).
   Execute-o em um editor SQL como alguém que pode conceder no esquema, com o service principal do app no lugar de
   `<sp>`:

   ```sql
   GRANT USE CATALOG ON CATALOG `catalog` TO `<sp>`;
   GRANT USE SCHEMA, READ SECRET ON SCHEMA `catalog`.`schema` TO `<sp>`;
   ```

4. **Verifique o cartão e o segredo** de novo e ligue o agente. Ele não pode ser ligado enquanto o segredo não for
   legível.

Quem lê o segredo na hora da chamada é o service principal do app, nunca o token de uma pessoa. O valor fica só na
memória, por `A2A_SECRET_TTL_MS` (padrão cinco minutos, entre 10 segundos e 15 minutos), e nunca é gravado no banco, em
um log ou em uma resposta. Se o Unity Catalog falha depois de a entrada expirar, o valor antigo não é usado. Se o agente
remoto o recusa, o app o lê mais uma vez, então um segredo rotacionado funciona sem reiniciar.

Outras configurações opcionais: `A2A_REQUEST_TIMEOUT_MS` e `A2A_STREAM_TIMEOUT_MS` (limites de tempo de requisição e de
streaming).

## Agentes Unity Gateway

Os endpoints do Model Serving que são agentes aparecem como cartões **Unity Gateway**. Eles são listados e chamados com
o token da própria pessoa, então é a plataforma que decide quem os vê e consulta (`CAN_QUERY`); o service principal do
app nunca é usado. Se a plataforma responde 403 para um endpoint, o cartão fica oculto para aquela pessoa por dez
minutos.

Os **serviços de agente** do Unity Catalog ainda não são oferecidos. A documentação deles diz que a invocação em
tempo de execução não está disponível (Beta), então o app não os lista nem os chama. É uma verificação fixa no código,
que muda no dia em que existir uma rota de invocação.

## Agentes agendados

Os agentes agendados mudaram de lugar: ficam em `#/agents/schedules` (**Agentes agendados** na aba Agentes e na barra lateral),
sem se misturar ao catálogo. É uma funcionalidade à parte, com aprovação própria, descrita a seguir.



Um agente agendado é um prompt salvo que o AI Prism executa sozinho, num horário definido, sem ninguém no teclado.
Cada execução cria um novo chat no histórico do dono, com a resposta e qualquer deck, planilha ou documento que ela
tenha produzido.

A funcionalidade vem **desligada**. Esta página explica como quem uma execução sem supervisão age e a que dados ela
chega, porque essa é a decisão que o administrador toma ao aprovar um agente.

### Como ligar

Duas chaves, as duas são necessárias:

1. O operador define `AGENTS_ENABLED=1` no ambiente do app (`app.yaml`) e faz o redeploy. Sem isso as rotas
   respondem `404 agents_disabled`, nenhum agendador inicia e a interface fica oculta. A única exceção é
   `GET /api/agents/status`, que responde `200` com `{"enabled": false, "reason": "env_off"}` para a interface saber
   que a funcionalidade está desligada e ocultá-la.
2. Um administrador liga os agentes em Configurações (a configuração `agents_enabled`). Enquanto ela estiver
   desligada, um agente ainda pode ser escrito e enviado para aprovação, mas não pode ser ativado e "executar agora"
   é recusado.

Para reverter, desligue a configuração (suave) e depois remova `AGENTS_ENABLED` e faça o redeploy (completo). Os dois
caminhos mantêm todas as definições e o histórico de execuções.

Os administradores também definem, no mesmo lugar:

| Configuração | Padrão | Faixa | Significado |
|---|---|---|---|
| `agents_max_run_cost_usd` | 1.0 | 0.05 – 50 | Uma execução que atinge esse custo para na próxima chamada ao modelo; a resposta até ali é mantida, com um aviso. |
| `agents_approval_days` | 90 | 1 – 365 | Quanto tempo dura uma aprovação. Depois disso o agente para e o dono precisa reenviá-lo. |

Toda mudança de configuração e toda decisão grava uma linha na auditoria de administração.

### Ciclo de vida de um agente

1. O dono escreve o agente (instruções, prompt, modelo, ferramentas, agenda opcional) e o salva como **rascunho**.
   Cada dono pode ter 10 agentes.
2. O dono **envia** o agente. Ele passa a **pendente**.
3. Um administrador revisa a definição e **aprova**, **rejeita** (com um motivo) ou, depois, **revoga**. A tela envia
   o hash da definição que mostrou; se o dono editou o agente nesse meio-tempo, a aprovação é recusada com `409` e
   nada é gravado, de modo que o administrador nunca aprova algo que não leu.
4. O dono **ativa** a agenda. Isso é recusado a menos que o agente esteja aprovado, a aprovação não tenha expirado e
   a configuração esteja ligada. Ativar calcula o próximo horário de execução a partir da agenda e do fuso horário.
5. **Executar agora** enfileira uma execução manual de um agente aprovado. Enquanto uma execução estiver na fila ou em
   andamento, outra é recusada com `409 busy`.

**Qualquer edição do que o administrador aprovou anula a aprovação.** O próprio banco de dados devolve o agente a
rascunho e o desliga no mesmo comando, então nenhuma rota pode esquecer. Só o nome e a descrição mudam sem nova
aprovação. Uma execução sempre roda o snapshot aprovado, nunca a linha em edição, e confere no início que a aprovação
ainda é válida.

### Como quem uma execução sem supervisão age

| Parte da execução | Identidade |
|---|---|
| O gateway de modelos, cada ferramenta e cada chamada MCP | **O dono**, pela autorização offline dele (a mesma das tarefas agendadas) |
| O chat, suas mensagens e artefatos, o registro de uso | O **dono**: as linhas são dele, como se ele tivesse enviado a mensagem |
| Reivindicar um horário, o lease e o registro do resultado | A identidade de sistema do agendador (só contabilidade no banco; sem plano de dados) |
| O registro de que a execução começou e terminou | Um ator de sistema na auditoria de administração (só códigos e ids, sem e-mail nem texto), com `run_as: user` |

Ninguém está conectado quando uma execução começa, então ela usa a **autorização offline** do dono: a que ele deu em
**Meus agendamentos** (ADR-0026, ADR-0031). O app gera um token de curta duração para o dono a cada execução e gera outro
uma vez se o token não durasse até o fim. **Não há fallback para o service principal do app nem chave para
reativá-lo**; a chave de desligamento do recurso continua sendo `AGENTS_ENABLED`.

Se a autorização do dono não existe, expirou ou foi revogada, a execução falha com `grant_required` e o agente é
**desligado** (o cartão diz que precisa de autorização; o dono autoriza de novo e o ativa). Se o endpoint de tokens só
está indisponível (`grant_unavailable`), a execução conta como falha transitória e o próximo horário tenta de novo.
Enquanto o administrador não configura a integração (`grant_held`), as execuções são puladas sem contar como falha.

#### O que ela pode fazer

- Criar um novo chat do dono, com o nome do agente e o horário da execução no título.
- Gravar as mensagens, as chamadas de ferramenta e os artefatos desse chat.
- Ler o template de deck e o modelo de imagem selecionados pelo dono.
- Chamar o modelo e as ferramentas que o administrador aprovou.

#### O que ela não pode fazer

- Ler os outros chats do dono: a execução começa num chat novo e vazio, e a busca no histórico entre chats não é usada.
- Ler ou gravar as memórias do dono, nem usar o contexto de projetos.
- Usar as conexões MCP adotadas pelo dono que não estejam listadas no agente: uma execução tem exatamente as
  ferramentas que o administrador aprovou.
- Usar serviços MCP cuja classe de credencial seja `per_user`, `shared` ou `unverified`. Só a classe `databricks` é
  admitida, e só serviços do catálogo MCP dos administradores.
- Chamar `web_search` enquanto a política de ferramentas da organização a mantiver desligada.
- Rodar uma definição diferente da aprovada, nem sobreviver à sua aprovação.

### A que dados uma execução sem supervisão chega

Este é o ponto a ler antes de aprovar.

`genie_one` e as ferramentas MCP da classe `databricks` leem dados do Unity Catalog **com as permissões do dono**, exatamente
como se o dono as executasse no chat. Um agente agendado nunca vê dados que o dono não vê: uma tabela que o dono não
pode ler faz a chamada da ferramenta falhar, como falharia para o dono.

O que decorre disso para os administradores:

- **Atualizar a partir da 2.0.x muda como quem os dados são lidos.** Antes, os agentes agendados liam pelo service
  principal do app. Um agente que dependia de dados que só o service principal alcançava agora falha com um erro claro
  (`owner_permission_denied` da ferramenta, ou `grant_required` quando o dono nunca autorizou). Dê ao dono acesso aos
  dados, ou peça que ele autorize em **Meus agendamentos**, e ative o agente de novo. As execuções passadas mantêm
  `run_as = app_sp` no histórico.
- A tela de aprovação lista cada ferramenta do agente e marca as que leem dados do workspace. Aprove essas com
  critério: elas rodam com o acesso do dono.
- Um agente que só usa `web_search`, `generate_image` ou as ferramentas de deck, planilha e documento não lê dados do
  workspace.
- O resultado vai apenas para o chat do dono. Não existe canal de entrega por e-mail, webhook ou outro.
- Trate a saída das ferramentas como não confiável: uma página ou uma tabela pode conter texto que tenta conduzir o
  agente. Por isso o conjunto de ferramentas é fixado na aprovação e cada ferramenta tem o mínimo de privilégio.

O AI Prism não altera nenhuma permissão no workspace.

### Referência: API HTTP

Donos (`/api/agents`): `GET status`, listar, criar, obter, `PATCH` (exige `revision`; uma desatualizada responde
`409 conflict`), excluir, `submit`, `enable`, `disable`, `run`, `runs`, `tool-options` (somente leitura: os tipos de ferramenta e os serviços do catálogo gerenciados pelo Databricks que um
agente pode usar, com a política de ferramentas da organização aplicada) e `schedule-preview` (somente leitura: descreve um agendamento e lista as próximas três
execuções com as mesmas funções do agendador, sem tocar em nenhum registro). Um registro que não é do solicitante responde
`404 not_found`, exatamente como um que não existe.

Administradores (`/api/admin/agents`): a fila de revisão com o hash atual e a identidade de cada ferramenta, `approve`
(`expectedHash`, `days` opcional), `reject` (`reason`), `revoke` e `settings` (leitura e escrita).

Os erros trazem um código estável em `error` e em `code`; a interface o traduz. Erros de execução que desligam a agenda
na hora: `approval_expired`, `approval_changed`, `grant_required`, `tool_not_admitted`, `model_not_allowed`, `sp_model_denied`,
`sp_no_user_credentials`, `owner_permission_denied`. Três falhas transitórias seguidas (`grant_unavailable`, `gateway_error`,
`timeout`, `lease_lost`, `lease_expired`, `db_error`) também a desligam.
