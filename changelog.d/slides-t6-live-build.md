### Added

- **Slides built live, part by part**: each slide is generated in streaming and the studio shows the title and then the blocks as the model writes, instead of waiting for the whole slide. The server emits `deck_slide_delta` (append-only chunks, at most 10 per second per slide, passing through the same sanitizer as the final slide); the final `deck_slide` remains the source of truth. The studio follows the slide being built until the user navigates; after that it never steals focus. It applies to all three turn routes (chat, continue and regenerate) and to replay after reconnecting.

### Changed

- Slide calls now use gateway streaming and prompt caching; the usage kind in the ledger (`artifact` or `chat`) is preserved (`streamChat` now honors `usageKind`).
