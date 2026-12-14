### Fixed

- **Full Genie export: a failed download now says why.** `GET /api/full-exports/:id/file` answered `502 {"error":"failed"}` and logged nothing. Every failure on the download path (chunk link, presigned link, storage network, broken stream) now writes one `genie_export_file_failed (<stage>[: <code>])` line with the HTTP status and a short error code, never a link, signature, token or SQL, and a network failure reaching storage answers 502 instead of 500. `docs/operations.md` §6.20 lists the stages and what to check.
