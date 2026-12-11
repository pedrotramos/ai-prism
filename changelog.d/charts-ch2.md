### Added

- **Chat charts are now drawn with ECharts** from the v2 spec the model chose: the 19 non-map types (bars, lines, area, combo, scatter, bubbles, histogram, boxplot, heat map, treemap, waterfall, funnel, sankey, pie, donut, gauge, bullet, slope and dumbbell), with axes, data labels, highlight, annotations, legend, sorting and orientation as the model defined them. The renderer never swaps the type. Tooltip, toggling a series via the legend, hover highlight, zoom, Chart/Table, PNG, CSV and "Redefinir zoom" work on all of them. Model text is always text: tooltips and labels use our own formatters that escape HTML (`shared/chart/*`).
- **Export the chart data as CSV** (`Exportar dados (CSV)`), with text cells that look like formulas neutralized.
- **`CHART_ENGINE`**: `legacy` keeps the Recharts path for the 8 v1 types (`prism.chartEngine` key in `localStorage` or `VITE_CHART_ENGINE` at build time); any other type becomes a table.
- **`scripts/check-chart-chunks.mjs`** (`npm run check:chart-chunks`): reads the build manifest and fails if any chart chunk exceeds 250 KB gzip or if the initial bundle grows.

### Changed

- **Charts in on-demand chunks**: the ECharts core (232,5 KB gzip) loads with the first chart; heatmap, treemap, sankey, boxplot, funnel and dumbbell load only when they appear, behind the skeleton. If a chunk fails, the block shows the table, a note and **Try again**. Recharts left the initial bundle (from 690,0 to 579,7 KB gzip).
- **The chart block offers only Chart and Table**: the type alternatives (bars/lines/area/pie) are gone, because a format written for one type does not apply to another; changing the type is a request to the model. A matrix (heat map or pivot) reads the table as a pivot table.
- A chart that cannot be drawn (invalid spec, map type before the map renderer, malformed series) shows the data in a table with a discreet note, instead of breaking the block.

### Deploy notes

- New runtime dependency `echarts@6.1.0` (with `zrender`). `package-lock.json` points to `registry.npmjs.org`.
