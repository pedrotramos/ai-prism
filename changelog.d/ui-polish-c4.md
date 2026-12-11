### Added

- **Sources, numbered citations and provisional values in the chat (client).** The response gets a sources strip
  above the text (numbered cards, in the order they were cited; those consulted but not cited go behind
  "+N consultadas", and with no citation at all the cards appear unnumbered). In the text, each citation becomes a
  numeric chip and each provisional value gets a dotted underline. Chip, card and value open an accessible popover
  (button with `aria-expanded`/`aria-controls`; Enter or Space opens, Esc closes and returns focus, Tab enters the
  links; the mouse opens after ~150 ms and keeps it open over the popover). The `uncertainty` block appears as a
  confidence card with a 3-step meter, without a warning button. During streaming, incomplete markers
  stay hidden and unknown ids produce no chip; old messages with `{{cite:n}}` and no sources remain
  readable. Copy, listen and PDF export use the text without markers (the provisional value remains).
  Nothing makes an external request: no favicons, no prefetch; a web page's link only opens on click, with
  `rel="noopener noreferrer"` and `referrerpolicy="no-referrer"`. Texts in en, pt-BR and es.

### Fixed

- **Structural markers inside code stay literal in the chat.** `{{block:N}}`, `{{toolcall:ID}}`, `{{cite:n}}`,
  `{{unc:…}}` and `[[…]]` inside a code span or a fenced block now appear as text, instead of
  rendering an actual block or chip; copy and "ouvir" follow the same rule.
- **Incomplete citation markers never appear during streaming, whatever their length.** Holding back
  the trailing fragment no longer uses a fixed limit and follows the marker's grammar (up to 24 sources, value of
  up to 40 characters); ordinary text after `[[` still appears immediately.
