// Pure rules of the bell (agents-t8). A notification is ids and, for a rejection or a revocation, the admin's reason: it carries no chat content.
// Everything here returns plain data; the component renders the reason as text and resolves the keys.

export interface UserNotification {
  id: number
  kind: string
  payload: Record<string, unknown>
  createdAt: number | string
  readAt: number | string | null
}
export interface NotificationView {
  titleKey: string
  vars: Record<string, string>
  reason: string | null
  href: string | null
}

const SHARE_KINDS: Record<string, string> = {
  'agent.share.approved': 'notifications.agentShare.approved',
  'agent.share.rejected': 'notifications.agentShare.rejected',
  'agent.share.revoked': 'notifications.agentShare.revoked',
}
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)

export function describeNotification(n: UserNotification): NotificationView {
  const p = typeof n.payload === 'object' && n.payload !== null ? n.payload : {}
  // an administrator revoked a link or recipient share of the reader's (item 28): the reason is the admin's text; there is nothing to open
  if (n.kind === 'share.revoked') return { titleKey: 'notifications.share.revoked', vars: {}, reason: typeof p.reason === 'string' && p.reason ? p.reason : null, href: null }
  const titleKey = SHARE_KINDS[n.kind]
  if (!titleKey) return { titleKey: 'notifications.generic', vars: {}, reason: null, href: null }
  const agent = posInt(p.agentId)
  // the name the server wrote when it decided (plain text, capped here as well); rows from before it have none and say the id
  const name = typeof p.agentName === 'string' ? p.agentName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) : ''
  const version = posInt(p.version)
  const scope = p.scope === 'account' ? 'account' : 'workspace'
  return {
    titleKey: name ? `${titleKey}Named` : titleKey,
    vars: { ...(name ? { name } : {}), id: agent ? String(agent) : '?', version: version ? String(version) : '?', scope: `notifications.scope.${scope}` },
    reason: typeof p.reason === 'string' && p.reason ? p.reason : null,
    href: agent ? `#/agents/studio/${agent}` : null,
  }
}

export const unreadCount = (rows: Pick<UserNotification, 'readAt'>[]) => rows.filter((r) => !r.readAt).length

export function markedRead<T extends Pick<UserNotification, 'id' | 'readAt'>>(rows: T[], id: number, at: number): T[] {
  return rows.map((r) => (r.id === id && !r.readAt ? { ...r, readAt: at } : r))
}
