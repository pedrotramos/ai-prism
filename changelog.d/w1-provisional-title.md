### Added

- **A new conversation appears in the sidebar as soon as the first message is sent.** The conversation is created
  with a provisional title (the first ~40 characters of the prompt, cut at the end of a word, or the
  attachment names when there is no text) and the `meta` event delivers it to the client before the first token. The
  AI title renames the same entry in place; if generation fails, the provisional title (already saved) stays.
  Temporary conversations do not change.
