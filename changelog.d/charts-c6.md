### Added

- **Choropleth and point maps in slides.** A `data-prism-chart` figure of type `choropleth` or `pointmap` is now drawn
  in the preview, the editor and the export with the same layout as the chat map and the deck's design system colors.
  The geometry (embedded, no tiles or CDN) loads after the first paint: until then the figure stays as the saved
  placeholder, and a map whose labels do not match the regions becomes a table. The saved slide stores only the
  attribute, never geometry.
- **In the .pptx the map is a PNG image**, like the other charts (no native shapes). The export waits for the geometry
  to load before rasterizing, so an empty figure is never produced. The slide generation model now knows both map
  types.

### Changed

- **A choropleth accepts every municipality.** The row limit of a choropleth went from 250 to 5,570 (the number of IBGE
  municipalities, the largest layer that exists): a map of the 645 municipalities of São Paulo now carries all 645
  values. The point map keeps its limit of 500. Rows beyond the limit do not vanish silently: the chat and the slide
  figure show how many were left undrawn. A map of the 5,570 municipalities of Brazil (about 137 KB) fits in the slide
  and goes to the .pptx: the size limit of the choropleth spec went from 48 KB to 144 KB (the other types keep 48 KB)
  and a slide with a map can exceed 60,000 characters, with an allowance of 1.5 million characters in the deck total. A
  cut never lands in the middle of a figure. A map that no longer fits in the deck allowance does not vanish: it
  becomes a table with the first rows and a note (pt/en/es) saying how many rows were left out.

### Fixed

- **The slide map recovers from a transient geometry failure.** The preview retries with increasing backoff (3
  attempts); if the geometry does not load, it shows the table with the data, like the export, instead of a blank
  slide.

### Performance

- **Cutting slides with maps takes a single pass.** Saving a deck with many large maps no longer re-analyzes every
  figure each time a map is swapped for a table: each figure is read and validated at most once, the deck's map
  allowance is used in document order (the first map that fits stays whole) and nothing after the cut is read. A 15 MB
  body with 100 maps of Brazil dropped from 6.6 s to about 0.3 s.
