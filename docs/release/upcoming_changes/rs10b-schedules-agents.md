### Changed

- **Schedules and agents live under `server/domains/`**: `server/scheduler/` and the schedule files become `server/domains/schedules/`, and `server/agents/`, `server/agentFlow/` and the A2A files become `server/domains/agents/`, with their routes in each domain's `routes/`. Move only: no URL, route order or behavior changes. Local scripts that import these files by path need the new paths.
