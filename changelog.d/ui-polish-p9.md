### Fixed

- **Marcas de citação parciais não aparecem mais como texto bruto durante o streaming (P9).** A retenção do trecho
  final agora segue a gramática do parser: ids de fonte são separados por vírgula, então um trecho como `[[S1S1`
  (que nunca vira marca) é exibido em vez de ficar escondido até o fim do turno, e uma `{` solta no fim também é
  retida. Os testes cobrem todos os deslocamentos de caractere e de byte UTF-8 de um texto com marcas de fonte e de
  incerteza. No e2e, o teste de corte por byte percorre o stream numa única chamada à página e o envio do
  prompt repete preencher + clicar como uma unidade, para não travar num botão Enviar desabilitado em máquina carregada.
