### Added

- **Charts that Excel does not draw get an image in the spreadsheet.** Box, treemap, funnel, sankey, bullet and dumbbell
  (and a waterfall that crosses zero) come out in the `.xlsx` with the table and a PNG of the chart beside it, drawn on
  the server from the same SVG as the deck (`@resvg/resvg-wasm`, no native addon, no browser). The text uses the embedded
  IBM Plex Sans font (OFL license, `shared/chart/fonts/NOTICE`) and the colors are those of the selected design system.
  The title goes in the cell above the image and a note below says it is a static image. If the image exceeds the size
  limit (1.5 MB) or the rasterizer is not available, the spreadsheet keeps the table with the earlier note. The build
  copies the `.wasm` to `server-dist/resvg_bg.wasm`; the rollback bundle (`legacy.cjs`) does not carry the rasterizer and
  keeps the table and the note.
- **A spreadsheet's table feeds each type the way it expects.** Funnel reads the first value column; treemap, the positive
  values; bullet, value and target (the second column); box groups rows by a repeating category (or one box per column);
  sankey reads source, target (a text column) and value, or a flow matrix (rows are sources, columns are targets).

### Fixed

- **Labels with a halo (sankey) came out illegible in the chart SVG.** The attribute filter dropped `paint-order`, and the
  label's light outline was painted on top of the text. The attribute is now kept.

### Changed

- **Spreadsheet sankey: flow list or matrix is decided by the table.** Any text in the first value column makes it a flow
  list (source, target, value); rows without a target or without a value are left out of the chart and a note says how
  many. With no text at all, it is a matrix, as before.
