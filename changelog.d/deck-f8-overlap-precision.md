### Fixed

- **Slide checker: fewer false text overlaps**: `text_overlap` now measures each text line at its line box (not the font's taller content area) and ignores contact under 1 px, so big display numbers set tight above their captions no longer flag as overlapping. Real overlaps (a chart axis running through the takeaway) still do.
