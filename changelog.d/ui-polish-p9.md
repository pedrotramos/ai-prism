### Fixed

- **Partial citation marks no longer appear as raw text during streaming (P9).** Holding back the
  trailing fragment now follows the parser's grammar: source ids are comma-separated, so a fragment
  like `[[S1S1` (which never becomes a mark) is displayed instead of being hidden until the end of
  the turn, and a stray `{` at the end is also held back. The tests cover every character and UTF-8
  byte offset of a text with source and uncertainty marks. In e2e, the byte-cut test walks the stream
  in a single call to the page and the prompt submit repeats fill + click as a unit, so it does not
  hang on a disabled Send button on a loaded machine.
