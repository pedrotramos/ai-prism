### Changed

- **The new interface works as a single app, at 1440 and at 390 px.** The home screen now shows the project
  picker, the centered message field and recent conversations; the top bar shows the project as a
  path, the artifact panel button and "Compartilhar". Sharing (in the deck and in the top bar) puts the
  conversation in a project and opens the members; a conversation that is already in a project goes straight to the members. Each
  project has a single color, derived from the id, on the home screen, in the sidebar and on the projects screens. At widths
  of 768 to 1100 px the deck panel gets a dimmed backdrop that closes on click and with Esc, returning focus.
  In Settings > Preferences the model and tools a new conversation starts with and the
  read-aloud speed appear. Every screen has a single page title (`h1`), and the accessibility test
  also covers projects, agents and costs.

### Fixed

- **The confirmed response style does not go back to "Padrão" when reopening the conversation.** After leaving a
  conversation and coming back, the app read the style from a list loaded at startup; now the style the server
  accepted is written to that list (a failed save does not change it).
- **Small touch targets:** the project name in the sidebar is at least 24 px tall, and the
  attach image button of the AI panel is 44 px on mobile.

### Changed

- **"Compartilhar" also in the document and spreadsheet studios.** The button already appeared in the deck; now it does the
  same thing in all three: a personal conversation opens the project choice and then the members, and a conversation that is
  already in a project goes straight to the members. If the project list is still loading, the click waits for it
  instead of leading to the Projects screen; if it fails, a notice appears and you stay in the conversation.
