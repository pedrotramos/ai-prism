### Changed

- **New visual identity: indigo accent, ink primary buttons and IBM Plex.** The token layer
  (`client/src/styles/tokens.css`) swaps the red palette for indigo in both themes, with the new roles `--raised`,
  `--action`/`--on-action`, `--code-bg`, `--chart-neg` and the `--spectrum` gradient, the seven-step text scale (minimum
  12 px, with `reading` 15.5/26) and the radii and motion timings of the new design. The role names do not change, so
  no component changes. Four colors of the design were darkened to reach AA contrast (`--faint` in both themes,
  `--warning` and `--success` in light). The font becomes IBM Plex Sans, Serif and Mono, bundled with the app
  (`@fontsource` packages): there is no longer any call to Google Fonts. The prism mark and the favicon were redesigned. The default
  theme now follows the system (`system`); people who already chose light or dark keep their choice. A new test
  (`dsIsolation.test.ts`) guarantees that slides, documents, spreadsheets and design system previews do not read app
  tokens.
