### Added

- **Os gráficos do deck vão como imagem PNG no .pptx (CH6).** Cada gráfico do slide (`figure[data-prism-chart]`) é
  rasterizado no navegador, com o mesmo renderizador, as mesmas fontes do design system e o mesmo tema do chat e da
  prévia, e exportado como uma única imagem: em 2x, em 1,5x ou 1x quando o PNG passa de 600 KB, sobre o fundo opaco
  do slide. O código de rasterização carrega junto com o runtime de gráficos, fora do bundle inicial. Se o PNG não
  puder ser gerado, o gráfico segue como a imagem SVG de antes. Slides antigos com SVG desenhado à mão não mudam.
