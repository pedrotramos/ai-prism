### Fixed

- **Skills do Unity Catalog (lado do administrador): auditoria completa e liberação sempre alcançável.** Toda mudança
  detectada na origem agora gera linha de auditoria, inclusive quando a liberação já estava em `changed` e a origem muda
  de novo; `uc_skill.unrelease` passa a registrar o etag da origem como os demais eventos; `released_by_hash` só guarda
  o hash com chave (sem `APP_AUDIT_HASH_KEY` fica nulo, porque todo usuário lê a tabela e o hash sem chave seria
  reversível por dicionário); e uma liberação fixada continua listada, com "Origem indisponível" ou "Não encontrada na
  origem" e a ação de remover, quando a origem não pode ser lida.
