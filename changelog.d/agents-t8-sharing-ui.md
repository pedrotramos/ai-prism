### Added

- **Agent sharing in the Studio.** The agent's creator shares it with people and groups as editor or user, requests sharing with the whole workspace or the whole account (an administrator approves or rejects with a reason) and can withdraw the request or stop sharing what was already approved. A user member reads the published version and duplicates it.
- **Queue of broad shares in Settings → Admin → Agents**, with the connectors and the read-only definition of the version; approving sends the hash of the reviewed version. The bell in the sidebar notifies the agent's creator of the decision, with the reason and the agent's name.
- `PUT /api/studio-agents/:id/members` points out each refused row (`errors: [{ index, kind, principal, code }]`), and the dialog marks the row; what the person changes while the save is in progress is no longer overwritten by the response.

### Changed

- The Agents tab in Settings now always appears for administrators (it is where the queue lives); the scheduled agents panel inside it still shows only with the feature on.

### Deploy notes

- Migration `0051_agent_share_notification_name`: recreates `aip_admin_decide_agent_share` to write `agentName` into the decision notification (idempotent, with `.down`). Old notifications remain without a name and the bell shows the id.
