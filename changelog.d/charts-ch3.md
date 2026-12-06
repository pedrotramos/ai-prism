### Added

- **O modelo escolhe o gráfico e o servidor o entrega como está (CH3).** O bloco `chart` agora é a especificação v2
  (`{"type":"chart","v":2,"spec":{type,data,format}}`), validada nos dois modos (referência a um candidato ou dados em
  linha) e também nos blocos v1, que continuam aceitos. O tipo e o `format` que o modelo escolheu (eixos, rótulos de
  dados, destaque, anotações, legenda, ordem) chegam ao renderizador sem troca nem reordenação; só o que não pode ser
  desenhado é removido, e um gráfico que não pode ser desenhado vira uma tabela com o rodapé discreto. Cada gráfico
  guardado carrega `chartId` (`c:<mensagem>:<n>`), base da edição de formato por tool (CH4).
- **Guia de gráficos sob demanda.** O núcleo da política de gráficos ficou curto (cerca de 770 tokens) e a referência
  completa (quando cada tipo serve, todos os controles de formato, o método de storytelling e seis exemplos) só entra
  em turnos de gráfico ou de dados (`detectCapabilities` ganhou `chart`). `CHART_SPEC=v1` restaura o texto antigo e
  grava blocos v1.
- **Observabilidade dos gráficos:** uma linha `chart_spec` por gráfico (tipo, modo, fatal, códigos de problema e
  recursos de formato usados) e os contadores `chart_duplicate_dropped` e `chart_same_data_forms`, sem nenhum rótulo
  ou valor.

### Changed

- **Candidatos de gráfico são conjuntos de dados neutros.** Não carregam mais `chartType`: o gêmeo em pizza sumiu e
  pivot e mapa de calor viraram uma só matriz. Cada candidato traz descritores (forma, linhas, tipo dos rótulos,
  sinais dos valores) e `describeCandidates` imprime só eles (nenhum rótulo, valor ou nome de grupo; o modelo já tem os dados da tool). Uma referência sem `type` não ganha tipo do servidor: vira tabela e `chart_spec` registra `unknown_type`; o `format` que chega ao renderizador é exatamente o do modelo. Os números não mudaram; o
  arquivo de referência (`scripts/fixtures/analysis-candidates.golden.json`) foi regenerado (23 → 15 candidatos).
- **Duplicatas:** o mesmo dado no mesmo tipo é descartado; o mesmo dado em outro tipo é mantido (e contado).
- **Mapas pelo caminho do servidor:** um candidato com descritor geográfico alimenta `choropleth`/`pointmap` por
  referência, conferido contra o índice de chaves.
- **Séries de tempo guardam até 120 pontos** (`line`, `area`, `combo`; os demais tipos de série seguem em 30), de modo
  que o zoom automático acima de 60 pontos finalmente pode disparar e uma série diária não é cortada após um mês.
