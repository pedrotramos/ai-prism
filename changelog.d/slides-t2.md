### Added

- **Slide checker `shared/slideLint` (basis for the visual review of decks).** Given a rendered slide, it flags
  text overflow, items outside the stage, overlap, near-alignment, uneven spacing, contrast (axe-core),
  a font outside the design system, a broken image, an undefined CSS token, and an empty slide, each finding with rule, element, and
  evidence. The rules are generic (geometry and computed style), with nothing from a specific DS. It is not yet
  wired to generation.
