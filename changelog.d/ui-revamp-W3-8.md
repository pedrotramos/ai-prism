### Fixed

- **Stable e2e tests on slow machines (CI).** Four tests depended on timing: the collapsed sidebar one
  now moves the pointer away from the rail before checking that the panel is collapsed; the tools one uses a stateful
  mocked policy (the tab rereads the policy after saving); the chart one waits for the bar colors to be painted;
  and the slide editor one repeats the reads while the iframe is replaced. No product code changes.
