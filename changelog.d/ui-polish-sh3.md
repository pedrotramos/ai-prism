### Added

- **Aba Artefatos.** Todas as apresentações, planilhas, documentos e imagens dos seus chats e dos seus projetos num só lugar
  (`#/artifacts`, entrada "Artefatos" na barra lateral), das mais recentes para as mais antigas, com filtro por tipo, busca
  pelo título, "Meus" e "Projetos", "Carregar mais" e estados de carregando, vazio e erro. Abrir um artefato leva ao chat que o
  criou e, para apresentação, planilha e documento, ao estúdio. O dono de um artefato é quem criou o chat de origem
  (D83): para o resto, o artefato mostra "de <nome>" e não oferece apagar. Em en, pt-BR e es; teclado e leitor de tela cobertos.
- **`GET /api/artifacts` e `DELETE /api/artifacts/:kind/:id`.** A lista usa um cursor por chave (data, tipo e id) e não
  seleciona o conteúdo, só os metadados. Só o dono (quem criou o chat de origem) apaga, inclusive o artefato que outro membro
  criou nesse chat (403 `not_owner` para quem só pode ler; 404 para o que não é seu). O arquivo de uma imagem sai do Volume depois da exclusão.

### Security

- **Cada exclusão de artefato grava `artifact.delete` em `admin_audit` por um trigger do banco**, na mesma transação, sem
  título nem e-mail: a linha só existe se a exclusão aconteceu, e o papel do app não consegue gravá-la por conta própria
  (a política de INSERT só admite a linha vinda de dentro do trigger). O ator vem de `app.user_email`: o banco calcula o hash sem chave e ignora o que o chamador enviar; só o hash com chave (`h2:`) do app é aceito como está. A migração `0026_artifact_audit` também adiciona
  `aips_session_owner_delete` e a trava restritiva `aips_owner_delete_gate` (só o criador do chat apaga, mesmo com SQL do papel do app); o `down` remove tudo e não toca em dados.

### Deploy notes

- Migração nova `0026_artifact_audit` (só DDL). O rollback passa a incluí-la ("desfaz todas as migrações acima de N, da mais
  nova para a mais antiga"); ver `docs/operations.md` §6.
