### Added

- **Databricks agents (Model Serving) enter the agent catalog.** The agent endpoints that the user themself can see appear
  as cards and can be called in the chat with `@`, always with their identity (Databricks CAN QUERY permission applies;
  the app never uses its own credential). Without permission, the card disappears for 10 minutes for that user only. Unity
  Catalog Agent Services do not appear yet: Databricks offers no way to call them. The admin can turn the source off with
  `agents.unity` in the tool policy.
