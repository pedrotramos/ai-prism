### Added

- **Warning about external references when importing a design system kit.** When importing a `.zip` or folder, the
  Import report now lists, by host and type, the external content the kit keeps (Google Fonts `<link>` or
  `@import`, CDN fonts and images in `url()`, `<img src="https://…">`), explains that it is
  blocked to prevent data leakage and advises putting the files inside the `.zip`. The warning does not
  block the import and nothing that is stored changes. The user guide (en, pt-BR, es) gained the
  corresponding section. The cards' local scripts (file or inline) are also included: every http(s) URL in a text literal becomes an "outro" reference, once per host and file (there may be false positives; we prefer that to missing a loader). The inspector for already-imported templates does not show the list: the stored HTML has already lost the external
  `<link>` and `<script>`, so recomputing it would be incomplete.
