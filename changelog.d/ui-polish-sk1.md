### Added

- **Skills do Unity Catalog, lado do administrador.** Em Configurações > Skills, o administrador agora cadastra
  origens (um schema `catalog.schema` do Unity Catalog ou uma pasta de volume), vê cada skill com o estado
  (nova, liberada, mudou na origem), libera uma skill, revisa o diff quando a origem muda e remove a liberação.
  Liberar copia o `SKILL.md` para o Lakebase com o sha256: o modelo nunca é guiado pela origem ao vivo, e uma
  mudança na origem só vale depois que o administrador revisa e libera de novo. Só Markdown é lido (pasta
  `scripts/` ignorada, corpo até 20.000 caracteres). A leitura usa a API de Arquivos com o token do próprio
  administrador (o token do usuário não alcança a API de metadados de skills); etag e descrição vêm do service
  principal quando a API responde, senão do frontmatter. Quando a API devolve 404, a aba diz que a prévia está
  desligada ou o schema não existe, sem escolher um dos dois. Migração `0024_uc_skills`; auditoria
  `uc_skills.sources`, `uc_skill.release|rerelease|unrelease|changed`. O bundle passa a pedir o escopo `files`
  (cada usuário consente de novo uma vez). O lado do usuário (modos, menu `/`, roteador) vem em outra entrega.
