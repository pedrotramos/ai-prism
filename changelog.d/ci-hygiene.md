### Fixed

- **The `lakebase-branch.yml` workflow no longer shows up as failed in 0 s on every push.** The job's `env` used the
  `runner` context, which only exists from the steps onward; GitHub rejected the whole file. The evidence
  directory is now set in a step. What the workflow does when it actually runs does not change.
