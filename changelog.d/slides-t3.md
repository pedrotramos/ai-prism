### Added

- **Deck visual baseline (slides T3).** `scripts/deck-visual-baseline.mjs` generates decks through the real engine (local server against the gateway), measures each slide with the `shared/slideLint` checker and writes a report and contact sheets; 10 prompts (6 pt, 2 en, 2 es), a neutral control design system and a subset of 10 frozen decks in `scripts/fixtures/deck-baseline/`. It is the BEFORE/AFTER yardstick for the design system fidelity improvement.
