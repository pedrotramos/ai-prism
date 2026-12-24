import { useCallback, useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { iconBtn } from '../projects/ui.tsx'
import { notificationsApi } from './notificationsApi.ts'
import { describeNotification, unreadCount } from './notificationsLogic.ts'
import type { UserNotification } from './notificationsLogic.ts'
import type { ActivityItem } from '../../lib/eventNotifications.ts'

// The bell (agents-t8, D3): tells the creator that an administrator approved, rejected or revoked a broad share of their agent. Unread rows only, a
// count badge, and "mark as read" per row. It polls gently (and not while the tab is hidden), because nothing here is time critical. The admin's
// reason is another person's text: it is rendered as text. The panel is positioned against the footer row that holds the bell (the Sidebar makes it
// `relative`), so it is as wide as the sidebar drawer and never leaves it.

const POLL_MS = 120_000

interface BellProps {
  /** finished turns and scheduled runs the user has not opened (server state); each cites its chat */
  activity?: ActivityItem[]
  /** goes to the chat; opening it marks the notification read (the unread lists clear on open) */
  onOpenChat?: (chatId: string) => void
}

export default function NotificationBell({ activity = [], onOpenChat }: BellProps) {
  const t = useT()
  const uid = useId()
  const [rows, setRows] = useState<UserNotification[]>([])
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  const refresh = useCallback(async () => {
    try {
      setRows(await notificationsApi.unread())
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])
  useEffect(() => {
    void refresh()
    const tick = () => {
      if (!document.hidden) void refresh()
    }
    const iv = setInterval(tick, POLL_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(iv)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [refresh])
  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        trigger.current?.focus()
      }
    }
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open])

  const read = async (id: number) => {
    setRows((rs) => rs.filter((r) => r.id !== id)) // the list holds unread rows only
    try {
      await notificationsApi.markRead(id)
    } catch {
      void refresh() // it did not stick: it comes back
    }
  }
  const n = unreadCount(rows) + activity.length
  const openChat = (id: string) => {
    setOpen(false)
    onOpenChat?.(id)
  }

  return (
    <div ref={root} data-notification-bell>
      <button
        ref={trigger}
        type="button"
        className={`${iconBtn} relative`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? `${uid}-p` : undefined}
        aria-label={n > 0 ? t('notifications.bell.unread', { n }) : t('notifications.bell')}
        title={t('notifications.bell')}
        onClick={() => setOpen((v) => !v)}
        data-notification-trigger
      >
        <Icon.Bell size={18} />
        {n > 0 && (
          <span aria-hidden className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 grid place-items-center rounded-full bg-[var(--danger)] text-[var(--on-accent)] text-caption font-semibold leading-none" data-notification-badge>
            {n > 9 ? '9+' : n}
          </span>
        )}
      </button>
      {open && (
        <div id={`${uid}-p`} role="region" aria-label={t('notifications.title')} className="absolute bottom-full inset-x-0 mb-2 z-popover max-h-80 overflow-y-auto rounded-card border border-[var(--border)] bg-raised p-2 shadow-modal" data-notification-panel>
          <h2 className="px-2 py-1 text-label font-semibold text-[var(--text)]">{t('notifications.title')}</h2>
          {failed && (
            <p role="alert" className="px-2 py-1 text-label text-[var(--danger)]">
              {t('notifications.failed')}
            </p>
          )}
          {activity.length > 0 && (
            <ul className="space-y-1 mb-1" aria-label={t('notifications.activity')}>
              {activity.map((a) => (
                <li key={a.id} data-notification-activity data-chat-id={a.chatId}>
                  <button type="button" className="w-full text-start rounded-control bg-[var(--surface-2)] px-2 py-2 space-y-0.5 focus-visible:outline focus-visible:outline-2" onClick={() => openChat(a.chatId)}>
                    <span className="block text-label text-[var(--text)] break-words">{t(`notifications.activity.${a.kind}.${a.status}`)}</span>
                    <span className="block text-caption text-[var(--muted)] truncate">{a.title ?? t('notifications.activity.untitled')}</span>
                    <span className="block text-label font-semibold text-[var(--accent-text)]">{t('notifications.activity.open')}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {rows.length === 0 && activity.length === 0 && !failed ? (
            <p className="px-2 py-2 text-label text-[var(--muted)]">{t('notifications.empty')}</p>
          ) : rows.length === 0 ? null : (
            <ul className="space-y-1">
              {rows.map((r) => {
                const v = describeNotification(r)
                return (
                  <li key={r.id} className="rounded-control bg-[var(--surface-2)] px-2 py-2 space-y-1" data-notification-row>
                    <p className="text-label text-[var(--text)] break-words">{t(v.titleKey, { ...v.vars, ...(v.vars.scope ? { scope: t(v.vars.scope) } : {}) })}</p>
                    {v.reason && (
                      <p className="text-label text-[var(--muted)] whitespace-pre-wrap break-words" data-notification-reason>
                        {t('notifications.reason', { reason: v.reason })}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-3">
                      {v.href && (
                        <a href={v.href} className="text-label font-semibold text-[var(--accent-text)] underline min-h-6" onClick={() => void read(r.id)}>
                          {t('notifications.open')}
                        </a>
                      )}
                      <button type="button" className="text-label font-semibold text-[var(--accent-text)] underline min-h-6" onClick={() => void read(r.id)} data-notification-read>
                        {t('notifications.markRead')}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
