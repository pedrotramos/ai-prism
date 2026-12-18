### Changed

- **The answer flows instead of arriving in bursts**: the text of a reply used to be painted whole on the next frame after each network chunk (a gateway that sends ~90 characters every ~220 ms showed the text growing on 7% of the frames, in jumps of up to 350 characters). It now goes through a pacer that reveals a little more on every frame, never trailing the network by more than 600 ms, on grapheme boundaries (no split emoji). A tool call, the blocks and the end of the turn show everything at once, Stop keeps what is on screen, a re-attach replays instantly and `prefers-reduced-motion` keeps the old chunk-by-chunk behaviour.

### Performance

- **Long answers no longer re-parse the whole markdown on every frame**: while an answer streams, its finished blocks (paragraphs, headings, code fences) are parsed once and only the block being written is parsed per frame. On a 47k-character stream the script time drops from 16 s to 3.6 s and the frames past 33 ms disappear.
