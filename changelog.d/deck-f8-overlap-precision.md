### Fixed

- **Slide checker: fewer false text overlaps**: `text_overlap` now compares the real glyph ink of each line (measured on the element's own font), not the font's taller content area, and ignores contact under 1 px on either axis. Big display numbers set tight above their captions no longer flag, while real collisions (a chart axis through the takeaway, accents or CJK at a tiny line-height) still do.
