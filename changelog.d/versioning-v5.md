### Added

- **Share versions of an artifact.** `POST /api/shares` for a deck, spreadsheet or document accepts `access`: `edit` and
  `manage` (live, with the role), `all_versions` (live, read-only: sees all versions, future ones too) and `versions` (a
  frozen copy that lists only the versions chosen in `versionNos`, from 1 to 20, only ones already saved). A recipient of
  `versions` reads exactly those versions and never the current version: `GET /api/shares/:token/versions`,
  `…/versions/:n` and `…/versions/:n/export` (`.xlsx`, `.docx`, `.md`); a deck's `.pptx` comes out through
  `POST …/versions/:n/export` with the painting operations, with the same slide-count guard as the versions API. An
  unlisted version, the current version, and an invalid, expired or revoked share all give the same 404. An artifact that
  predates history gets its v1 in the share's own transaction (with the same 409 `<kind>_busy` and `<kind>_conflict`).
  "Make my copy" of a versions share carries `versionNo` and creates a new artifact (v1, origin `fork`).
- **Access choice in the share dialog** (deck, spreadsheet and document): "Only these versions" (with the list of versions
  to tick), "Can see every version" and "Can edit" (with "Can also manage who has access"), in pt, en and es. A recipient
  of "Only these versions" sees a selector limited to the listed versions, and exports and copies the open version.
- Tests: isolation 9-11 and the deck export of an unlisted version (`server/isolation.shareversions.test.js`), routes
  (`tests/routes/shares.versions.test.mjs`) and logic (`shareAccess.test.ts`, `shareLogic.test.ts`).

### Fixed

- **Sharing versions of an artifact that predates history no longer leaves a partial write.** If the share is refused after
  v1 was written (the version row did not appear), the transaction is rolled back and the artifact returns to
  `version_no 0`, with the same 400 `share_versions_invalid`. `shareAccessOf` now returns the same as
  `aip_share_access()` for an absent or null role (`null`, without assuming `view`). The share dialog footer stays fixed
  when scrolling.
