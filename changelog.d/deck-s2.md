### Changed

- **The deck review no longer fights the brand**: findings that are the design system's own (both colors from its palette at 3:1 or better, or text no smaller than the DS's own minimum) are now advisory. They trigger no fix call, never make the review incomplete, and show once in the Studio as "N itens herdados do design system abaixo do AA" (pt/en/es). `DECK_REVIEW_DS_ADVISORY=0` restores strict AA (`server/deckReview.ts`).
