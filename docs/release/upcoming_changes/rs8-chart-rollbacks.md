### Removed

- **`CHART_SPEC=v1` and `CHART_ENGINE=legacy` rollbacks**: the server always teaches and stores chart spec v2, and the client always draws charts with ECharts. The v1 policy text, the v1 store, `LegacyChart`, `resolveChartEngine`, `VITE_CHART_ENGINE` and the `recharts` dependency are gone. A `prism.chartEngine` value left in a browser's `localStorage` is ignored.

### Changed

- **Stored v1 charts render via the upgrade path**: charts saved before spec v2 (the 8 v1 kinds) are upgraded on read by `upgradeChartBlock` and drawn with ECharts; a golden test covers all 8 kinds, server and browser. The client bundle is smaller without Recharts.
