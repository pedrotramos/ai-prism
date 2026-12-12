### Changed

- **Session title, intent classifier and DS asset labels now use Claude Haiku 5.5.**
  Haiku 4.5 is being retired, so the auxiliary calls migrated to 5.5 (a single constant,
  `AUX_FAST_MODEL`). Since 5.5 rejects `temperature`, these calls no longer send it, and they ask for the lowest
  reasoning effort (`low`) so hidden reasoning does not consume the tiny token budget.
  The intent classifier timeout stays at 4s (it is awaited before the first token, and the first-token
  target is p95 <= 4s); on overrun, the regex result applies, and the title still falls back to the
  message excerpt. Memory extraction uses the same auxiliary model and also moves to 5.5. Haiku 4.5 stays in the catalog, disabled by default, for those who already
  chose it. Only one real title call was made (2.14s); the latency distribution was not measured. READMEs (en, pt-BR, es) updated.
