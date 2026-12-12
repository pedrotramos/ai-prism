### Added

- **Product tour on first access.** The first time a person signs in, a tour of up to 7 steps
  highlights real elements of the screen (new chat, message field, model selector, artifacts, projects,
  share and the account menu), with a spotlight and a balloon. It works with the keyboard alone (arrows, Tab trapped in the
  balloon, Esc exits), has "Pular tour" on every step and skips a step whose element is not on screen
  (sidebar closed on mobile, no open chat to share). Leaving midway, skipping and finishing
  save the state on the server per user (`not_started`, `skipped`, `completed` and the step), so another
  browser or device does not repeat the tour. In Settings, Preferences, there are "Refazer tour"
  (starts immediately) and "Pular tour". Text in Portuguese, English and Spanish.
- **The tour warns when it cannot save the choice** (retries once and shows a notice). Each tab writes
  one choice at a time, in click order, and the server keeps the last write to arrive, without depending on the
  browser's clock: a slow "Refazer tour" does not undo a later "Pular tour", even with different
  clocks in two browsers.
- **`GET` and `PUT /api/tour`**: reads and writes the user's own tour state (with no row, reads
  `not_started`).

### Deploy notes

- **Migration `0034_user_tour`**: creates `ai_prism.user_tour` (one row per user, owner-only access
  via RLS). DDL only, idempotent. The `down` drops the table and the tour appears again for everyone
  on the next rollout.
