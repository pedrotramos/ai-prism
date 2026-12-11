### Fixed

- **Accessibility, cost and cache adjustments before 2.0.0.** The composer's tools popover now limits its height
  to the space above the button and opens downward when there is no room, so keyboard focus never leaves the screen in
  short windows. When opening a studio (presentation, spreadsheet or document) by keyboard, focus goes to the studio panel and,
  on closing, returns to the card that opened it. All `placeholder`s now use the `--faint` color (minimum 4,5:1 contrast in
  both themes). The cost text uses a single term in all three languages, "estimativa a preço de lista", and says that negotiated
  discounts are not included. Hashed files in `/assets` now go out with `Cache-Control: public,
  max-age=31536000, immutable`, and `index.html` with `no-cache`.
