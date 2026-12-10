### Added

- **Os slides carregam o CSS do próprio design system.** As classes que o design system define nos seus slides
  (`.card`, `.eyebrow`, listas, marcadores desenhados com `::before`…) agora chegam ao slide: o servidor deriva a folha
  de estilo dos slides de exemplo (só `data:` URLs, sem `@import`, no máximo 256 KB, sem regras de `html`/`body`) e o
  documento do slide a carrega numa camada de cascata abaixo das regras do palco, então nenhum CSS de design system muda
  o tamanho de 1280×720. Decks novos nascem na versão 2 do documento (`meta.docVersion`); decks antigos continuam
  renderizando exatamente como antes. O contrato de geração avisa o modelo de que essas classes já estão carregadas.
- **O .pptx exporta o que o design system desenha com `::before` e `::after`.** Pontos, filetes e setas viram formas e
  texto nativos; um marcador de texto na margem de um item de lista vira o marcador nativo da lista, com o recuo
  pendurado.

### Fixed

- **O .pptx não grava mais o SVG dentro de uma imagem `.png`.** A imagem de reserva de cada SVG do slide agora é um PNG
  de verdade (o `.svg` vetorial continua ao lado).
