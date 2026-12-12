### Fixed

- **The chart validator renders exactly what the model wrote** (`shared/chartSpecValidate.ts`, D44).
  Previously, two distinct names that shared the first 60 characters were merged, summed, or
  redirected: two heatmap columns became one summed cell, two scatter groups became one,
  and a format reference (`highlight`, `sort`, `annotations`, `totals`) could point to the wrong element.
  Now every identity key (series, category, group, point label, distribution, node, item,
  bullet, region) is compared by its full text and only truncated on output. On a collision the first
  element wins; the following one is removed and reported as `unknown_key` on the structural path, never with
  the text. Exact repeats in a single namespace (series, distribution, bullet, treemap root, map region, label
  within a series) also lose the later copy; repeated heatmap cells are still summed (the v1 pivot rule).
  References only resolve by the full text of an element that survived and come out as its output text; a Sankey
  node label is no longer a reference target.
- **Missing, null, and empty keys follow the same rule across the validator.** An explicit `null` where a key
  is expected (category label, group, treemap parent, region key) removes the element with `unknown_key`,
  instead of becoming the empty key; an empty scatter point label is an allowed key; a reference
  with a series requires that series to have the label; and a long region key reports `text_too_long`.
