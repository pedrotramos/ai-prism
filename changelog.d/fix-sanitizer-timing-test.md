### Fixed

- **CSS sanitizer linearity test without flakes**: the "~2 MB de CSS malformado" tests compared the time of 1 MB and 2 MB
  and failed under CPU load (8 of 30 runs with all cores busy), with no real regression. Linearity is now measured by
  **work**, not by time: `cssScanWork` (`server/sanitizeDsHtml.js`) counts each character the CSS pass reads, including
  lookahead, and the test requires at most 8 reads per character and at most 5× the reads for 4× the input (linear gives
  4×, quadratic 16×). A test pins the pass's native search calls (`indexOf`, regex…), so that a new search does not escape
  the count, and a 5 s cap per 2 MB stays as a safety net. 30 of 30 runs pass under the same load.
