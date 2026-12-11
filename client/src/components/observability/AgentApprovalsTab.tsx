import AdminAgentSharesPanel from '../agents/AdminAgentSharesPanel.tsx'

// Agent approvals (item 28, O5): the queue of Studio agents whose owner asked to share them workspace- or account-wide. This is the ONLY
// place the queue is mounted (it left Settings ▸ Admin ▸ Agents). The center adds no rule of its own: approve, or reject and revoke with a
// reason of 1 to 500 characters, are the panel's calls to agents T4's routes; the owner's own request is refused by the database (own_request).
export default function AgentApprovalsTab({ onPendingCount }: { onPendingCount?: (n: number) => void }) {
  return <AdminAgentSharesPanel level={2} onPendingCount={onPendingCount} />
}
