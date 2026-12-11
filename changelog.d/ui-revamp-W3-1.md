### Changed

- **The user guide and README describe the version 2.0.0 interface.** The guide (`docs/user-guide.md`, with the pt-BR and
  es copies) was updated in the sections the redesign changed: the top bar (title or breadcrumb, Share, cost
  badge, artifacts panel) and the new section "Compartilhar uma conversa"; the sidebar with the month's spend, the project
  color dots, the theme and the rail; the home screen with the three cards and recent conversations; the model,
  tools and response style pickers inside the composer and the `/deck`, `/memo`, `/planilha`, `/imagem`, `/genie` and
  `/python` shortcuts; the steps card of responses; the chart view selector with the Table tab (replacing "Ver
  dados"); os cartões de artefato; o painel dos estúdios, as ações rápidas na seleção do deck, as ações de IA e "Explicar
  fórmula" in the spreadsheet, and Share in the three studios; the defaults for new conversations and the read-aloud
  speed; the models table with the provider marks, the Brand, Assets and Charts tabs of the design system and the Access
  and policies page; and the project color. The header pickers, which no longer exist, were removed from the text.
- **Screenshots in the README.** The three READMEs (`README.md`, `README.pt-BR.md`, `README.es.md`) gain the
  "Screenshots" section with images in `docs/screenshots/` (home, conversation in light and dark theme, Slides Studio, Spreadsheet
  Studio and two 390 px frames), generated against the fixtures server, with no real data. The README passages on the
  usage ledger and tool steps follow the new interface.

### Fixed

- **The documentation i18n check passes again.** The glossary key `models.remove` no longer exists with the new models
  table (the remove button became the "Ativo" key); the glossary now cites `models.col.active`, and gains
  `shell.share`, `chart.view.table` and `sheetStudio.quick.explain`.
