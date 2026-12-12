### Fixed

- **The documentation glossary matches the UI catalogs again.** `docs/glossary.md` became
  outdated when the `deckStudio.toolbar.present` label changed ("Present (fullscreen)" became "Present");
  the "Docs translations (G-docs)" step in CI was failing. The file was regenerated with
  `node scripts/check-docs-i18n.mjs --glossary`.
