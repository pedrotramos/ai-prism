### Added

- **Verificador de slides `shared/slideLint` (base da revisão visual de decks).** Dado um slide renderizado, aponta
  estouro de texto, itens fora do palco, sobreposição, quase-alinhamento, espaçamento irregular, contraste (axe-core),
  fonte fora do design system, imagem quebrada, token CSS indefinido e slide vazio, cada achado com regra, elemento e
  evidência. As regras são genéricas (geometria e estilo computado), sem nada de um DS específico. Ainda não está
  ligado à geração.
