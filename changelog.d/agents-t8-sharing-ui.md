### Added

- **Compartilhamento de agentes no Studio.** Quem criou o agente o compartilha com pessoas e grupos como editor ou usuário, pede o compartilhamento com todo o workspace ou toda a conta (um administrador aprova ou rejeita com motivo) e pode retirar o pedido ou parar de compartilhar o que já foi aprovado. Um membro usuário lê a versão publicada e a duplica.
- **Fila de compartilhamentos amplos em Configurações → Admin → Agentes**, com os conectores e a definição somente leitura da versão; aprovar envia o hash da versão revisada. O sino na barra lateral avisa quem criou o agente da decisão, com o motivo e o nome do agente.
- `PUT /api/studio-agents/:id/members` aponta cada linha recusada (`errors: [{ index, kind, principal, code }]`), e o diálogo marca a linha; o que a pessoa altera enquanto o salvamento está em andamento não é mais sobrescrito pela resposta.

### Changed

- A aba Agentes de Configurações agora aparece sempre para administradores (é onde fica a fila); o painel de agentes agendados dentro dela continua só com o recurso ligado.

### Deploy notes

- Migração `0051_agent_share_notification_name`: recria `aip_admin_decide_agent_share` para gravar `agentName` na notificação da decisão (idempotente, com `.down`). Notificações antigas continuam sem nome e o sino mostra o id.
