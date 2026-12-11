### Changed

- **Chat titles without emoji, more professional** (`server/llm.ts`, `server/turn.ts`). The auxiliary model (Haiku 5.5)
  now gets the instruction to generate a concise, specific title of 3 to 6 words, in the conversation's language, in
  sentence case, with no emoji, quotes or trailing period. The output goes through a server-side sanitizer (`sanitizeTitle`) that
  removes emoji/pictograms (including keycaps), quotes (Latin and CJK), trailing punctuation and extra spaces, and uses the start of the prompt when nothing is left or the result has no letters. The
  provisional and fallback titles also no longer have emoji ("Nova conversa"). Titles already stored are not migrated.
