### Added

- **Smart routing wired into the turn (T4), safe in shadow mode.** The three routes that generate a turn (`/api/chat`,
  `/continue` and `/regenerate`) go through the same wiring in `prepareTurn`/`finishTurn`, behind the policy mode
  (`off`, `shadow`, `on`; `MODEL_ROUTER=off` turns everything off). In `on`, a conversation that picks the `auto` model runs the
  model and the reasoning effort decided by OpenJev (the client receives the `model_route` SSE event before the
  first token); a concrete model chosen by the user never calls the router, and agent runs
  (headless) are never routed. In `shadow` (the default), every interactive turn asks the router only to measure:
  the decision is never applied and the turn does not wait for the response. Any failure falls back to the Balanced level with no
  reasoning field, which is today's behavior.
- **Per-response routing record** (migration `0037_model_routing`: column `chat_messages.model_route`, JSONB,
  DDL only and idempotent; no new table or policy). `GET /api/sessions/:id/messages` returns `model_route`
  (mode, route, `applied`, decision, router status and latency, tokens). The call's cost goes into the ledger as the
  `model_route` type (like `intent_openjev`), discarded if the turn is cancelled, and `backfill-usage` includes it. The
  `model_router` event and the record carry neither the message text nor the response text. The response commit never
  waits for the shadow router: if it has already answered, the record goes along; otherwise it is written to the message right after
  (only by the owner, once), and the ledger row is only written with the record. `model_route` is returned only to the owner
  of the conversation, never to someone reading through live sharing nor to project members.

### Changed

- Cross-user isolation gains the `model_route` case (the other user does not read the record): `isolation.test.js`
  now has 22 cases (including the late write only by the owner) and CI expects `--expect server/isolation.test.js=22`; the
  live-sharing reader case is in `isolation.live.test.js`.
