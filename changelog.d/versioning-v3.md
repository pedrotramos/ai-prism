### Added

- **Artifact versions API (no screen yet).** For deck, spreadsheet and document:
  `GET /api/artifacts/:kind/:id/state` (lease phase and `retryAfterMs` only while it is alive; never the token),
  `GET …/versions` (newest first, 50 per page, keyset cursor; a legacy row lists a synthetic v1),
  `GET …/versions/:n` (one version with content; it is what an old chat card opens, read-only) and
  `GET …/versions/:n/export` (the version goes through the same exporters: `.xlsx` for a spreadsheet, `.docx` or
  `.md` for a document). The native `.pptx` of a deck version comes from `POST …/versions/:n/export` with the paint
  operations the client extracts from the slides, as `export-html` does with the current deck; the number of slides
  sent has to match the version's (`400 export_slides_mismatch` otherwise), which also bounds the exporter's work.
- **"Save version" and "Restore".** `POST …/versions` seals the draft (unsaved autosave) as version N+1, and
  `POST …/versions/:n/restore` writes N+1 with the content of version K, sealing a pending draft first in the same
  transaction. Always on the **same artifact**: neither creates a new row, and the history only grows. The response
  carries `created` (`false` when "Save version" had no draft and nothing was written). They require the `If-Match`
  header (428 without it; a `baseRevision` in the body does not count, and a weak validator `W/"9"` is refused with
  400), do not take a lease and, if another edit holds the artifact, answer
  `409 <kind>_busy {phase, retryAfterMs}` through the same helper as the save routes; a stale revision gives
  `409 <kind>_conflict`.
- **Content-free errors, in pt, en and es.** "Does not exist" and "is not yours" are the same 404;
  `404 version_not_found` covers a missing, open, other-artifact or unreadable version. The language comes from
  `Accept-Language` (pt by default), and the database failure (500 `internal_error`) also carries `code` and
  `message` in the three languages, with no detail.

### Changed

- `busyBody` accepts the language and returns the `<kind>_busy` message in en and es too (pt remains the default).
