### Added

- **Deck charts go as a PNG image in the .pptx (CH6).** Each chart on the slide (`figure[data-prism-chart]`) is
  rasterized in the browser, with the same renderer, the same design system fonts and the same theme as the chat and the
  preview, and exported as a single image: at 2x, at 1,5x or 1x when the PNG exceeds 600 KB, over the slide's opaque
  background. The rasterization code loads together with the chart runtime, outside the initial bundle. If the PNG
  cannot be generated, the chart falls back to the SVG image as before. Old slides with hand-drawn SVG do not change.
