### Changed

- **Sidebar: a "Fixar barra lateral" button in both states.** In the mode that hides and shows on hover there is
  now a clear control to pin it expanded again; the same button (with a hint and `aria-pressed`) appears on the
  pinned bar and on the hover-revealed bar, works by keyboard and the choice is still saved.
- **Settings: the Admin section no longer repeats the "Admin" badge.** Only the section title remains, with the shield icon.
- **Chat header without the monthly cost badge.** The month's spend stays in the sidebar; `/cost` opens a panel with the
  month's spend, the conversation's spend by type (responses, images...) and the notices for estimated price or no price configured.

### Fixed

- **The composer's tools, style and model menus are no longer cut off at the top.** On the new chat screen
  (composer in the middle of the page) they subtract the header height, flip downward when there is no room above and
  limit their height; on mobile the sheet respects the screen height.

- **`/cost` does not reopen another conversation's panel.** If the `/cost` response arrives after switching conversations, it is
  discarded: the panel (and the error notice) only appear in the conversation that made the request.
