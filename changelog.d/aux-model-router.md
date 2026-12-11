### Added

- **Intent router with OpenJev (Qwen3.5 4B), behind `INTENT_ROUTER`.** The turn's intent classifier
  (deck, document, spreadsheet, image, company data) can now query OpenJev on System One:
  a single batched request per turn, with one yes/no question per route and per enabled tool
  (about 0,3 s and US$ 0,04 per 1.000 turns). Rules over the probabilities and the regex signal decide
  when the model is confident. `INTENT_ROUTER=race` (default: both go out together; OpenJev decides when confident and Haiku is aborted,
  otherwise Haiku decides; if both fail, the regexes decide), `shadow` (Haiku decides; OpenJev runs in
  parallel, is not awaited, and only feeds telemetry) and `haiku` (only the previous classifier: the rollback).
  In the offline re-score of 40 new items, race got 40/40 right, the same as Haiku, with 7/7 deck recall on
  multi-route requests. The router never removes an enabled tool or web search: its verdict on
  them is only a hint and telemetry. `INTENT_OPENJEV_ENDPOINT` swaps the model (default `system.ai.openjev-qwen35-4b`);
  empty, or a workspace without the endpoint (404), falls back to Haiku with a log line. Each call becomes an
  `intent_openjev` line in the usage ledger (input US$ 0,042 per 1M tokens, output 0), the model does not appear in the picker, and the
  `intent_router` event carries only decisions and probabilities, never the message text. Operations §6.18 (EN,
  pt-BR, es).

### Changed

- **The intent classifier gate understands Spanish and the Haiku budget went from 60 to 150 tokens.**
  Spanish requests (presentación, diapositivas, hoja de cálculo, informe, carta, imagen, logotipo, with and
  without accents) now reach the classifier, and a reply with no text because of hidden reasoning
  (`finish_reason: length`) is no longer common. The title budget did not change.

- **OpenJev failures and truncated Haiku replies.** An HTTP error, timeout, network error or unreadable reply
  from OpenJev now produces one log warning per type (every 10 minutes, without the message text), and
  Haiku keeps deciding. A Haiku reply cut off by the token limit (`finish_reason: length`) counts
  as "sem resposta" (the regexes decide), even if the truncated JSON looks valid. Spanish data nouns
  (datos, ventas, ingresos…) only count alongside a possessive or a query verb and never open the
  gate on their own.

### Deploy notes

- The default is now `INTENT_ROUTER=race` with the endpoint `system.ai.openjev-qwen35-4b`; a workspace without the
  endpoint (404) falls back to Haiku on its own, with a log line. To roll back, uncomment `INTENT_ROUTER` with
  the value `haiku` in the `env` of `app.yaml` and redeploy the same build (no migration).
