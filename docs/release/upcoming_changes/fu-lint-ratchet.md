### Changed

- **Lint baseline lowered**: the oxlint count in `tests/ci/lintBaseline.json` goes from 2011 errors / 134 warnings to 2003 / 133. The product-code findings added since the 1991 baseline were fixed without behavior change (`prefer-const` in `deckTemplates.ts`, `toolDefs.ts`, `mcpApproval.ts`, `finish.ts`; an unused variable in `deckBlocks.ts`; a control-character class in `sanitizers.ts` written as `\p{Cc}`; a stale `eslint-disable` in `ucFunctions.ts`). After a cleanup, `node scripts/lint-ratchet.mjs --update` lowers the baseline; CI fails if any count grows.
