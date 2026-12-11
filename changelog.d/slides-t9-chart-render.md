### Fixed

- **Chart slides are now really reviewed by the visual check**: the server check render drew an
  empty plot area for every chart, so chart slides were not actually reviewed and could come out
  `passed`. The render host now draws `data-prism-chart` figures with the same chart renderer the
  client uses (offline, no page script). A slide whose chart region still cannot be drawn (a map
  without its geometry) is `skipped` with reason `chart_unrendered`, so the deck is `incomplete`,
  never `passed`.
