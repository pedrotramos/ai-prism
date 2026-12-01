### Added

- **Compartilhamento ao vivo na interface (SH8).** O diálogo de compartilhar oferece "Ao vivo" quando o administrador liga
  `sharing.live` (a prévia traz a política; sem ela, ao vivo fica desligado). A cópia (snapshot) continua o padrão e
  continua só de leitura; ao vivo ganha um seletor de permissão por pessoa (ver, editar ou gerenciar), limitado ao
  `maxRole` do administrador, e o ícone de informação explica as duas formas e o que cada papel pode fazer.
  Um chat compartilhado ao vivo mostra o selo "Ao vivo · N", uma linha acima do campo de mensagem com o seu papel e quem
  vê o que for consultado, "X está respondendo…" (leitura a cada 3 s enquanto a aba está visível, e as novas respostas
  aparecem quando terminam), campo somente leitura para quem só pode ver, e edição do histórico, estilo, ferramentas e
  modelo só a partir de gerenciar. Quem gerencia adiciona e remove pessoas (nunca acima do próprio papel, nunca o dono)
  e só o dono apaga. A barra lateral ganha "Compartilhados comigo" (ao vivo e cópias), um link ao vivo abre o chat, e a
  aba Artefatos abre também os artefatos compartilhados ao vivo. Mover para um projeto um chat com compartilhamento
  ao vivo mostra o aviso e oferece revogar antes (409 `live_shared`). O cartão de compartilhamentos do administrador
  ganha a chave "Compartilhamento ao vivo" (auditada; desligar fecha o acesso na hora, no banco).
- **Chip de contexto no passo do Genie.** Quando a primeira pergunta de uma conversa do Genie levou o contexto do chat,
  o passo mostra o tamanho e a origem (resumo do chat, resumo curto ou mensagens recentes). Os campos
  `contextSeedSource` e `contextSeedChars` entram nos argumentos da chamada, ao lado de `contextSeed`.
- Todos os códigos do SH7 (`share_read_only`, `live_shared`, `revision_required`, `turn_in_flight`, `artifact_read_only`)
  têm texto claro em português, inglês e espanhol.

### Changed

- `GET /api/shares/preview` passa a trazer `policy: { live, maxRole }`, e cada item de `GET /api/shares` traz
  `sessionId` e `artifact` (o que o compartilhamento aponta). Não há migração.

### Fixed

- A aba Artefatos não pinta mais, por um quadro, o estado vazio da lista anterior ao trocar de escopo.
