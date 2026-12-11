### Added

- **Evaluation of the charts the model picks (CH9).** `scripts/chart-eval.mjs` runs 24 cases (data types, explicit
  requests with negation, "melhor/mejor/prefiero" and 4 edits with `update_chart`) against the AI Gateway, with the real system
  text, validator and tool, and scores acceptable type, request honored, restraint, emphasis and data
  intact on edits. It does not run in CI (gateway cost).

### Changed

- **The chart guide says that a distribution already grouped into bins is drawn as a histogram.** Before, the model
  drew the bins of a distribution candidate as bars (0 of 3 in the evaluation case).

### Fixed

- **A chart whose JSON lost its last keys no longer disappears.** When the `prism-block` fence closes with the object still
  open because only `}` or `]` are missing at the end, the app completes the closings and reads the block. A value cut mid-way, open
  text or anything else is still discarded as before. In the evaluation (CH9) this happened in about 2%
  of the model's responses.
