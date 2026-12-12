### Changed

- **Slide editor: slide-level Design panel and visible focus on the preview.** With no element selected, the Design
  panel now shows the "Slide N" section: background with the colors of the active design system, slide margins (top, right,
  bottom, left) and a grid (columns and spacing) that is only an editor guide, off by default, and is never
  saved or exported. Background and margins go through the same edit operation as elements, so undo/redo,
  Save/Discard and the .pptx export carry them along. The slide preview, which is a keyboard stop, now shows the
  application's standard focus ring.

### Fixed

- **Slide margins: editing one side does not rewrite the others.** Before, editing only the "Superior" of a slide with
  `padding: 2rem 3rem 4rem 5rem` wrote all four sides in px, reading `3rem` as 3. Now only the edited side is written (the
  `padding-top` itself, etc.) and the others keep the original CSS (rem, em, %, `calc()`). The fields show the value as
  written, and a number without a unit is px.
- **Slide margins: a typed value is a single edit.** Before, each keystroke wrote an edit and an undo entry
  (typing `40` over 96px and undoing once left `4px`). Now the field keeps a draft while typing and
  writes a single edit on leaving the field or with Enter; Esc discards the draft. A value equal to the current one or invalid writes
  nothing and does not leave the slide marked as changed.
