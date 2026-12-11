### Added

- **Server-side maps: region matching, layout and SVG.** `matchGeo` (`shared/geo/match.ts`) reads a label column as
  countries (ISO 2/3 and names in pt, en and es), states (abbreviation, `BR-SP`, name, IBGE code) or municipalities (7-digit code,
  «Name - UF», «Name/UF», «Name (UF)»; a bare name that exists in several municipalities is never guessed) and requires an 80% match.
  `layoutMap` and `mapToSvg` (`shared/geo/layout.ts`) paint the choropleth (5 quantile classes, diverging when it crosses zero,
  «sem dados») and the point map (square-root radius, color by group only up to 3 groups) with already-resolved colors: the SVG has
  no `var(` and no external reference.
- **Chart candidates carry a `geo` descriptor.** A table by state (UF), state or country (or with lat/lng columns) gets
  `geo` in the candidate (layer, file, matched/total and the rows already with the key); the chart type is still the model's
  choice, and the candidates' text only says a map is possible. A table of 27 UFs, one row per UF, now becomes a candidate.
- **Spreadsheet with choropleth.** A `choropleth` chart on a sheet becomes a native color scale over the values column, a
  «Chave geográfica» column next to the table and the attribution note (Natural Earth · IBGE). If the column is not geography, only
  the table remains.

### Fixed

- **Two labels that point to the same region are never summed.** In `matchGeo`, in candidates (`geo.rows`, with
  `collisions`) and in the spreadsheet's key column, «SP» followed by «São Paulo» keeps the first; the second becomes keyless and is
  counted. The same repeated label follows the pivot rule.
