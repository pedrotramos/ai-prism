### Added

- **Agents documentation and ADRs 0020 to 0025 (agents, T13).** `docs/agents.md` (and the Portuguese and Spanish versions)
  was rewritten to match what was delivered: the unified catalog with its three origins (Studio, A2A and Unity Gateway) and the origin
  badge, the Agent Studio (immutable versions, run panel, approval nodes), sharing by role and by
  request approved by an administrator (no self-approval), A2A agents with the three credential strategies
  (`databricks-obo`, `oauth2-user`, `app-credential`) and the setup steps, including the secret's `GRANT` in Unity
  Catalog, Unity Gateway agents and the move of scheduled agents to `#/schedules`. The ADRs record the single
  catalog, versioned graphs shared by role, runs that act as whoever starts them, A2A credentials (D112 and
  the `oauth2-user` renewal rules), Unity agents and the single run clock. `CONTRIBUTORS.md` credits the
  ideas of jcsn13.
