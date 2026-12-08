### Added

- **Avaliação dos gráficos escolhidos pelo modelo (CH9).** `scripts/chart-eval.mjs` roda 24 casos (tipos de dado, pedidos
  explícitos com negação, "melhor/mejor/prefiero" e 4 edições com `update_chart`) contra o AI Gateway, com o texto de
  sistema, o validador e a ferramenta reais, e pontua tipo aceitável, pedido atendido, contenção, destaque e dados
  intactos nas edições. Não roda no CI (custo do gateway).

### Changed

- **O guia de gráficos diz que uma distribuição já agrupada em faixas é desenhada como histograma.** Antes o modelo
  desenhava as faixas de um candidato de distribuição como barras (0 de 3 no caso da avaliação).

### Fixed

- **Um gráfico cujo JSON perdeu as últimas chaves não some mais.** Quando a cerca `prism-block` fecha com o objeto ainda
  aberto por faltarem só `}` ou `]` no final, o app completa os fechamentos e lê o bloco. Valor cortado no meio, texto
  aberto ou qualquer outra coisa continua sendo descartado como antes. Na avaliação (CH9) isso acontecia em cerca de 2%
  das respostas do modelo.
