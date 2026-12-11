### Added

- **Uncertainty marks on the server (`uncertainty` block).** When a value in the response is provisional, the model
  can mark it in the text (`[[?u1|0,2 p.p.]]`) and explain it in an `uncertainty` block. The server validates each
  item: at most 3 per response, `id` `u1`…`u99`, label (up to 80 characters) and reason (up to 300) required,
  confidence only `low` or `medium` (a confident value is never marked), sources only among the response's own
  (rewritten to the displayed numbers) and the review date only when it falls between today and 400 days out and
  appears in the turn's evidence (tool results, attachments or user text, in ISO, dd/mm and day + month in
  en/pt/es). A mark with no valid item becomes plain text; an item with no mark appears only as a card. The citation
  policy gains a ~100-token paragraph with the four conditions, only in data turns and turned off with
  `CITATIONS=off`.
- **Review date and attached images.** The server can only check dates that are in text (your message, text
  attachments, including a .pptx's speaker notes, and tool results). A date that appears only inside an attached
  image does not count as evidence: the uncertainty mark and the reason still appear, but without the "Revisar em"
  line. Image reading is left for 2.1.
