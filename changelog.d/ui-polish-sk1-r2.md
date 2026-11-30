### Fixed

- **Skills do Unity Catalog: uma liberação ativa nunca some da tela do administrador.** Quando a origem de uma skill
  liberada deixa de estar na lista configurada, a liberação continua listada, agrupada pela origem, com o aviso
  "Origem removida da configuração", o estado "Origem indisponível" e a ação de remover a liberação (que nunca precisa
  da origem). Tirar uma origem da lista é permitido mesmo com liberações ativas: a cópia fixada continua em uso até o
  administrador removê-la.
