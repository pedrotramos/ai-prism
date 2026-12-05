### Added

- **Compartilhar conversas e artefatos como cópia (snapshot), parte do servidor (migração `0027_shares`).**
  Quem criou uma conversa ou um artefato pode compartilhá-lo com pessoas ou grupos do workspace por uma
  cópia congelada, sempre somente leitura, com link de 22 caracteres. Rotas: `POST /api/shares` (confirma as
  fontes de dados com `acknowledgedSources`, validade de 1 a `sharing.maxExpiryDays`, padrão 30 dias),
  `GET /api/shares/preview`, `GET /api/shares` (`direction=out|in`), `GET /api/shares/:token` (um único 404
  para link inexistente, expirado, revogado, de quem não é destinatário ou com o modo desligado),
  `PATCH` (validade) e `DELETE` (revogar, idempotente) só para o dono, lista, inclusão e remoção de
  destinatários (só o dono mexe numa cópia; sair é sempre permitido), `POST /api/shares/:token/fork` ("Fazer
  minha cópia": uma conversa nova do destinatário, com os próprios artefatos e sem os resultados brutos das
  ferramentas) e `GET /api/shares/:token/images/:imageId` (só imagens que estão na cópia). Os resultados brutos
  das ferramentas só entram quando o dono opta e a política é `sharing.toolPayloads = 'owner_choice'`, e nunca
  os de outra pessoa; raciocínio, variantes antigas, contagem de linhas e links do workspace não entram. O
  modo ao vivo continua desligado: criar com `mode: "live"` devolve 403 `sharing_disabled` (e 409
  `use_project_membership` numa conversa de projeto); as políticas do banco para ele já existem, mas não
  devolvem linhas. No banco: tabelas `shares` e `share_recipients`, funções em forma de conjunto
  (ADR 0016), `aips_recipient_role_guard` (uma cópia só tem destinatários `view`), a trava de exclusão de artefatos
  (só o dono da conversa apaga) que já vem da 0026, e a varredura de retenção apaga o compartilhamento 7 dias
  depois de expirar ou ser revogado. Auditoria `share.*` (só contagens e tipos). Modelo de ameaças (TB10) em
  EN, pt-BR e es.

### Deploy notes

- **Migração `0027_shares` (DDL, sem dados).** Rollback: `node scripts/migrate.mjs down --to 26` desfaz só a 0027
  e **apaga todos os compartilhamentos e snapshots**; `--to 19` desfaz toda migração acima de 19, da mais nova
  para a mais antiga (ver o runbook em `docs/operations.md`).
