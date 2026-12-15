### Fixed

- **A chart is drawn at the size of its box**: a chart figure in a deck slide takes an optional whole-number `data-h` / `data-w` (clamped between 160 and its `data-size` size), so a chart that was drawn taller than the cell it sits in (its axis ran through the text under it) can be redrawn by its own renderer at the cell's size instead of being scaled. The studio preview, the editor, the check render and the `.pptx` export all draw the same size through one shared function, and the attributes are kept when a slide is saved.
