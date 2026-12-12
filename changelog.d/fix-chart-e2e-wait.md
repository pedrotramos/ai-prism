### Fixed

- **Flaky chart e2e test** (`client/e2e/message.spec.mjs`, "the chart has a text alternative
  and a View data table"): Recharts remounts the bars on every frame of the entry animation, and reading
  the colors in two steps (locate, then read) sometimes hit already-detached nodes (color `""`), failing
  on `fills.length >= 2`. The read now happens in a single browser task and the test waits, with
  `expect.poll`, for the 2 series × 4 bars painted in 2 colors before checking that the brand red
  does not appear. Only the test changes; the component was already correct (0 remounts after the chart settles).
