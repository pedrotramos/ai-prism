### Added

- **Versions in the deck, spreadsheet and document studios.** A «Versions» button opens the list (v#, source, author, when, «Review incomplete» and, at the top, «Unsaved draft»). Choosing a version
  opens it **read-only, in the same renderer** as the current one («Viewing v3 · Restore · Export · Back to the current version»); the current version and the working copy are not touched until
  «Restore», which asks first («The current draft will be saved as a version first.») and reports «v3 restored as v8». «Save version» is only enabled with a draft, a double click
  creates a single version, and when there was nothing to seal (`created: false`) no notice appears. The `.pptx` of a deck version is built from the paint operations **of that version's slides**,
  extracted from the canvas, and goes to the version's own route; spreadsheet and document export through the server.
- **Lock during an AI edit.** While the chat or the visual review holds the artifact, the studio shows «Generating…» or «Reviewing visually…» and turns off all editing (title, notes,
  toolbar, inspector, AI panel, quick actions on the selection, context menu, **keyboard shortcuts** such as undo, paste, duplicate and delete, the editor and «Save» of the document); **browsing the slides, the thumbnail column and «Present» keep working**. The lock comes from the turn's `artifact_phase` and
  `artifact_version` events (which unlock and reload the current version, with the notice «v5 created by the chat») and from a `409 <kind>_busy` on a write; in that case the studio polls
  `/state` every 2 s, backing off up to 10 s and pausing while the tab is hidden, and, if this tab had an edit that was not saved, it is sent again so that a stale base falls into the usual conflict dialog.
  Typed edits that are not yet saved are **not discarded** by a reload on unlock: their write hits the conflict dialog if the base changed.
- **Chat card with the version.** The card shows «v4»; if the current version has moved past it, «v4» opens that version read-only and «View current version (v6)» opens the current one.
  An old copy of a legacy artifact shows «Old copy · open the current one», which opens the artifact that replaced it; the card reads that marker (`supersededBy`) from `/state`, and until the server sends it the action does not appear.
  The card reads the current version's state through an ordered store: a late `/state` response never overwrites a newer `artifact_version`, nor releases a newer lock.
- **Refused edit, live.** The `artifact_edit_refused` event shows a notice under the reply (busy with the phase, read-only, no longer exists, another conversation); when the saved content
  arrives, the live notice disappears and the same sentence stays in the text, never twice. All in pt, en and es.

### Changed

- The good-news notices of the studios («v5 saved») use the shell's informational notice; the studios' `pushToast` remains the error one.
- Version writes send `If-Match` with the revision from the same store as autosave and adopt the revision from the response, so the next autosave after a restore or save does not conflict with itself.
  A `428` (client without a base) is logged and never retried; a `409` conflict opens the existing conflict dialog.
