### Fixed

- **Chart slides are now really reviewed by the visual check**: the server check render drew an
  empty plot area for every chart, so chart slides were not actually reviewed and could come out
  `passed`. The render host now draws `data-prism-chart` figures with the same chart renderer the
  client uses (offline, no page script). A slide whose chart region still cannot be drawn (a map
  without its geometry) is `skipped` with reason `chart_unrendered`, so the deck is `incomplete`,
  never `passed`.

### Changed

- **Visual deck review is now on by default** (`DECK_VISUAL_REVIEW=full` in `app.yaml`; the server code
  still treats an unset variable as `off`). Set it to `off` (or `check`) in `app.yaml` and redeploy to
  turn it off. Measured on 60 decks: about US$ 0.29 per deck against US$ 0.15 without review, with
  `deck_review` about half; tokens per deck +66% to +96%. Known limits: contrast reaches zero in only 13%
  (reference) and 50% (control) of decks against the 95% target, the first visible element stays at about
  14 s (model latency), and a light logo on a light background is not detected. See
  `docs/operations.md` §6.21.

### Deploy notes

- Deploys that take `app.yaml` as is now run the headless browser and make the review's model calls
  (ledgered as `deck_review`) for every generated deck. To keep the previous behaviour, set
  `DECK_VISUAL_REVIEW` to `off` in the `env` of `app.yaml`.

### Fixed

- The visual review of `create_deck`, `update_deck` and the studio AI edit (`/tweak`) now draws charts
  in the language of the turn (the tool paths) or of the request (`Accept-Language` on `/tweak`), like
  the chat routes. Without a language it falls back to pt.
