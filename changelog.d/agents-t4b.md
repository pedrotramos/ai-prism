### Added

- **Descompartilhar um agente do Studio aprovado**: o criador encerra sozinho o compartilhamento
  amplo (workspace ou conta) que um admin aprovou, com `DELETE /api/studio-agents/:id/broad-share-requests/:rid`
  (antes respondia 409 `not_pending`). O pedido vai para `withdrawn`, o acesso termina na hora,
  a auditoria `agent.share.unshare` é gravada pelo banco na mesma transação e ninguém é notificado.
  Pedidos rejeitados, retirados ou revogados continuam 409.
- **Tempos por etapa guardados na execução**: `studio_agent_runs.steps` passa a guardar `activeMs`
  e `waitMs` de cada etapa (inteiros não negativos), além de `node`, `status`, `ms` e `code`.

### Changed

- Os logs de `server/routes/studioAgents.ts` registram só o código (ou a classe) do erro e os ids
  do agente, da execução e do pedido, nunca o texto da exceção.

### Deploy notes

- Migração `0049_agent_share_owner_unshare`: função `aip_owner_unshare_agent_share(bigint)`
  (SECURITY DEFINER), o guard e o trigger de auditoria de `agent_share_requests` aceitam
  `approved -> withdrawn`, a política de auditoria admite `agent.share.unshare` e
  `aip_run_steps_ok` aceita `activeMs`/`waitMs`. Idempotente, com `.down.sql`.
