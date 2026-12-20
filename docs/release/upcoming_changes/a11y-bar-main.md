### Fixed

- **Accessibility one-off style bar is green again**: the regression bar in `client/e2e/a11y.spec.mjs` was red on main (50 inline style props and 56 arbitrary px/rem classes against 45 and 51). Runtime values now travel as CSS custom properties and a `max-w-measure` theme utility replaces `max-w-[62ch]`; the linux baseline (which had about 390 of slack) is re-recorded to the real audit, so the bar now fails in CI as it does locally.
- **Live slide frame sizing is part of the markup**: `LiveSlideFrame` declares its background, size and scale in a scoped `<style>` rule, and the background must be a well-formed colour (hex, an RGB or HSL function with the units the function allows, named colour or `var(--token)`); anything else falls back to the default.
