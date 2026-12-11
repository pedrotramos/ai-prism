### Changed

- **New app shell: sidebar, top bar, history and notices.** The sidebar becomes 256 px wide, with the
  brand, "Nova conversa", search, shortcuts and conversations in time groups; each project gets a color dot
  derived from its id (eight tokens `--project-0` to `--project-7`, `lib/projectColor.ts`). In the footer, every user sees their
  own spend for the month (the same source as the cost meter, `/api/usage/summary`), their name, the light/dark theme button
  and settings. When collapsed, or with the window up to 1100 px, the bar becomes a 64 px rail; hovering or focusing the
  rail opens the full bar over the content (Esc closes), and up to 760 px it is a drawer. The top bar (54 px)
  no longer shows the model and tools selectors (they move to the composer), accepts a breadcrumb trail, an
  artifacts panel toggle and actions, and the cost meter becomes a badge with the conversation's spend that opens the same
  breakdown as before. Notices become an ink pill in the footer, with an optional action. The primary buttons in the
  history now use the ink (`--action`).
  The panel the sidebar opens when hovering the rail is invisible (no longer `inert`) while collapsed, and the
  voice overlay shows the brand and the model name of the active conversation.
  The monthly spend card in the sidebar now shows the error (with "Tentar de novo") and, if a value was already there, keeps it
  marked as stale; only the most recent response is applied, so a slow, old response does not overwrite the
  new total. The composer's tools icon is no longer a red image and uses the theme's text color, and the cost badge on mobile announces the active conversation's spend, as on desktop.
