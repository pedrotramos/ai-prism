### Added

- **Slides load the design system's own CSS.** The classes the design system defines in its slides
  (`.card`, `.eyebrow`, lists, markers drawn with `::before`…) now reach the slide: the server derives the style
  sheet from the example slides (only `data:` URLs, no `@import`, at most 256 KB, no `html`/`body` rules) and the
  slide document loads it in a cascade layer below the stage rules, so no design system CSS changes
  the 1280×720 size. New decks are born at document version 2 (`meta.docVersion`); old decks keep
  rendering exactly as before. The generation contract tells the model that those classes are already loaded.
- **The .pptx exports what the design system draws with `::before` and `::after`.** Dots, rules and arrows become native shapes and
  text; a text marker in the margin of a list item becomes the list's native bullet, with a
  hanging indent.

### Fixed

- **The .pptx no longer writes the SVG inside a `.png` image.** The fallback image for each slide SVG is now a real
  PNG (the vector `.svg` stays alongside).
