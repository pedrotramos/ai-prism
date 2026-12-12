### Changed

- **A single slide document builder (`shared/slideDocument.ts`).** The preview, the editor and the HTML deck export
  frame now build the slide document from the same module, which centralizes the 1280×720 stage rules, the tokens and
  the asset fallback. The version 1 output is byte-for-byte identical to before, so no existing deck changes
  appearance. The `check` mode adds a CSP that blocks any network access, a basis for the next design system fidelity
  steps.

### Fixed

- **List bullets in the exported .pptx.** `ul`/`ol` items lost their marker on export (the text and indent came out,
  but with no bullet or number). Now each item becomes a paragraph with a native PowerPoint marker (`buChar` /
  `buAutoNum`, hanging indent), respecting `list-style-type` (including `none`), the nesting level, the item's counter
  value and the `::marker` color. The file still has native objects, no image.
