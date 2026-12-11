### Added

- **Foundation of the artifact version history (migration 0036, no visible change yet).** Presentations,
  spreadsheets and documents gain the columns `version_no`, `head_dirty`, `version_phase` and `superseded_by`, the table
  `artifact_versions` (immutable, numbered copies of each version) and `share_versions` (the versions that an
  «only these versions» share lists). Versions are written by the database itself, through triggers on the
  artifact row, so the artifact's UPDATE policy remains the only write gate; sealed versions do not
  change, and only the trigger inserts. Rows from before the migration keep `version_no = 0` (legacy) and are sealed on the
  first versioned write. No route, screen or write path uses this yet.
- **`server/artifactLease.ts`**: the AI-edit lease generalized to decks, spreadsheets and documents
  (`claimArtifact`, `setArtifactPhase`, `renewArtifactLease`, `releaseArtifact`, `withLeaseWrite`). The database refuses
  (`55006`) a content write under a live lease that does not belong to the holder, **always** (the lock ships on): the
  holder declares itself through `app.artifact_claim` (the final write of the AI tweak already does) and only today's manual save and
  autosave bypass the lock, through `markLegacyWrite` (V1 only: V2 removes that bypass). Renewing or changing the
  phase only applies to a lease that has not yet expired, and renewing does not close the open version. `claimDeckTweak` and
  `releaseDeckTweak` (and the spreadsheet and document ones) delegate to it, with the same contract.
- **`ai_prism.aip_share_access()`** (migration 0036): names a share's grant (`chat_snapshot`,
  `chat_live_*`, `all_versions`, `edit`, `manage`, `versions`, `legacy_snapshot`).
