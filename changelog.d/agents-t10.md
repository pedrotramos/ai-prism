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

### Security

- **O transporte http de loopback do cliente A2A não pode ser ligado em produção (agentes, T10).** `A2A_ALLOW_INSECURE_LOCAL=1` só vale
  fora de `NODE_ENV=production` e fora do runtime de Apps; e um Agent Card com mais de 16 interfaces é recusado inteiro, em vez de
  validar só as primeiras.

- **Ids de tarefa e contexto do agente remoto são tratados como identificadores opacos (agentes, T10).** Um id fora do formato
  seguro (até 128 caracteres de `A-Za-z0-9._:~-`) ou que carregue a credencial do app, ou algo com formato de token, é descartado:
  nunca é gravado nem devolvido. O `GRANT` mostrado ao administrador agora cita os identificadores com crases, então catálogos e
  esquemas com hífen geram um comando válido.

- **Todo identificador que o agente remoto devolve passa por um único filtro (agentes, T10).** Ids de tarefa e de contexto são aceitos
  só por um ponto de entrada: se um id é inseguro (formato, tamanho, a credencial ou algo com formato de token), os dois ids são
  descartados pelo resto da chamada, inclusive ao parar (Stop) e no corpo do `CancelTask`, e a conversa guardada daquele chat e
  agente é apagada, para a próxima mensagem começar do zero em vez de reaproveitar um contexto antigo.
