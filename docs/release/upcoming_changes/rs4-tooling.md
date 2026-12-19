### Added

- **Lint and dead-code reports**: `npm run lint` (oxlint, AppKit's correctness rule set in `.oxlintrc.json`) and `npm run knip` (`knip.json`) report findings without failing. CI runs both report-only, plus a count ratchet (`node scripts/lint-ratchet.mjs` against `tests/ci/lintBaseline.json`) that fails only when a count grows. `npm run lint:strict` exits non-zero on findings. No source file changed; the cleanup follows in its own PR and lowers the baseline (`node scripts/lint-ratchet.mjs --update`).
