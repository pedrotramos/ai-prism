### Added

- **Agent Studio** (`#/agents/studio/:id`): o editor visual de agentes. Paleta de nós (gatilho, modelo, agente com
  ferramentas, condição, unir, aprovação, resposta e artefato), canvas com conexões, e um inspetor gerado a partir
  do catálogo de nós do servidor. Os erros de validação aparecem no próprio nó, em vermelho e com texto. Dá para
  executar o agente vendo cada passo ao vivo (com o tempo trabalhando e o tempo aguardando), responder ao pedido de
  aprovação, salvar o rascunho, publicar versões e carregar uma versão antiga como rascunho. Se outra pessoa salvou
  antes, o Studio oferece "Recarregar e reaplicar", que traz a versão dela e põe as suas mudanças por cima. A paleta
  e o inspetor funcionam só com o teclado (inclusive para conectar nós) e há um tour guiado, que pode ser pulado e
  refeito pelo botão "Tour". Textos em português, inglês e espanhol; o Studio é carregado em um bloco próprio.
- "Criar agente" agora pede o nome e abre o Studio do agente novo; o painel de detalhes de um agente do Studio
  ganha "Editar no Studio" para quem é dono ou editor.

### Deploy notes

- Nova dependência de frontend: `@xyflow/react` (só no bloco do Studio; o bundle principal não cresce).

### Changed

- **Salvar no Studio cria uma versão.** `PUT /api/studio-agents/:id/graph` passa a gravar o próximo registro imutável
  (v1, v2, …) por compare-and-set em `baseVersion` (a última versão que o cliente tem; `0` quando não há nenhuma).
  Salvar o mesmo conteúdo da última versão não cria outra. `POST …/publish` agora fixa uma versão que já existe
  (`{ version }`, 404 se não existir) e não cria versão. `GET /api/studio-agents/:id` devolve `latestVersion`. Quem é
  dono ou editor pode executar qualquer versão salva, inclusive a última, sem publicá-la; a aba Executar diz qual versão
  roda e, com mudanças não salvas, salva antes como a próxima versão.
- No Studio, ao confirmar um conflito (409), "Recarregar e reaplicar" mescla campo a campo: a sua edição de um campo não
  desfaz a edição de outra pessoa em outro campo do mesmo nó, e os campos que os dois mudaram ficam com o seu valor e
  são listados.
- Sair do Studio com mudanças não salvas (barra lateral, "Voltar", voltar do navegador) pergunta antes.
- Ferramentas do nó "Agente com ferramentas": espaços Genie, índices de Vector Search, conexões MCP e funções do
  Unity Catalog agora têm seletores com a lista da própria pessoa; o Studio só oferece os grupos que o nó consegue
  executar (Genie One, Genie, Vector Search, Unity Catalog e MCP externo).
- Os textos do Studio são carregados junto com o bloco do Studio, não no bundle principal.

### Fixed

- Excluir, na barra lateral, o chat que está aberto agora pergunta antes quando o Studio de agentes tem mudanças não
  salvas, e só exclui se a pessoa escolher "Descartar e sair". Ao reaplicar após um conflito (409), um nó que as duas
  pessoas moveram para lugares diferentes mantém a sua posição e entra na lista de campos em conflito.
