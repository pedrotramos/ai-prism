### Added

- **Genie receives the chat context when its conversation starts.** When a person's first use of Genie (or of
  Genie One), in a space, in a chat that has already used Genie, opens a new conversation, the question goes
  with a short context (up to 1.200 characters, total message up to 2.000, the question always whole and last).
  The context comes only from what the person can see: their own requests and the visible text of the replies; never the
  result or arguments of tools, chart candidates, source rows, reasoning, attachments or other
  members' requests. A compaction summary is only reused if it was made without payloads and without other
  members' requests; otherwise, a call to the fast auxiliary model (metered in the meter as `genie_seed`,
  with the asker's token) writes the context. The text sent is kept in the tool call
  (`arguments.contextSeed`). If Genie rejects the question with context, it is resent once without it; if the auxiliary
  model fails, the plain question goes. It is sent once per (chat, space, person), on the three turn
  paths. `GENIE_CONTEXT_SEED=off` turns the feature off.
- **The first call reserves the conversation in the database, with a token, before the call to the auxiliary model.** Two
  app instances never send the context twice: a reservation can only be taken over after the maximum time of a
  Genie query (5 min) plus a 1 min margin, only the token holder writes the conversation (the call that lost the
  reservation answers without context and does not replace the winner's conversation; its Genie conversation is not kept) and,
  if the database fails to reserve or read, no summary is sent and the plain question goes ahead. A terminal failure of
  Genie One is now an error (not a result); the question is only resent without the context when Genie returns the
  structured size or context error type, never by text.
- Final round: the reservation is renewed before each Genie query (the one with context and the reservation one without context), so
  each has the full time limit; only the structured size or context error type resends the question (a bare 4xx,
  such as a 403, is an ordinary error, asked once); and a reservation without a token no longer exists: only the token holder fills it.
