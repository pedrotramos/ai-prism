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
