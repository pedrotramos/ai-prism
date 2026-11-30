### Added

- **Administradores podem remover modelos do catálogo (item 9).** No painel de um modelo, em Configurações → Modelos, o botão
  "Remover" abre uma confirmação que diz o que acontece: um modelo adicionado pelo administrador é excluído; um modelo nativo
  (curado) não pode ser excluído, então fica oculto e reaparece em "Modelos removidos", de onde "Restaurar" o devolve à lista de
  modelos que se pode adicionar (sem reativá-lo). Os usuários deixam de ver o modelo na hora; chats, agentes e a preferência de
  modelo que ainda citam o id continuam no modelo padrão do app, e o histórico de uso e os orçamentos não são alterados. As rotas
  `DELETE /api/admin/model-endpoints/:id` e `POST /api/admin/model-endpoints/:id/restore` são só de administrador (403 para os
  demais) e entram na trilha de auditoria (`model_endpoints.remove` / `model_endpoints.restore`). Migração `0019_model_removed`
  (coluna `model_catalog_overrides.removed`, só DDL e idempotente; a reversão a remove).

- **Modelo removido nunca é oferecido nem enviado (rodada de correção).** Agentes agendados cujo modelo foi removido passam a rodar
  no modelo padrão do app (como os chats), em vez de falhar com `model_not_allowed`; a edição de decks atualiza o catálogo antes
  de resolver o modelo; e, se o administrador remover todos os padrões curados, o seletor cai para os curados restantes (geração
  anterior), nunca para um id removido. Remover o último modelo de chat do catálogo é recusado (409 `last_model`).

- **Remover o último modelo de chat é seguro mesmo com dois administradores ao mesmo tempo.** A verificação "o catálogo ainda
  oferece um modelo de chat" agora roda dentro da própria transação da remoção, sob um lock consultivo transacional que
  serializa as remoções: de duas remoções simultâneas dos dois últimos modelos, uma conclui e a outra recebe 409 `last_model`.

- **Desativar um modelo também respeita o "último modelo de chat".** Desligar um modelo (PUT `enabled:false`) agora usa o mesmo lock
  transacional e a mesma verificação de remover/ocultar: um desligamento simultâneo a uma remoção não deixa mais o seletor de chat
  vazio (a segunda operação recebe 409 `last_model`). Os testes de concorrência desfazem tudo o que gravam, inclusive as linhas de auditoria.
