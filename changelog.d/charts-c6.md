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
  ficaram sem desenhar. O limite de tamanho da especificação (48 KB) não mudou.

### Fixed

- **Mapa do slide se recupera de uma falha passageira da geometria.** O preview tenta de novo, com espera crescente (3 tentativas);
  se a geometria não carregar, mostra a tabela com os dados, como a exportação, em vez de um slide em branco.
