### Security

- **Scheduled agents now run as their owner, never as the app's service principal (C-09)**: the model, every tool, MCP call and Genie query of an unattended agent run use the owner's offline authorization (the one from **My schedules**, ADR-0026), so an agent can no longer read data its owner cannot. There is no service principal fallback and no switch to go back (`AGENTS_ENABLED` stays the kill switch). Claim, lease and outcome bookkeeping keep the scheduler identity. ADR-0031 supersedes ADR-0018 and removes the second exception of ADR-0022.

### Changed

- **Operator note, behaviour change on upgrade**: an agent that relied on data only the app's service principal could reach now fails with `sp_permission_denied` from the tool, and an agent whose owner never authorized (or whose authorization expired or was revoked) fails with `grant_required` and is switched off. The agent card shows "needs authorization" with the same **Authorize again** action as schedules (en, pt-BR, es); after authorizing, the owner enables the agent again. Token-endpoint outages (`grant_unavailable`) retry at the next slot. Grant the owner the data the agent needs, or have them authorize, before the upgrade.
- Migration `0065_agent_run_identity` adds `agent_runs.run_as` (`user` for new runs, `app_sp` for every historical run) and the audit row of a finished run carries `run_as`. The grant keep-alive also visits owners of enabled scheduled agents.
