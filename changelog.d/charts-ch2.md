### Added

- **Os gráficos do chat passam a ser desenhados com ECharts** a partir do spec v2 que o modelo escolheu: os 19 tipos que não são mapas (barras, linhas, área, combo, dispersão, bolhas, histograma, boxplot, mapa de calor, treemap, cascata, funil, sankey, pizza, rosca, indicador, bullet, inclinação e haltere), com eixos, rótulos de dados, destaque, anotações, legenda, ordenação e orientação como o modelo definiu. O renderizador nunca troca o tipo. Dica de ferramenta, alternar série pela legenda, destaque ao passar o mouse, zoom, Gráfico/Tabela, PNG, CSV e "Redefinir zoom" funcionam em todos. Textos do modelo são sempre texto: tooltips e rótulos usam formatadores nossos que escapam HTML (`shared/chart/*`).
- **Exportar os dados do gráfico em CSV** (`Exportar dados (CSV)`), com células de texto que parecem fórmula neutralizadas.
- **`CHART_ENGINE`**: `legacy` mantém o caminho Recharts para os 8 tipos v1 (chave `prism.chartEngine` no `localStorage` ou `VITE_CHART_ENGINE` no build); qualquer outro tipo vira tabela.
- **`scripts/check-chart-chunks.mjs`** (`npm run check:chart-chunks`): lê o manifest do build e falha se algum chunk de gráfico passar de 250 KB gzip ou se o bundle inicial crescer.

### Changed

- **Gráficos em chunks sob demanda**: o núcleo do ECharts (232,5 KB gzip) carrega com o primeiro gráfico; heatmap, treemap, sankey, boxplot, funil e haltere carregam só quando aparecem, atrás do esqueleto. Se um chunk falhar, o bloco mostra a tabela, uma nota e **Tentar de novo**. O Recharts saiu do bundle inicial (de 690,0 para 579,7 KB gzip).
- **O bloco de gráfico oferece só Gráfico e Tabela**: as alternativas de tipo (barras/linhas/área/pizza) saíram, porque um formato escrito para um tipo não vale para outro; mudar o tipo é um pedido ao modelo. Uma matriz (mapa de calor ou pivô) lê a tabela como tabela dinâmica.
- Um gráfico que não pode ser desenhado (spec inválido, tipo de mapa antes do renderizador de mapas, série malformada) mostra os dados em tabela com uma nota discreta, em vez de quebrar o bloco.

### Deploy notes

- Nova dependência de runtime `echarts@6.1.0` (com `zrender`). O `package-lock.json` aponta para `registry.npmjs.org`.
