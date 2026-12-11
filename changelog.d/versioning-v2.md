### Fixed

- **Asking for a tweak in chat no longer creates a second artifact.** `update_deck`, `update_spreadsheet` and
  `update_document` (and a text block that names `"of": "<id>"`) now write the **next version of the same artifact**,
  with the same id, instead of a copy: the Artifacts tab shows a single item. This holds the same way in `/api/chat`,
  `/continue` and `/regenerate`. The previous version is kept in `artifact_versions`.
- **An edit that cannot be applied is refused, never copied.** If the artifact is being edited by another edit
  (`busy`), if you can only view it (`read_only`), if it was deleted (`gone`) or belongs to another conversation
  (`other_chat`), the tool refuses before spending anything, a hand-written block in the text that names that artifact
  is discarded, and the response (HTTP 200) carries the `artifact_edit_refused` event before `blocks` and a notice in
  pt, en or es, stored on the message itself. Nothing is created, no version is written and an unsaved draft is not
  sealed. «Regenerar» is the retry. A project member who asked the chat to edit another member's artifact used to get
  a copy of their own silently; now they get the `read_only` notice and can ask for the copy explicitly.
- **A block written by the model cannot pass itself off as a server-generated artifact.** After an edit is refused, a
  hand-written block of the same type in the text is discarded; the exception for what a tool generated no longer
  depends on a `staged` key inside the JSON (which the model could write with a unicode escape or a duplicate key and
  thereby create a second artifact). The server now keeps the exact text of the blocks it injected itself and trusts
  only that record; any `staged` key coming from the model is ignored and removed, however it is spelled.
- **The lease no longer expires in the middle of a long generation.** The renewal every 30 s only gives up when the
  lease was actually lost; a transient database error is retried on the next cycle. The turn's final write releases
  the lease (the studio unlocks as soon as the version is announced).
- **The client waits as long as the server said.** The automatic retry after a `409 <tipo>_busy` respects
  `retryAfterMs` between 0,5 s and 120 s (the lease deadline), instead of cutting it off at 30 s.

### Added

- **Every artifact write is now versioned, with a single identity across chat and studio.** Autosave still only changes
  the draft (no new version); «Salvar» and «Aceitar» of the AI tweak send `commit: true` and write version vN+1
  (`studio_save` or `studio_ai`). An unsaved draft is sealed as its own version (`draft_seal`) before a chat edit, and
  a pre-versioning row (`version_no = 0`) becomes `v1 legacy` + the new version on the first write. The
  `artifact_phase` and `artifact_version` events go out in the turn stream.
- **The turn holds one lease per (turn, artifact)** before spending anything, renews it every 30 s and releases it in
  `finally`; the studio's AI tweak (including the preview) holds the lease for the whole call.
- **Client:** a `409 <tipo>_busy` on save or autosave keeps the edits as they are, does not loop and retries once
  after `retryAfterMs`. The `artifact_edit_refused { artifactKind, artifactId, reason, phase?, retryAfterMs? }` event
  (stable name) is new in the turn stream.

### Changed

- **Saving by hand while another edit is in progress is refused: `409 deck_busy` / `spreadsheet_busy` /
  `document_busy`** with `{ phase, retryAfterMs }` and no content (before, it silently overwrote and stole the lease).
  The AI tweak preview now also holds the lease, so a second preview or a save from another tab waits.
- **The database refuses (`55006`) every content write under someone else's lease, with no exception** (migration
  0038): the V1 temporary escape hatch (`app.lease_gate`, `markLegacyWrite`) was removed. The holder still goes through
  `app.artifact_claim`.

### Deploy notes

- Migration `0038_artifact_lease_gate_strict`: DDL only, idempotent (replaces the `aipv_head_before` function); the
  `down` restores the V1 escape hatch. No `ensureSchema` probe on this branch.
