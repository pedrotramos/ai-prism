### Added

- **Turn sources wired into the chat and saved with the message (C2, behind `CITATIONS`).** Each response with data now
  records the sources the tools actually used, derived only from structured data: the tables read by the SQL
  that Genie executed (with the "Abrir no Catalog Explorer" link built on the server from the workspace host), the Vector Search
  documents and pages, the web search results and the URL read by `web_fetch`, the Unity
  Catalog function and the external MCP tool name (never the result text). Python and image generation never become a source.
  The attachments of the last message enter the same way in `/api/chat`, `/continue`, `/regenerate` and agent runs.
  The server assigns `S1`, `S2`… per turn and tells the model through a line at the end of each result; the citation
  policy only goes into the prompt on turns with a possible source (after the tool policy), so a simple conversation
  spends no extra tokens. The `[[S1]]` markers become `{{cite:n}}` at the end of the turn, unknown ids are
  dropped and the numbered list is stored in `chat_messages.sources` (migration `0018_message_sources`, 64 KB limit).
  The stream gains the `source` event and the `blocks` event is now also sent when there are only sources. The history
  resent to the model removes `{{cite:…}}` and keeps only the text of the provisional values. `CITATIONS=off` turns off the policy,
  the sources line and the resolution; sources already stored are still returned. No visible change until the interface (C4).
