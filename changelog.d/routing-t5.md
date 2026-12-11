### Added

- **Smart routing on the client (T5): "Automático" in the picker, the "Auto → modelo · nível" chip and the admin section.**
  The model picker offers **Auto** only when `GET /api/models` says `routing.available` (mode `on` with all three
  tiers active); choosing it stores `auto` in `localStorage` and in the conversation, and the reasoning effort control
  disappears (OpenJev picks the tier, so the turn does not send `reasoning_effort`). New conversations start in Auto
  when routing is on; an explicit choice applies to that conversation and never goes through the router. If the admin
  turns routing off while a conversation is in Auto, it goes back to the catalog's default model instead of sending
  `auto`.
- **Response chip** "Auto → <modelo> · <nível>" (or "Padrão" when the router did not ask for effort), with the router
  cost disclosure ("roteado pelo OpenJev") in the same pattern as intent. It appears live via the `model_route` SSE event
  and, after the turn, via the `model_route` record that only the conversation owner receives; with no record (someone
  reading through live sharing, shadow mode, old responses) the regular model chip is shown.
- **"Roteamento inteligente" section in the Models tab (admin):** mode off / shadow / on (the "ligado" with a Beta badge), three
  selectors with the active chat models (Complex, Balanced, Fast), `tierStatus` warnings (no definition, model
  disabled, no images) and clear messages for the 503 `catalog_unavailable` and for each 400 code. Text in pt, en and
  es.

### Fixed

- **A new conversation in Auto routes again after being reopened.** The first message created the conversation with
  the catalog's default model instead of `auto`; on reopening, the client restored a concrete model and later turns
  stopped going through the router. Now `/api/chat` stores `auto` in the conversation when the turn opted for Auto
  (`createSession`); an explicit model still stores the chosen model.
