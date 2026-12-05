### Fixed

- **O glossário da documentação voltou a bater com os catálogos da interface.** `docs/glossary.md` ficou
  desatualizado quando o rótulo `deckStudio.toolbar.present` mudou ("Present (fullscreen)" virou "Present");
  o passo "Docs translations (G-docs)" da CI falhava. O arquivo foi regenerado com
  `node scripts/check-docs-i18n.mjs --glossary`.
