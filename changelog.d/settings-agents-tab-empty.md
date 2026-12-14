### Fixed

- **Settings > Admin > Agents is no longer an empty panel**: with scheduled agents off, the tab rendered nothing. It now shows the Studio queue of agents waiting for an admin to approve a workspace-wide or account-wide share (approve or reject inline), and says "No agents are waiting for approval." when the queue is empty. The scheduled-agents panel stays behind its flag (`client/src/components/SettingsModal.tsx`, `client/src/components/agents/AdminAgentSharesPanel.tsx`).
