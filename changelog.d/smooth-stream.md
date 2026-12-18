### Changed

- **The answer flows instead of arriving in bursts**: the text of a reply used to be painted whole on the next frame after each network chunk (a gateway that sends ~90 characters every ~220 ms showed the text growing on 7% of the frames, in jumps of up to 350 characters). It now goes through a pacer that reveals a little more on every frame, never trailing the network by more than 600 ms, on grapheme boundaries (no split emoji). A tool call, the blocks and the end of the turn show everything at once, Stop keeps what is on screen, a re-attach replays instantly and `prefers-reduced-motion` keeps the old chunk-by-chunk behaviour.

### Performance

- **Long answers no longer re-parse the whole markdown on every frame**: while an answer streams, its finished blocks (paragraphs, headings, code fences) are parsed once and only the block being written is parsed per frame. On a 47k-character stream the script time drops from 16 s to 3.6 s and the frames past 33 ms disappear.

### Fixed

- **Stop no longer abandons a turn that is still being admitted**: when Stop was clicked before the run id reached the tab and the lookups kept answering "no run", the tab dropped its connection and the server turn went on unwatched and uncancelled. The Stop now stays pending and the cancel goes out the moment the run is announced, for up to 30 s; after that, with no run ever announced, the Stop button and the thinking row go and a notice says the stop could not be confirmed (the answer may still appear when the chat is reopened). Only a legacy stream that produced frames and no run ends by dropping the connection. The server also sends a `replay_end` frame on a re-attach once the stored events are out, so a replay is never re-typed however long it takes.
