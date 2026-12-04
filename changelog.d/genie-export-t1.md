### Added

- **Servidor do "Baixar resultado completo (CSV)" de respostas da Genie One.** A Genie devolve ao app só 50 linhas de amostra
  (5.000 no máximo, no bloco interno dela), então o CSV de uma tabela do chat nunca trazia o resultado inteiro. Agora o
  servidor guarda, junto da chamada de ferramenta, o SQL que a Genie executou (`chat_tool_calls.result_refs`, migração 0035; o
  SQL nunca vai ao navegador) e, sob demanda, executa esse SQL de novo com o token **de quem baixa** (Statement Execution,
  `EXTERNAL_LINKS` + CSV), de modo que filtros de linha e máscaras do Unity Catalog valem como na Genie. O arquivo é
  transmitido por streaming, sem ficar na memória: BOM único, cabeçalho único, proteção contra fórmulas (`=`, `+`, `-`, `@`)
  só em colunas de texto, teto de 1 GiB (`GENIE_EXPORT_MAX_BYTES` só pode baixar o teto), cancelamento do statement quando o
  navegador desconecta ou passam 10 minutos. Pode exportar o dono do chat e, em chat de projeto, qualquer membro do projeto,
  cada um com a própria identidade; quem recebeu um compartilhamento ao vivo não exporta. Rotas: `POST
  /api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export`, `GET|DELETE /api/full-exports/:exportId` e `GET
  /api/full-exports/:exportId/file`. O recurso sai **desligado**: só `GENIE_FULL_EXPORT=on` o liga (qualquer outro valor, ou ausente, deixa as quatro rotas em 404 e tira `exportRefs` do payload das mensagens, então a interface não mostra nada). O botão na interface vem na tarefa seguinte.
- **Somente leitura garantido pelo Databricks, não pelo nosso parser.** O SQL guardado vem de um modelo e um `SELECT` pode ter efeito
  colateral (`SELECT create_file(...)` grava arquivos), e um analisador de texto não consegue provar o contrário. Por isso a execução
  da exportação troca o token de quem baixa por um limitado a `sql:restricted-query` (`/oidc/v1/token`) e envia o statement só com ele:
  o workspace recusa DML, DDL e acesso a volumes nessa sessão. Se a troca falhar, a rota responde `503 readonly_unavailable` e **nenhum**
  statement é enviado (não há retorno ao token completo); a interface deve oferecer "Abrir na Genie". O token restrito faz uma única
  requisição e não é guardado; status, blocos e cancelamento usam o token de quem baixa, porque o workspace os recusa ao token restrito.
- **Só se exporta o que a Genie executou com sucesso.** Um item entra em `result_refs` apenas se `genie_get_query_result` disser
  `ready` e `SUCCEEDED`, e o SQL é guardado byte a byte (se tiver NUL ou surrogate solto, que o `jsonb` não guarda, o item não é exportável).
  A verificação de texto virou só de forma (`isSingleSelectStatement`): uma única consulta `SELECT`/`WITH ... SELECT`. A lista de palavras
  proibidas saiu, e colunas chamadas `set`, `use`, `call` ou `copy` voltam a funcionar.

### Deploy notes

- A migração `0035_tool_call_result_refs` adiciona uma coluna anulável a `chat_tool_calls` (sem política nova; o total continua em 173).
  O usuário que baixa precisa de CAN USE no SQL Warehouse do app (`SQL_WAREHOUSE_ID`) e de SELECT nas tabelas da consulta.
- O token do usuário no app (`x-forwarded-access-token`) precisa ser aceito em `POST /oidc/v1/token` com `scope=sql:restricted-query`
  (o escopo `sql` já está em `user_api_scopes`). Isso foi medido com um token OAuth de usuário, **não** com o token de um app implantado:
  depois do primeiro deploy, confira que a exportação não responde `503 readonly_unavailable`; o log traz `genie_readonly_exchange_failed`
  com o status HTTP e o código OAuth, nunca o token. Se o workspace recusar a troca, a exportação completa fica indisponível e só "Abrir na Genie" é oferecido.
- **Exportação completa da Genie sai desligada.** Nem `app.yaml` nem o bundle definem `GENIE_FULL_EXPORT`; um deploy novo não a oferece. Depois do
  deploy final, ligue com `GENIE_FULL_EXPORT=on` e faça a verificação P1b (`docs/operations.md` §6.20): inicie uma exportação e, se ela responder
  `503 readonly_unavailable` com a linha de log `genie_readonly_exchange_failed`, o workspace recusa a troca do token on-behalf-of por
  `sql:restricted-query`: volte para `off` e fique com "Abrir na Genie".
