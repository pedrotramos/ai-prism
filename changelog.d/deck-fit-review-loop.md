### Changed

- **Slides are fitted before anyone is asked to fix them**: the deck review now measures and fits each slide itself (smaller type and spacing down to a readable floor, charts redrawn at the size of their box) right after it is drawn, and again on every repair the model proposes. A slide the fit makes clean costs no model call. When a repair is still needed, the model is told by how much the content must shrink, and the vision pass sees the open checker findings too. The Studio review line says how many slides were resized to fit. `DECK_FIT=off` returns to the previous behaviour.
