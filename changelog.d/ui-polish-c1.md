### Added

- **Source-citation core (C1, no visible effect yet).** New pure modules: `shared/citations`
  (reading the `[[S1]]` and `[[?u1|valor]]` markers, ignoring code, and the persisted forms `{{cite:…}}` and
  `{{unc:…}}`) and `server/citations` (per-turn source registry with limits of 24 per turn and 10 per call,
  sources line for the model, a citation policy that only exists when a source is possible, resolution that discards
  unknown ids and removes canonical markers forged by the model, and extraction of the tables from a Genie SQL).
  Nothing is wired to the turn yet; the `CITATIONS=off` variable already turns the policy off.
