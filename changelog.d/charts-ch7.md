### Added

- **Gráficos de planilha viram gráficos nativos do Excel com o formato que o modelo escolheu.** O tipo (barra, linha, área, combo,
  dispersão, bolhas, histograma, cascata, pizza, rosca, slope) e o formato (título, eixos com escala log e formato de número, segundo
  eixo, rótulos por ponto, destaque de um ponto ou série, empilhamento 100%, ordenação, legenda, linhas de meta) agora saem no
  `.xlsx` como partes de gráfico editáveis (`c:dPt`, `c:dLbl`, `c:logBase`, `c:numFmt`), com as cores, a tinta e a fonte do design
  system selecionado. Uma ordenação sobre uma tabela fora de ordem plota de um intervalo oculto `_prism_charts` (cópias vivas das
  células, a tabela não muda); linhas de meta e cascatas usam o mesmo intervalo. Anotações que o Excel não desenha (notas, faixas)
  viram uma legenda de uma linha abaixo do gráfico. Tipos que o Excel não desenha (box, treemap, funil, sankey, bullet, dumbbell, KPI,
  mapa de pontos) continuam como a tabela, com uma nota; o servidor nunca troca o tipo. Planilhas e gráficos v1 saem byte a byte como antes.
- **`update_chart` também edita o gráfico de uma planilha** (`s:<planilha>:<aba>:<n>`): só o tipo e o formato daquele gráfico mudam,
  a tabela (os dados) fica idêntica e a planilha vira a versão seguinte pelo mesmo caminho do `update_spreadsheet`, com o mesmo
  isolamento (409 com a planilha em edição; de outro chat, de outra pessoa, apagada ou id malformado dão o mesmo "não encontrado").

### Fixed

- **Duas edições da mesma planilha na mesma resposta não se perdem mais.** Um `update_spreadsheet` depois de um `update_chart` (ou o
  contrário) parte da planilha já preparada nessa resposta.

### Changed

- **Gráfico de planilha com tipo desconhecido não vira mais barra.** O servidor nunca troca o tipo escolhido pelo modelo: um tipo
  que não existe (ou ausente) exporta a tabela com uma nota, sem gráfico, e registra `unknown_type`. Os tipos v1 saem como antes.
- **Barras e áreas 100% empilhadas mostram o eixo de 0% a 100%** (antes 0 a 1), a menos que o formato do modelo diga outra coisa.
- **Textos do modelo no `.xlsx` perdem os caracteres que o XML 1.0 não permite** (controles C0, substitutos soltos, U+FFFE e U+FFFF):
  um tipo de gráfico desconhecido com esses caracteres deixava a planilha impossível de reabrir. A limpeza é única e vale para todo texto
  da planilha (títulos, notas, rótulos, células, nomes de série, formato do gráfico).
