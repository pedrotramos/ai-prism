### Added

- **Charts in slides: the model chooses the type and the form, and the slide stores only the data.** In the HTML deck the model writes a
  `data-prism-chart` figure with the same v2 spec as the chat (any type, plus a conclusion title, axes, labels, highlight, annotations and
  legend) instead of drawing SVG by hand. The server validates the spec through the same path as the chat and stores only the canonical attribute; a spec
  that cannot be drawn becomes a table with the data. In the preview, in the editor and in the export document the chart is
  drawn with the colors, ink and font of the selected design system (nothing is tuned to a specific DS: it is read by token
  role, and an up/down color that disappears against the DS background is approximated to the ink). The editor strips the drawing on save. Old decks with
  hand-drawn SVG do not change.
- **`update_chart` also edits a slide's chart** (`d:<deck>:<slide>:<n>`): only that figure's attribute is rewritten, the data
  stays identical and the deck becomes the next version through the same path as `update_deck`. While the deck is being generated or reviewed the response
  is 409 with the phase, before reading anything; a deck from another chat, from another person, deleted, or a malformed id gives the same
  "não encontrado".

### Fixed

- **Two edits to the same deck in the same reply are no longer lost.** An `update_deck` after an `update_chart` (or the other way around)
  now starts from the deck already prepared in that reply, instead of re-reading the saved slides and discarding the previous edit.

### Performance

- **The initial bundle does not grow with slide charts.** The resolver, the theme and the SVG renderer load together, on demand, only
  when a slide has a `data-prism-chart` figure; the manual slide editor became a chunk loaded only when editing.
