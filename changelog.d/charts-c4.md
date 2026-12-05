### Added

- **Mapas no servidor: casamento de regiões, layout e SVG.** `matchGeo` (`shared/geo/match.ts`) lê uma coluna de rótulos como
  países (ISO 2/3 e nomes em pt, en e es), estados (sigla, `BR-SP`, nome, código IBGE) ou municípios (código de 7 dígitos,
  «Nome - UF», «Nome/UF», «Nome (UF)»; um nome solto que existe em vários municípios nunca é adivinhado) e exige 80% de acerto.
  `layoutMap` e `mapToSvg` (`shared/geo/layout.ts`) pintam o coroplético (5 classes por quantis, divergente quando cruza zero,
  «sem dados») e o mapa de pontos (raio em raiz quadrada, cor por grupo só até 3 grupos) com cores já resolvidas: o SVG não
  tem `var(`, nem referência externa.
- **Candidatos de gráfico trazem um descritor `geo`.** Uma tabela por UF, estado ou país (ou com colunas lat/lng) ganha
  `geo` no candidato (camada, arquivo, casadas/total e as linhas já com a chave); o tipo do gráfico continua sendo escolha do
  modelo, e o texto dos candidatos só avisa que um mapa é possível. Uma tabela de 27 UFs, uma linha por UF, agora vira candidato.
- **Planilha com coroplético.** Um gráfico `choropleth` numa aba vira uma escala de cor nativa sobre a coluna de valores, uma
  coluna «Chave geográfica» ao lado da tabela e a nota de atribuição (Natural Earth · IBGE). Se a coluna não é geografia, fica
  só a tabela.

### Fixed

- **Dois rótulos que apontam para a mesma região nunca são somados.** Em `matchGeo`, nos candidatos (`geo.rows`, com
  `collisions`) e na coluna de chave da planilha, «SP» seguido de «São Paulo» fica com o primeiro; o segundo vira sem chave e é
  contado. Um mesmo rótulo repetido segue a regra do pivô.
