### Added

- **Administradores podem remover modelos do catálogo (item 9).** No painel de um modelo, em Configurações → Modelos, o botão
  "Remover" abre uma confirmação que diz o que acontece: um modelo adicionado pelo administrador é excluído; um modelo nativo
  (curado) não pode ser excluído, então fica oculto e reaparece em "Modelos removidos", de onde "Restaurar" o devolve à lista de
  modelos que se pode adicionar (sem reativá-lo). Os usuários deixam de ver o modelo na hora; chats, agentes e a preferência de
  modelo que ainda citam o id continuam no modelo padrão do app, e o histórico de uso e os orçamentos não são alterados. As rotas
  `DELETE /api/admin/model-endpoints/:id` e `POST /api/admin/model-endpoints/:id/restore` são só de administrador (403 para os
  demais) e entram na trilha de auditoria (`model_endpoints.remove` / `model_endpoints.restore`). Migração `0019_model_removed`
  (coluna `model_catalog_overrides.removed`, só DDL e idempotente; a reversão a remove).
