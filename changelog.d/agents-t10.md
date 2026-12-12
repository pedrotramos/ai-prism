### Added

- **A2A client: external agents in the catalog and in chat (agents, T10).** An administrator registers an A2A 1.0 agent by its card
  URL in Settings → Agents (`/api/admin/agent-catalog`: register, verify, turn on and off, remove; all audited as
  `agent_catalog.*`). The card is read **without any credential**, only from its own host and without following redirects; the registration
  starts turned off. The agent is attached to chat as an `agent` tool: streaming (SSE) response or `SendMessage` with task
  polling, `CancelTask` on stop, and the conversation's `contextId` stored per chat and agent. The Databricks token only goes to hosts of this workspace; an agent on another host uses an app credential: the registration stores only the
  reference to a Unity Catalog secret (`catalogo.esquema.segredo`), which the app's service principal reads at call time
  (short in-memory cache, `A2A_SECRET_TTL_MS`, default 5 minutes; never stored or displayed). Access is controlled in Unity
  Catalog: the card shows the `GRANT` to run when the app cannot read the secret. The agent shows the "Executa como o
  app" badge. The administration card is in Settings → Tools, independent of the scheduled agents feature. The returned text is limited to 20,000 characters and marked as
  external and untrusted; the logs carry only a code. Text in Portuguese, English and Spanish.

### Security

- **The A2A client's loopback http transport cannot be turned on in production (agents, T10).** `A2A_ALLOW_INSECURE_LOCAL=1` only applies
  outside `NODE_ENV=production` and outside the Apps runtime; and an Agent Card with more than 16 interfaces is rejected whole, instead of
  validating only the first ones.

- **Task and context ids from the remote agent are treated as opaque identifiers (agents, T10).** An id outside the safe
  format (up to 128 characters of `A-Za-z0-9._:~-`) or that carries the app's credential, or something shaped like a token, is discarded:
  it is never stored or returned. The `GRANT` shown to the administrator now quotes identifiers with backticks, so catalogs and
  schemas with a hyphen produce a valid command.

- **Every identifier the remote agent returns goes through a single filter (agents, T10).** Task and context ids are accepted
  through only one entry point: if an id is unsafe (format, length, the credential or something shaped like a token), both ids are
  discarded for the rest of the call, including on stop (Stop) and in the `CancelTask` body, and the stored conversation for that chat and
  agent is erased, so the next message starts from scratch instead of reusing an old context.
