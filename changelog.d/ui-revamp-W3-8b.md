### Fixed

- **Stable e2e tests on slow machines (CI), second round.** The docked slide panel test (1440 px) waits for the sidebar to collapse before clicking beside the panel (before, the click landed on a sidebar conversation and navigated), and all
  slide reads in the design editor go through a reader that tolerates the iframe being swapped. No product code changes.
