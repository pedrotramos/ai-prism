### Added

- **Mapas coroplético e por coordenadas no chat.** Quando o modelo escolhe `choropleth` ou `pointmap`, o bloco de
  gráfico desenha o mapa em SVG a partir da geometria de `/api/geo` (buscada sob demanda, com esqueleto até chegar,
  sem nenhuma requisição externa): UFs e países por região, ou pontos por latitude e longitude sobre o Brasil ou o
  mundo. Dois rótulos que apontam para a mesma região mantêm o primeiro e nunca são somados; o que não encontra região
  aparece na contagem "sem correspondência". Tem dica ao passar o mouse, legenda, atribuição "Natural Earth · IBGE",
  paletas separadas para claro e escuro, exportação em PNG e a visão em tabela como caminho de teclado e leitor de
  tela (o texto alternativo cita a maior e a menor região). A política de gráficos e o guia do modelo passaram a
  citar os dois tipos; o servidor nunca troca o tipo escolhido. O preview de planilha também desenha o mapa de um
  gráfico `choropleth`. Ideia de jcsn13 (#181).

### Fixed

- **A tabela de um mapa por coordenadas mostra `lat`, `lng`, `value` e `label`**, em vez de `region` e `value`.
