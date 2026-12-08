### Added

- **Rotas do Agent Studio, fila de aprovação de compartilhamentos amplos e sino de notificações (agentes, T4).** Novas rotas
  `/api/studio-agents/*` (criar, editar, versões, publicar, duplicar, membros, pedidos de compartilhamento com o workspace ou a
  conta), `/api/studio-agent-runs/*` e a execução em SSE (`run.start`, `step.start`, `step.end`, `token`, `awaiting_approval`,
  `run.end`), com aprovação e cancelamento só pelo próprio executor. A fila de aprovação fica em
  `/api/admin/agent-share-requests/*` (aprovar com o hash revisado, rejeitar e revogar com motivo, auditado; o dono não aprova o
  próprio pedido) e as notificações em `/api/notifications`. Quem não tem acesso a um agente recebe o mesmo 404 de um id que não
  existe. Cada execução usa a identidade e o token de quem executa, relógio monotônico e o teto de tempo das configurações; os
  gastos entram no taxímetro como `studio_agent`. Os avisos de fim de execução (`approval_timeout`, `approval_cap`,
  `run_deadline`, entre outros) saem em português, inglês e espanhol. Os interruptores `agent_studio_enabled` e
  `agent_broad_share_enabled` desligam as rotas (404 `agents_disabled`).
