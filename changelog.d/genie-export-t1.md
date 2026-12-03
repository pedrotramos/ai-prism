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
  /api/full-exports/:exportId/file`. `GENIE_FULL_EXPORT=off` desliga o recurso. O botão na interface vem na tarefa seguinte.

### Deploy notes

- A migração `0035_tool_call_result_refs` adiciona uma coluna anulável a `chat_tool_calls` (sem política nova; o total continua em 173).
  O usuário que baixa precisa de CAN USE no SQL Warehouse do app (`SQL_WAREHOUSE_ID`) e de SELECT nas tabelas da consulta.
