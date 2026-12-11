### Added

- **"Mostrar nível de confiança" preference.** In Settings → Preferences, each person decides whether the chat highlights
  provisional values (dotted underline) and shows the confidence block that explains them. It is on by default, saved
  to the account (table `user_preferences`, migration 0033, `GET`/`PUT /api/preferences`) and takes effect immediately, with no reload. The model
  still generates the data; only the display is controlled, including in shared conversations, which follow the preference of
  whoever is viewing.

### Fixed

- **Confidence box aligned.** Icon, title and little bars sit on the same line and the same vertical axis, also with a
  long title that wraps onto two lines (the `.prose-chat h4` and `p` rules were overriding the card's).
- **Confidence box title with a colon in every language.** In Portuguese and Spanish the title came out without the
  "Confiança {nível}." colon that English already had; it is now "Confiança: baixa." / "Confianza: baja." / "Confidence: low.",
  always in the interface language (like the popover).
