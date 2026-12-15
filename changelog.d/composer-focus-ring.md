### Fixed

- **The composer's focus ring is no longer cut by the chat**: scrolling a message with a sticky table header under the composer used to draw the header over the purple focus ring. The composer area now sits in its own stacking context above the scrolling chat, so the ring and the composer's menus always paint on top.
