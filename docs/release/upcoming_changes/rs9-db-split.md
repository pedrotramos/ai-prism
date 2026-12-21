### Changed

- **`server/db.ts` split into `server/db/<feature>.ts` (RS-9)**: the queries moved, cut-paste only, into one file per feature behind a temporary barrel, so every importer is unchanged. There is no behaviour change: the export surface of `server/db.ts` is pinned by a snapshot test (`server/db.exportSurface.test.ts`).
