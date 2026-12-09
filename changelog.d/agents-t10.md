### Added

- **Cliente A2A: agentes externos no catálogo e no chat (agentes, T10).** Um administrador cadastra um agente A2A 1.0 pela URL do
  cartão em Configurações → Agentes (`/api/admin/agent-catalog`: cadastrar, verificar, ligar e desligar, remover; tudo auditado como
  `agent_catalog.*`). O cartão é lido **sem nenhuma credencial**, só do próprio host e sem seguir redirecionamentos; o cadastro
  nasce desligado. O agente liga-se ao chat como uma ferramenta `agent`: resposta em streaming (SSE) ou `SendMessage` com consulta
  da tarefa, `CancelTask` ao parar, e o `contextId` da conversa guardado por chat e agente. O token do Databricks só vai a hosts deste workspace; um agente em outro host usa uma credencial do app: o cadastro guarda só a
  referência de um segredo do Unity Catalog (`catalogo.esquema.segredo`), que o service principal do app lê na hora da chamada
  (cache curto em memória, `A2A_SECRET_TTL_MS`, padrão 5 minutos; nunca gravado nem exibido). O acesso se controla no Unity
  Catalog: o cartão mostra o `GRANT` a executar quando o app não consegue ler o segredo. O agente mostra o selo "Executa como o
  app". O cartão de administração fica em Configurações → Ferramentas, independente do recurso de agentes agendados. O texto devolvido é limitado a 20.000 caracteres e marcado como
  externo e não confiável; os logs trazem só um código. Textos em português, inglês e espanhol.
