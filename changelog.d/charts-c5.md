### Added

- **Choropleth and coordinate maps in chat.** When the model chooses `choropleth` or `pointmap`, the chart
  block draws the map in SVG from the geometry of `/api/geo` (fetched on demand, with a skeleton until it arrives,
  with no external request): states (UFs) and countries by region, or points by latitude and longitude over Brazil or the
  world. Two labels that point to the same region keep the first and are never summed; whatever finds no region
  shows up in the "sem correspondência" count. It has a hover tooltip, legend, "Natural Earth · IBGE" attribution,
  separate light and dark palettes, PNG export and the table view as the keyboard and screen reader
  path (the alt text names the largest and smallest region). The chart policy and the model guide now
  mention both types; the server never swaps the chosen type. The spreadsheet preview also draws the map of a
  `choropleth` chart. Idea from jcsn13 (#181).

### Fixed

- **The table of a coordinate map shows `lat`, `lng`, `value` and `label`**, instead of `region` and `value`.
