### Added

- **Streamed answers fade in**: the words the model has just written fade in (opacity plus a hair of blur, ~220 ms) on the live paragraph only, on top of the paced reveal, so a fast model (Haiku 5.5) no longer reads as bursts. Text already on screen never re-animates, code blocks are untouched, and a hidden tab shows the text at once. New preference "Smooth answer streaming" (Settings → Preferences, on by default); `prefers-reduced-motion` turns the fade and the pacing off too.
