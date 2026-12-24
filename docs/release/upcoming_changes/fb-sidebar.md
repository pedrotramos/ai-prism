### Added

- **Sidebar stays in sync across tabs and devices**: pinning or unpinning, renaming or deleting a chat, moving a chat to a project, and creating, renaming or deleting a project now show up in your other open tabs and devices without a refresh, and without a notification. A new `sidebar_changed` user event (payload: the scope only, never titles) is published after each of these changes, through the same per-user stream as the run events (migration `0066_user_events_sidebar` widens the `user_events.kind` check).
- **Collapsible project chats**: each project in the sidebar has a chevron that folds its chats so only the project title remains. The state is remembered per project in the browser, works with the keyboard (`aria-expanded`) and is translated to pt-BR and es.

### Fixed

- **A new chat appears under "Today" at once**: the provisional entry of a new chat had no date, so the sidebar filed it under "Older" until the model answered. It is now stamped with the current time, and the sidebar regroups when the day changes.
