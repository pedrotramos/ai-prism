### Added

- **Live sharing in the interface (SH8).** The share dialog offers "Ao vivo" when the administrator turns on
  `sharing.live` (the preview carries the policy; without it, live is off). The copy (snapshot) remains the default and
  remains read-only; live gets a per-person permission selector (view, edit or manage), capped at the administrator's
  `maxRole`, and the info icon explains the two modes and what each role can do.
  A live-shared chat shows the "Ao vivo · N" badge, a line above the message field with your role and who
  sees what is queried, "X está respondendo…" (polling every 3 s while the tab is visible, and new replies
  appear when they finish), a read-only field for people who can only view, and editing of history, style, tools and
  model only from manage up. Managers add and remove people (never above their own role, never the owner)
  and only the owner deletes. The sidebar gains "Compartilhados comigo" (live and copies), a live link opens the chat, and the
  Artifacts tab also opens live-shared artifacts. Moving a chat with live sharing
  to a project shows the warning and offers to revoke first (409 `live_shared`). The administrator's sharing card
  gains the "Compartilhamento ao vivo" switch (audited; turning it off closes access immediately, in the database).
- **Context chip on the Genie step.** When the first question of a Genie conversation carried the chat's context,
  the step shows its size and origin (chat summary, short summary or recent messages). The fields
  `contextSeedSource` and `contextSeedChars` are added to the call arguments, next to `contextSeed`.
- All SH7 codes (`share_read_only`, `live_shared`, `revision_required`, `turn_in_flight`, `artifact_read_only`)
  have clear text in Portuguese, English and Spanish.

### Changed

- `GET /api/shares/preview` now returns `policy: { live, maxRole }`, and each item of `GET /api/shares` returns
  `sessionId` and `artifact` (what the share points to). There is no migration.

### Fixed

- The Artifacts tab no longer paints, for one frame, the previous list's empty state when switching scope.
