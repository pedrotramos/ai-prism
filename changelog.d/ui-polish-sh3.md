### Added

- **Aba Artefatos.** Todas as apresentações, planilhas, documentos e imagens dos seus chats e dos seus projetos num só lugar
  (`#/artifacts`, entrada "Artefatos" na barra lateral), das mais recentes para as mais antigas, com filtro por tipo, busca
  pelo título, "Meus" e "Projetos", "Carregar mais" e estados de carregando, vazio e erro. Abrir um artefato leva ao chat que o
  criou e, para apresentação, planilha e documento, ao estúdio. O artefato de outro membro de um projeto aparece como
  "Somente leitura". Em en, pt-BR e es; teclado e leitor de tela cobertos.
- **`GET /api/artifacts` e `DELETE /api/artifacts/:kind/:id`.** A lista usa um cursor por chave (data, tipo e id) e não
  seleciona o conteúdo, só os metadados. Só quem criou o artefato, em um chat próprio, o apaga (403 `not_owner` para quem só
  pode ler; 404 para o que não é seu). O arquivo de uma imagem sai do Volume depois da exclusão.

### Security

- **Cada exclusão de artefato grava `artifact.delete` em `admin_audit`**, na mesma transação, sem título nem e-mail. A
  migração `0026_artifact_audit` adiciona a política de INSERT (só essa ação, só para um artefato do próprio chamador,
  detalhes até 2 KB); o `down` a remove e não toca em dados.

### Deploy notes

- Migração nova `0026_artifact_audit` (só DDL). O rollback passa a incluí-la ("desfaz todas as migrações acima de N, da mais
  nova para a mais antiga"); ver `docs/operations.md` §6.
