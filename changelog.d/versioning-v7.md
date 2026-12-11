### Added

- **Owner command to link old artifact duplicates: `node scripts/migrate.mjs backfill-artifact-versions [--apply | --undo]`.**
  Before 2.0, a chat edit of a presentation, spreadsheet or document created a new copy. The command
  rebuilds those chains from the recorded `update_*` calls (never by title), keeps the newest row
  as the identity, copies the content of the older ones as v1..vk (origin `backfill`) and marks the old ones with
  `superseded_by` (linked, never merged or deleted). Every other artifact without a version gets v1 with its current content.
  By default it is a dry run that only reports counts; `--apply` is idempotent (the second run writes 0 rows) and
  `--undo` restores the previous state, keeping any artifact that already gained its own versions or whose version a
  share lists. It refuses to run without the owner's rights, skips (and reports) a chain that has an active
  edit lease, never renumbers an artifact that already has versions and writes no content or title to any log.
  Procedure in `docs/artifact-versions-backfill.md` (pt-BR, en and es).
  It also checks, before committing, that version numbers have no gaps, that each latest version matches its row and
  that every touched head is idle and that the six version triggers are back on (otherwise it rolls everything back); it skips a chain whose old copy already has its own
  versions; records the true lineage in `base_version_no`; `--undo` keeps an artifact with a later autosave and respects
  leases; and every run reports `lockHeldMs` (if the dry run held the locks for more than 30 s, stop the app for `--apply`).
  A stale phase («generating» or «reviewing», with no active lease) on heads the command versions or restores goes back to `idle` and is counted in `stalePhasesReset`.
