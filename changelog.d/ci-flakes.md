### Fixed

- **Three flaky CI tests became deterministic (tests only, no product change).** The E2E for the Settings button
  on mobile accepts the subpixel measurement (43,99999 px) of the 44 px target; the E2E for the auto sidebar pin
  moves the mouse to the button instead of `hover()` (the drawer it opens covered the target itself); and the
  scheduler's AC9 test uses a `$now` at the half hour, so that the next hourly fire never falls inside the 2 min
  lease, at any clock time.
