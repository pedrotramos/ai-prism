### Added

- **Agents tab** (`#/agents`): a single list with only the agents the person can use, from any origin. The origin
  badge (Studio, A2A, Unity Gateway) is the only difference between them. Filters All, Mine, Shared with
  me, Unity Gateway and A2A, search by name or description, and a details panel with "Usar no chat", which opens
  a new chat with the agent's `@` chip already in the message field. Unity Gateway and A2A show a clear empty
  state while there are no agents from those origins; an origin that did not respond is called out, without hiding the others.
  When the administrator turns agents off, the tab says so. Texts in Portuguese, English and Spanish.
- "Criar agente" opens the Agent Studio entry (`#/agents/new`), which for now says the Studio is not yet
  available in this version.

### Changed

- The sidebar's "Agentes" item is now always visible and opens the new tab. Scheduled agents (W4-4)
  move to `#/schedules`, with the "Agentes agendados" item, which still only appears when the feature
  is on; the page itself did not change.
