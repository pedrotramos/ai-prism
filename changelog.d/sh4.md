### Fixed

- **Spreadsheets and documents no longer silently overwrite each other.** Two tabs (or, with 2.0.0 sharing, the owner and an
  editor) saving the same spreadsheet or document made the last write win without warning, and two AI edits spent
  the model budget at the same time. Now saving and AI editing state which revision they were based on; a stale base
  answers 409 `spreadsheet_conflict` / `document_conflict` with the current version, and a second simultaneous AI edit
  answers 409 `spreadsheet_busy` / `document_busy` before any model call (the reservation lasts 120 s, as with
  decks). The studios show the "foi alterado em outro lugar" dialog (reload the saved version; "manter a minha e
  sobrescrever" only appears for a saved manual edit, never for an AI preview made on the old version)
  and the edit-in-progress notice, in pt-BR, en and es. Tabs opened before the deploy
  keep saving (no base revision, only a warning in the log).
- **Who edited last is recorded.** Decks, spreadsheets and documents store `updated_by` (the email of
  whoever wrote) on every write. Migration `0021_artifact_concurrency` (DDL only, with down): columns `revision`,
  `tweak_claim` and `tweak_claim_until` on spreadsheets and documents, and `updated_by` on the three tables. To
  revert, first undo the migrations that depend on them (the down deletes the revision history).
- **Closing the conflict dialog returns focus to the right place.** When accepting an AI preview, the "Aceitar e salvar"
  button is disabled during saving, so focus fell to `<body>` before the "foi alterado em outro lugar" (or "edição em andamento")
  dialog opened, and no way of closing it (Esc, buttons,
  click outside) returned it to a usable control. Now every exit path returns focus to
  "Aceitar e salvar" while it exists and, after reloading the saved version, to the studio's AI panel.
