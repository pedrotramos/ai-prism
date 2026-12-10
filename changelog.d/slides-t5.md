### Changed

- **Cada slide vê o exemplo do design system do seu tipo.** Um slide de capa recebe a capa do design system, um de
  encerramento o encerramento, e assim por diante (no máximo 3 exemplos por slide, até 12 mil caracteres cada). O tipo
  vem do título do cartão, em português, inglês ou espanhol, ou de um rótulo gravado na importação: um design system
  cujos cartões não têm tipo ganha os tipos numa única chamada barata ao importar. O primeiro slide de conteúdo é
  gerado antes (é a âncora de estilo dos outros), e a capa vem logo depois.
- **Um modelo que só varia a superfície mantém a sua.** Quando a capa de um design system é um `body` escuro e os demais
  slides são claros, o slide gerado a partir dessa capa leva o fundo, a cor e o espaçamento do próprio exemplo.

### Added

- **Prompts da revisão visual.** O pedido de correção (achados do verificador mais o HTML do slide, citados como
  dados) e o pedido de visão (inclui o logo claro sobre fundo claro) ficam prontos para o laço de revisão.
