### Added

- **Chart spec v2 (`shared/chartSpec.ts`), no visible change yet.** The model now chooses the chart type and
  the format (axes, labels, highlight, annotations, legend, order); this PR delivers only the pure foundation that validates and derives that choice:
  21 types (`bar`, `line`, `area`, `combo`, `scatter`, `bubble`, `histogram`, `box`, `heatmap`, `treemap`, `waterfall`, `funnel`,
  `sankey`, `pie`, `donut`, `kpi`, `bullet`, `slope`, `dumbbell`, `choropleth`, `pointmap`) and the `format` object.
- **`validateChartSpec` only removes what cannot be drawn and never swaps the model's choice.** A fatal error (unknown type,
  wrong shape, pie with a negative value, cycle in the sankey, spec above 48 KB) becomes a table with a note; the rest is repaired and becomes
  an issue code. Issues carry only the code and a structural path, never a label or value.
- **`chartDerive`** computes what the model should not compute (histogram bins, Tukey quartiles of the boxplot, waterfall
  steps, mean and median of reference lines, 100% stacking, sorting) and **`chartSpecUpgrade`** converts v1 blocks
  (`chartType` + `series`) to and from v2, with identity for the 8 old types. `chartProfile.classifyLabels` (from #253) describes
  the labels (temporal, ordinal or categorical) as a fact for the model, and `chartDataSignature` now includes the type.
- **The validator neither coerces nor swallows.** A number written as text (`"4"`) is the wrong type: it becomes an `unknown_key` issue and the point
  is dropped (never converted). Unknown keys inside series, points, nodes, links and items also become an issue. The caps of
  256 KB (input) and 48 KB (final spec) count UTF-8 bytes, not UTF-16 units.
