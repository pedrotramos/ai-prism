### Added

- **Agents as chat tools**: the chat calls a Studio agent by tool call or by `@`. `@` in the message
  field lists the agents the person can run and inserts a chip (state, not text); the
  server offers the model, only in that turn, the tool of each mentioned agent (up to 8 per turn,
  mentioned first). The same tool is offered on the three turn paths (chat, continue and
  regenerate) and in unattended execution.
- `GET /api/agent-catalog` (`?source=`, `?q=`) returns the cards of the agents the caller can run,
  scoped in the app by owner and shares; `server/agents/sources.ts` is the source socket
  (Studio now; Unity and A2A plug into the same adapter).
- The call runs the agent with the caller's identity, the monotonic clock and the time left in the
  turn (`wallBudgetMs`); the result comes back marked as untrusted data, limited to 60,000 characters,
  and usage is recorded as `studio_agent` only during the call. Inside an agent run the
  `agents` group is never offered (depth 1). An approval request inside the call is refused.
- Organization policy: the `agents` group (and `agents.studio`, `agents.a2a`, `agents.unity`) turns
  agents as tools on and off; new card in Settings → Administration → Tools.
- `tool_choice`: with a single mention, the turn forces the tool on the first round if the model has the
  `toolChoice` flag in the catalog; without the flag, a system directive asks for the tool to be used.
- **Agents** section in the tool picker (off by default) and texts in pt, en and es.

- Global switch `agents_catalog_enabled`: when off, `GET /api/agent-catalog` answers `404 agents_disabled` and the source registry does not list, resolve or run agents (including old `agent:<key>` references from a turn started before the switch), on the three turn paths and in unattended execution.
- The `agents_catalog_enabled` switch fails closed: if reading the setting fails, the catalog and agent tools are turned off (same `agents_disabled` response), and the agent code's logs record only an error code and ids, never the exception text.
