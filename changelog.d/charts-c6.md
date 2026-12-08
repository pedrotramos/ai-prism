### Added

- **Mapas coropléticos e de pontos nos slides.** Uma figura `data-prism-chart` do tipo `choropleth` ou `pointmap` agora é
  desenhada no preview, no editor e na exportação com o mesmo layout do mapa do chat e as cores do design system do deck.
  A geometria (embutida, sem tiles nem CDN) carrega depois da primeira pintura: até lá a figura fica como o espaço reservado
  salvo, e um mapa cujos rótulos não casam com as regiões vira tabela. O slide salvo guarda só o atributo, nunca geometria.
- **No .pptx o mapa é uma imagem PNG**, como os demais gráficos (sem formas nativas). A exportação espera a geometria
  carregar antes de rasterizar, então nunca sai uma figura vazia. O modelo de geração de slides agora conhece os dois tipos de mapa.

### Changed

- **Mapa coroplético aceita todos os municípios.** O limite de linhas de um coroplético passou de 250 para 5.570 (o número de
  municípios do IBGE, a maior camada que existe): um mapa dos 645 municípios de São Paulo agora traz os 645 valores. O mapa de
  pontos mantém o seu limite de 500. Linhas além do limite não somem em silêncio: o chat e a figura do slide mostram quantas
  ficaram sem desenhar. Um mapa dos 5.570 municípios do Brasil (cerca de 137 KB) cabe no slide e vai para o .pptx: o limite de tamanho da especificação
  do coroplético passou de 48 KB para 144 KB (os demais tipos mantêm 48 KB) e um slide com mapa pode passar dos 60.000 caracteres,
  com uma folga de 1,5 milhão de caracteres no total do deck. Um corte nunca cai no meio de uma figura. Um mapa que não cabe mais na folga do deck não some: vira a tabela
  com as primeiras linhas e uma nota (pt/en/es) dizendo quantas linhas ficaram de fora.

### Fixed

- **Mapa do slide se recupera de uma falha passageira da geometria.** O preview tenta de novo, com espera crescente (3 tentativas);
  se a geometria não carregar, mostra a tabela com os dados, como a exportação, em vez de um slide em branco.

### Performance

- **O corte de slides com mapas faz uma passada só.** Salvar um deck com muitos mapas grandes deixou de reanalisar todas as figuras a cada mapa
  trocado por tabela: cada figura é lida e validada no máximo uma vez, a folga de mapas do deck é usada na ordem do documento (o primeiro mapa
  que cabe fica inteiro) e nada depois do corte é lido. Um corpo de 15 MB com 100 mapas do Brasil caiu de 6,6 s para cerca de 0,3 s.
