### Added

- **Gráficos que o Excel não desenha ganham uma imagem na planilha.** Box, treemap, funil, sankey, bullet e dumbbell (e uma cascata que
  cruza o zero) saem no `.xlsx` com a tabela e um PNG do gráfico ao lado, desenhado no servidor a partir do mesmo SVG do deck
  (`@resvg/resvg-wasm`, sem addon nativo, sem navegador). O texto usa a fonte IBM Plex Sans embutida (licença OFL, `shared/chart/fonts/NOTICE`)
  e as cores são as do design system selecionado. O título fica na célula acima da imagem e uma nota abaixo diz que é uma imagem estática.
  Se a imagem passar do limite de tamanho (1,5 MB) ou o rasterizador não estiver disponível, a planilha mantém a tabela com a nota de antes.
  O build copia o `.wasm` para `server-dist/resvg_bg.wasm`; o bundle de rollback (`legacy.cjs`) não leva o rasterizador e continua com a tabela e a nota.
- **A tabela de uma planilha alimenta cada tipo do jeito que ele pede.** Funil lê a primeira coluna de valor; treemap, os valores positivos; bullet, valor e meta
  (a segunda coluna); box agrupa as linhas por categoria que se repete (ou uma caixa por coluna); sankey lê origem, destino (coluna de texto) e valor, ou uma
  matriz de fluxos (linhas são origens, colunas são destinos).

### Fixed

- **Rótulos com halo (sankey) saíam ilegíveis no SVG do gráfico.** O filtro de atributos descartava `paint-order`, e o contorno claro do rótulo era pintado
  por cima do texto. O atributo agora é mantido.

### Changed

- **Sankey de planilha: lista de fluxos ou matriz é decidido pela tabela.** Qualquer texto na primeira coluna de valor faz dela uma lista de fluxos
  (origem, destino, valor); as linhas sem destino ou sem valor ficam fora do gráfico e uma nota diz quantas. Sem texto nenhum, é uma matriz, como antes.
