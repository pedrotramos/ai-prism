### Added

- **Server side of the "Baixar resultado completo (CSV)" download for Genie One answers.** Genie returns only 50 sample rows
  to the app (5,000 at most, in its internal block), so the CSV of a chat table never contained the full result. The
  server now stores, alongside the tool call, the SQL that Genie ran (`chat_tool_calls.result_refs`, migration 0035; the
  SQL never goes to the browser) and, on demand, runs that SQL again with the token **of the person downloading**
  (Statement Execution, `EXTERNAL_LINKS` + CSV), so Unity Catalog row filters and masks apply as they do in Genie. The file
  is streamed without being held in memory: a single BOM, a single header, formula protection (`=`, `+`, `-`, `@`) only on
  text columns, a 1 GiB cap (`GENIE_EXPORT_MAX_BYTES` can only lower the cap), and the statement is cancelled when the
  browser disconnects or after 10 minutes. The chat owner can export and, in a project chat, so can any project member,
  each with their own identity; someone who received a live share cannot export. Routes: `POST
  /api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export`, `GET|DELETE /api/full-exports/:exportId` and `GET
  /api/full-exports/:exportId/file`. The feature ships **off**: only `GENIE_FULL_EXPORT=on` turns it on (any other value, or none, leaves the four routes returning 404 and removes `exportRefs` from the message payload, so the interface shows nothing). The button in the interface comes in the next task.
- **Read-only enforced by Databricks, not by our parser.** The stored SQL comes from a model and a `SELECT` can have a side
  effect (`SELECT create_file(...)` writes files), and a text analyzer cannot prove otherwise. So the export execution
  swaps the downloader's token for one limited to `sql:restricted-query` (`/oidc/v1/token`) and sends the statement with only that token:
  the workspace refuses DML, DDL and volume access in that session. If the exchange fails, the route answers `503 readonly_unavailable` and **no**
  statement is sent (there is no fallback to the full token); the interface should offer "Abrir na Genie". The restricted token makes a single
  request and is not stored; status, blocks and cancellation use the downloader's token, because the workspace refuses them for the restricted token.
- **Only what Genie ran successfully can be exported.** An item enters `result_refs` only if `genie_get_query_result` reports
  `ready` and `SUCCEEDED`, and the SQL is stored byte for byte (if it contains NUL or a lone surrogate, which `jsonb` cannot store, the item is not exportable).
  The text check became shape-only (`isSingleSelectStatement`): a single `SELECT`/`WITH ... SELECT` query. The list of forbidden
  words was removed, and columns named `set`, `use`, `call` or `copy` work again.

### Deploy notes

- Migration `0035_tool_call_result_refs` adds a nullable column to `chat_tool_calls` (no new policy; the total stays at 173).
  The downloading user needs CAN USE on the app's SQL Warehouse (`SQL_WAREHOUSE_ID`) and SELECT on the query's tables.
- The user's token in the app (`x-forwarded-access-token`) must be accepted at `POST /oidc/v1/token` with `scope=sql:restricted-query`
  (the `sql` scope is already in `user_api_scopes`). This was measured with a user OAuth token, **not** with the token of a deployed app:
  after the first deploy, check that the export does not answer `503 readonly_unavailable`; the log carries `genie_readonly_exchange_failed`
  with the HTTP status and the OAuth code, never the token. If the workspace refuses the exchange, the full export is unavailable and only "Abrir na Genie" is offered.
- **The full Genie export ships off.** Neither `app.yaml` nor the bundle sets `GENIE_FULL_EXPORT`; a new deploy does not offer it. After the
  final deploy, turn it on with `GENIE_FULL_EXPORT=on` and run the P1b check (`docs/operations.md` §6.20): start an export and, if it answers
  `503 readonly_unavailable` with the log line `genie_readonly_exchange_failed`, the workspace refuses the exchange of the on-behalf-of token for
  `sql:restricted-query`: go back to `off` and stay with "Abrir na Genie".
