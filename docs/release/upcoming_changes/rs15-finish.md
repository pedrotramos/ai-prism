### Changed

- **`server/db.ts` removed and module boundaries enforced (RS-15)**: every importer now imports the specific `server/db/<feature>.ts` file, and `ensureSchema` and `touchDatabase` moved to `server/db/lifecycle.ts`. A new test, `tests/moduleBoundaries.test.mjs`, checks that a domain reaches another domain only through its `index.ts` and that core imports no domain, with a shrink-only allowlist of the current exceptions. There is no behaviour change: the union of the `db/*.ts` exports equals the old barrel's export surface.
