### Fixed

- **Deck logo: right variant on any background, and no broken image without a logo**: a design system whose logos were never curated now gets the colour lockup on a light slide and the white one on a dark slide (it used to always get the white one), and `data-ds-logo` in a design system with no logo is dropped instead of leaving an unresolved image for the review to flag.
