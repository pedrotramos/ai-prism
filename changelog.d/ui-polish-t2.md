### Added

- **Choosing brand logos among the files uploaded to the design system.** In the design system's assets tab, whoever can
  edit it (the owner, or an admin on a global design system) marks any uploaded icon or image as a logo, sets the
  variant of each (color, white/light or black/dark) and an optional label, and unmarks it whenever they want. Several logos
  can be marked. Deck generation and the `data-ds-logo` reference use the marked logos and pick the variant that
  contrasts with the slide background; the importer's guess becomes only the initial suggestion. Old design systems, with no
  marks, keep using the logo they already had (migration `0017_ds_logo_marks`, column `deck_templates.logo_marks`,
  no backfill). The new route is `PATCH /api/deck-templates/:id/logos`, with the same edit rule as the design system's
  `PATCH`.
