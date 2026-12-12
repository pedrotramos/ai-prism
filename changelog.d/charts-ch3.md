### Added

- **The model chooses the chart and the server delivers it as is (CH3).** The `chart` block is now the v2 spec
  (`{"type":"chart","v":2,"spec":{type,data,format}}`), validated in both modes (reference to a candidate or inline
  data) and also in v1 blocks, which are still accepted. The type and `format` the model chose (axes, data labels,
  highlight, annotations, legend, order) reach the renderer with no swap or reordering; only what cannot be drawn is
  removed, and a chart that cannot be drawn becomes a table with a discreet footer. Each stored chart carries
  `chartId` (`c:<mensagem>:<n>`), the basis for format editing by tool (CH4).
- **On-demand chart guide.** The core of the chart policy became short (about 770 tokens) and the full reference (when
  each type fits, every format control, the storytelling method and six examples) only enters chart or data turns
  (`detectCapabilities` gained `chart`). `CHART_SPEC=v1` restores the old text and writes v1 blocks.
- **Chart observability:** one `chart_spec` line per chart (type, mode, fatal, issue codes and format features used)
  and the `chart_duplicate_dropped` and `chart_same_data_forms` counters, with no label or value.

### Changed

- **Chart candidates are neutral datasets.** They no longer carry `chartType`: the pie twin is gone and pivot and heat
  map became a single matrix. Each candidate carries descriptors (shape, rows, label type, value signals) and
  `describeCandidates` prints only those (no label, value or group name; the model already has the tool's data). A
  reference without `type` does not get a type from the server: it becomes a table and `chart_spec` records
  `unknown_type`; the `format` that reaches the renderer is exactly the model's. The numbers did not change; the
  reference file (`scripts/fixtures/analysis-candidates.golden.json`) was regenerated (23 → 15 candidates).
- **Duplicates:** the same data in the same type is dropped; the same data in another type is kept (and counted).
- **Maps through the server path:** a candidate with a geographic descriptor feeds `choropleth`/`pointmap` by
  reference, checked against the key index.
- **Time series keep up to 120 points** (`line`, `area`, `combo`; the other series types stay at 30), so that automatic
  zoom above 60 points can finally trigger and a daily series is not cut off after a month.
