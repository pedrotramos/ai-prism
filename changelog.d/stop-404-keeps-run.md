### Fixed

- Stop no longer drops a still-running answer when the chat lookup says the chat is not found or not accessible (404). Only an accessible chat that reports no run (204) counts toward letting go; a 404 shows a notice (pt, en, es) that access to the chat was lost, stops polling and keeps the stream attached.
