### Fixed

- Voice mode no longer reads tool-call markers (`{{toolcall:…}}`, block placeholders, half-streamed markers) aloud or shows them in the caption; the spoken text and the caption are the same cleaned text, and "Listen to response" uses it too.
- "Listen to response" is now a play/stop toggle: while a message is read its button shows a stop icon ("Stop reading"), a second click stops it, only one message speaks at a time, and leaving the conversation stops the read.
