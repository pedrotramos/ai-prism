### Added

- **Especificação de gráfico v2 (`shared/chartSpec.ts`), sem mudança visível ainda.** O modelo passa a escolher o tipo do gráfico e
  o formato (eixos, rótulos, destaque, anotações, legenda, ordem); este PR entrega só a base pura que valida e deriva essa escolha:
  21 tipos (`bar`, `line`, `area`, `combo`, `scatter`, `bubble`, `histogram`, `box`, `heatmap`, `treemap`, `waterfall`, `funnel`,
  `sankey`, `pie`, `donut`, `kpi`, `bullet`, `slope`, `dumbbell`, `choropleth`, `pointmap`) e o objeto `format`.
- **`validateChartSpec` só remove o que não dá para desenhar e nunca troca a escolha do modelo.** Um erro fatal (tipo desconhecido,
  forma errada, pizza com valor negativo, ciclo no sankey, spec acima de 48 KB) vira tabela com nota; o resto é reparado e vira um
  código de problema. Os problemas trazem só o código e um caminho estrutural, nunca rótulo nem valor.
- **`chartDerive`** calcula o que o modelo não deve calcular (faixas de histograma, quartis de Tukey do boxplot, degraus da
  cascata, média e mediana de linhas de referência, pilha em 100%, ordenação) e **`chartSpecUpgrade`** converte os blocos v1
  (`chartType` + `series`) de e para o v2, com identidade para os 8 tipos antigos. `chartProfile.classifyLabels` (do #253) descreve
  os rótulos (temporal, ordinal ou categórico) como fato para o modelo, e `chartDataSignature` passa a incluir o tipo.
- **O validador não coage nem engole.** Um número escrito como texto (`"4"`) é do tipo errado: vira problema `unknown_key` e o ponto
  sai (nunca é convertido). Chaves desconhecidas dentro de séries, pontos, nós, ligações e itens também viram problema. Os tetos de
  256 KB (entrada) e 48 KB (spec final) contam bytes UTF-8, não unidades UTF-16.
