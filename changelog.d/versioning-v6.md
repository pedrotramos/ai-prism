### Added

- **"Everything" tab in Artifacts (`scope=all`).** `GET /api/artifacts?scope=all` lists ONE item per artifact the
  caller can reach (own, project, chat or live-shared artifact, chosen versions or frozen copy); when several routes
  lead to the same artifact, the highest access wins. Old copies that were already superseded and temporary chats are
  left out. The "Everything" tab is the default, and each card shows the access (Mine, Project, Can edit, All
  versions, Selected versions, Copy…), the current version and "Being edited now" during an AI edit. Someone who
  received a share of versions sees only the numbers they received, never the current version. The access sets are
  computed once per query (`server/db/artifacts.ts`); cursor pagination applies the cut after deduplication, so no
  artifact repeats or is skipped.
- **`supersededBy` in `GET /api/artifacts/:kind/:id/state`.** The "Old copy · open the current one" card now receives
  the id of the artifact that superseded the copy, but only when the caller can read that successor; otherwise the
  field is omitted and the id is never confirmed (`shared/artifactVersions.ts`, `server/db/artifactVersions.ts`).
