import type { UserNotification } from './notificationsLogic.ts'

// GET /api/notifications?unread=1 and POST /api/notifications/:id/read (server/routes/notifications.ts). Both are the caller's own rows.
export const notificationsApi = {
  async unread(signal?: AbortSignal): Promise<UserNotification[]> {
    const r = await fetch('/api/notifications?unread=1', { signal })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = (await r.json()) as { notifications?: UserNotification[] }
    return Array.isArray(j.notifications) ? j.notifications : []
  },
  async markRead(id: number): Promise<void> {
    const r = await fetch(`/api/notifications/${encodeURIComponent(String(id))}/read`, { method: 'POST' })
    if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`) // 404: it is gone or was never hers, so nothing is left to mark
  },
}
