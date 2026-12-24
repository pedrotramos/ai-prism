### Fixed

- **Spurious "reply is ready" / "task finished" toasts**: a reload (or coming back after hours) made the server replay up to 200 retained realtime events and each one toasted. Replayed events never toast now (`client/src/lib/userEvents.ts` marks frames before `ready` as replay).

### Changed

- **Completion notifications live in the sidebar bell**: finished chat turns and scheduled runs you have not opened are listed in Notificações with a link to their chat; opening the chat (by the link or any other way) marks them read. A live event for a chat that is not open also shows one brief toast, once per browser even with several tabs.
- **Toasts**: moved to the top-right, below the header controls, at most 3 stacked (reduced motion respected).
- Not covered: notifications for artifacts (no user event carries one yet).
