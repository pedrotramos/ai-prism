### Added

- **Aba "Todos" em Artefatos (`scope=all`).** `GET /api/artifacts?scope=all` lista UM item por artefato que quem chama
  alcança (próprio, de projeto, chat ou artefato compartilhado ao vivo, versões escolhidas ou cópia congelada); quando
  várias rotas levam ao mesmo artefato, vale o acesso mais alto. Cópias antigas já substituídas e chats temporários
  ficam de fora. A aba "Todos" é a padrão, e cada cartão mostra o acesso (Meu, Projeto, Pode editar, Todas as
  versões, Versões escolhidas, Cópia…), a versão atual e "Em edição agora" durante uma edição da IA. Quem recebeu um
  compartilhamento de versões vê só os números que recebeu, nunca a versão atual. Os conjuntos de acesso são
  calculados uma vez por consulta (`server/db/artifacts.ts`); a paginação por cursor aplica o corte depois da
  deduplicação, então nenhum artefato se repete nem é pulado.
- **`supersededBy` em `GET /api/artifacts/:kind/:id/state`.** O cartão "Cópia antiga · abrir a atual" agora recebe o
  id do artefato que substituiu a cópia, mas só quando quem chama consegue ler esse sucessor; caso contrário o campo
  é omitido e o id nunca é confirmado (`shared/artifactVersions.ts`, `server/db/artifactVersions.ts`).
