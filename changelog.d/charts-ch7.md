### Added

- **Spreadsheet charts become native Excel charts with the format the model chose.** The type (bar, line, area, combo,
  scatter, bubble, histogram, waterfall, pie, donut, slope) and the format (title, axes with log scale and number format, second
  axis, per-point labels, highlight of a point or series, 100% stacking, sorting, legend, target lines) now come out in the
  `.xlsx` as editable chart parts (`c:dPt`, `c:dLbl`, `c:logBase`, `c:numFmt`), with the colors, ink and font of the selected design
  system. A sort over an unsorted table plots from a hidden `_prism_charts` range (live copies of the
  cells, the table does not change); target lines and waterfalls use the same range. Annotations Excel does not draw (notes, bands)
  become a one-line caption below the chart. Types Excel does not draw (box, treemap, funnel, sankey, bullet, dumbbell, KPI,
  point map) stay as the table, with a note; the server never swaps the type. v1 spreadsheets and charts come out byte for byte as before.
- **`update_chart` also edits a spreadsheet's chart** (`s:<spreadsheet>:<sheet>:<n>`): only that chart's type and format change,
  the table (the data) stays identical and the spreadsheet becomes the next version through the same path as `update_spreadsheet`, with the same
  isolation (409 while the spreadsheet is being edited; from another chat, another person, deleted or a malformed id all give the same "not found").

### Fixed

- **Two edits of the same spreadsheet in the same reply are no longer lost.** An `update_spreadsheet` after an `update_chart` (or the
  other way around) starts from the spreadsheet already prepared in that reply.

### Changed

- **A spreadsheet chart with an unknown type no longer becomes a bar.** The server never swaps the type the model chose: a type
  that does not exist (or is missing) exports the table with a note, no chart, and logs `unknown_type`. v1 types come out as before.
- **100% stacked bars and areas show the axis from 0% to 100%** (before 0 to 1), unless the model's format says otherwise.
- **Model text in the `.xlsx` loses the characters XML 1.0 does not allow** (C0 controls, lone surrogates, U+FFFE and U+FFFF):
  an unknown chart type with those characters made the spreadsheet impossible to reopen. The cleanup is single-pass and applies to all text
  in the spreadsheet (titles, notes, labels, cells, series names, chart format).
