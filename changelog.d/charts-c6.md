### Added

- **Mapas coropléticos e de pontos nos slides.** Uma figura `data-prism-chart` do tipo `choropleth` ou `pointmap` agora é
  desenhada no preview, no editor e na exportação com o mesmo layout do mapa do chat e as cores do design system do deck.
  A geometria (embutida, sem tiles nem CDN) carrega depois da primeira pintura: até lá a figura fica como o espaço reservado
  salvo, e um mapa cujos rótulos não casam com as regiões vira tabela. O slide salvo guarda só o atributo, nunca geometria.
- **No .pptx o mapa é uma imagem PNG**, como os demais gráficos (sem formas nativas). A exportação espera a geometria
  carregar antes de rasterizar, então nunca sai uma figura vazia. O modelo de geração de slides agora conhece os dois tipos de mapa.
