### Changed

- **Test consolidation (QA rounds)**: 27 QA/RED/round test files are merged into their base test files (deckReview, scheduleGating, a2aOauth, slideLint, costRecon, qa-p6-r1, versioningV3, chartSpecValidate, chartTools, chartOoxml, readOnlySql, genieResult, ReasoningCard, citationMarks, citations, zipGuard), and the obsolete `noDeadGuardReference` test is removed. Every other assertion is kept; the merged rounds run as nested `describe` blocks.
