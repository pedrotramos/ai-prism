### Added

- **The answer comes back after reloading the page (item 27).** The turn now runs on the server, and
  the client follows it: when opening (or reloading) a chat with a turn in progress, the answer
  reappears from the start, with no duplicated text, and finishes normally. A dropped connection
  (network, background tab) reconnects on its own at `GET /api/turns/:id/events?after=<último seq>`,
  and returning to the tab (`visibilitychange`) reconnects too. The stop button calls
  `POST /api/turns/:id/cancel` and the partial text is saved. A turn interrupted by the server shows
  the "interrompida" notice with **Continue**. Texts in pt, en and es.

### Changed

- **The database keep-alive stops when the user is idle (D52).** The visible tab stops calling
  `GET /api/keepalive` after 10 minutes without input (click, key, scroll, touch), so Lakebase can
  suspend with a forgotten tab left open; the first input after that calls it again right away.

- **The keep-alive ping no longer starts maintenance (D52).** `GET /api/keepalive` no longer triggers
  the lazy maintenance (`touchMaintenance()` in `server/middleware/auth.ts`): the app never wakes
  the database just for cleanup. Any other authenticated request still triggers it.
