### Added

- **Baseline visual de decks (slides T3).** `scripts/deck-visual-baseline.mjs` gera decks pelo motor real (servidor local contra o gateway), mede cada slide com o verificador `shared/slideLint` e escreve relatório e contact sheets; 10 prompts (6 pt, 2 en, 2 es), um design system de controle neutro e um subconjunto de 10 decks congelados em `scripts/fixtures/deck-baseline/`. É a régua do BEFORE/AFTER da melhoria de fidelidade ao design system.
