### Added

- **Slide checker: `text_too_small` and a geometry-only pass**: the checker now warns about flow text under 13 px (design-system chrome, chart text and hidden text are exempt), and `LintOptions.only` runs just the listed rules without loading axe, so the upcoming fit loop can measure cheaply.
