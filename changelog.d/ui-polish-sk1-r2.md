### Fixed

- **Skills do Unity Catalog: uma liberação ativa nunca some da tela do administrador.** Quando a origem de uma skill
  liberada deixa de estar na lista configurada, a liberação continua listada, agrupada pela origem, com o aviso
  "Origem removida da configuração", o estado "Origem indisponível" e a ação de remover a liberação. Além disso, o
  servidor agora recusa (409 `source_has_releases`) remover da lista uma origem que ainda tem liberações ativas, na mesma
  transação da gravação: a cópia fixada continua guiando o modelo com ou sem a origem, então tirar a origem pareceria
  desligar a skill sem desligar. O administrador remove as liberações primeiro (isso nunca precisa da origem) e depois a
  origem.
