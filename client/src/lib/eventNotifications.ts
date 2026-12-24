// What a finished-run user event means to the person (F5 + the bell). Pure rules; the Shell wires them.
//  - history never toasts: a frame the server replays on connect (a reload, a reopen after hours away) is not news. Whatever is still unread is in the bell,
//    which is built from the server's own unread lists (/api/turns/unread, /api/schedules/unread), so it is right on a fresh load and on every device.
//  - a live event for a chat she is not looking at puts a row in the bell (the lists reload) and may say so once, briefly (a toast), once per browser.
import type { UserEvent } from './userEvents.ts'

type ActivityKind = 'turn' | 'schedule' | 'agent'
export interface EventNotice {
  kind: ActivityKind
  status: 'succeeded' | 'failed'
  sessionId: string | null
  titleKey: string
}

const KEYS: Record<ActivityKind, { done: string; failed: string }> = {
  turn: { done: 'shell.eventTurnDone', failed: 'shell.eventTurnFailed' },
  schedule: { done: 'shell.eventScheduleDone', failed: 'shell.eventScheduleFailed' },
  agent: { done: 'shell.eventAgentDone', failed: 'shell.eventAgentFailed' },
}
const KIND: Record<string, ActivityKind> = { turn_finished: 'turn', schedule_run_finished: 'schedule', agent_run_finished: 'agent' }

/** The toast a LIVE finished-run event earns, or null: a replayed event, the chat that is open, a cancelled run and control frames earn none. */
export function eventNotice(e: UserEvent, { replay, openId }: { replay: boolean; openId: string | null }): EventNotice | null {
  const kind = KIND[e.type]
  if (replay || !kind || !('status' in e)) return null
  if (e.status !== 'succeeded' && e.status !== 'failed') return null
  const sessionId = 'sessionId' in e && e.sessionId != null ? String(e.sessionId) : null
  if (sessionId !== null && sessionId === openId) return null // she is looking at it
  return { kind, status: e.status, sessionId, titleKey: e.status === 'succeeded' ? KEYS[kind].done : KEYS[kind].failed }
}

const CLAIM_KEY = 'aip.events.toasted'
const CLAIM_WINDOW_MS = 30_000
interface KV {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
}
/** The sync read/compare/write (the fallback where Web Locks is missing). Two tabs of one browser see the same event: the first to claim its seq toasts, the others stay quiet (the bell is server state, so it never doubles). */
export function claimToast(seq: number, storage: KV | null = typeof localStorage !== 'undefined' ? localStorage : null, now: number = Date.now()): boolean {
  if (!storage) return true
  try {
    const raw = storage.getItem(CLAIM_KEY)
    if (raw) {
      const c = JSON.parse(raw) as { seq?: unknown; at?: unknown }
      if (typeof c.seq === 'number' && typeof c.at === 'number' && c.seq >= seq && now - c.at < CLAIM_WINDOW_MS) return false
    }
    storage.setItem(CLAIM_KEY, JSON.stringify({ seq, at: now }))
  } catch {
    // no storage (private mode): this tab speaks for itself
  }
  return true
}

export interface ActivityItem {
  id: string
  chatId: string
  kind: 'turn' | 'schedule'
  status: 'succeeded' | 'failed'
  title: string | null
}
/** The bell's completion rows: chats whose turn or scheduled run ended unseen. The open chat is read (it is being looked at), so it is not listed. */
export function activityNotifications({ turnUnread, scheduleIds, openId, titleOf }: { turnUnread: ReadonlyMap<string, 'succeeded' | 'failed'>; scheduleIds: ReadonlySet<string>; openId: string | null; titleOf: (chatId: string) => string | null }): ActivityItem[] {
  const out: ActivityItem[] = []
  const seen = new Set<string>()
  for (const [chatId, status] of turnUnread) {
    if (chatId === openId || seen.has(chatId)) continue
    seen.add(chatId)
    out.push({ id: `turn:${chatId}`, chatId, kind: 'turn', status, title: titleOf(chatId) })
  }
  for (const chatId of scheduleIds) {
    if (chatId === openId || seen.has(chatId)) continue
    seen.add(chatId)
    out.push({ id: `schedule:${chatId}`, chatId, kind: 'schedule', status: 'succeeded', title: titleOf(chatId) })
  }
  return out
}

const LOCK_NAME = 'aip-events-toast-claim'
interface LockManagerLike {
  request<T>(name: string, cb: () => T | Promise<T>): Promise<T>
}
/**
 * The atomic claim: the read/compare/write runs inside an exclusive Web Lock, which the browser arbitrates across every tab of the origin, so two tabs
 * delivering the same event at once can never both win. Where `navigator.locks` is missing (or refuses) the sync claim above is the fallback.
 */
export async function claimToastAtomic(seq: number, { locks = typeof navigator !== 'undefined' ? ((navigator as { locks?: LockManagerLike }).locks ?? null) : null, storage, now }: { locks?: LockManagerLike | null; storage?: KV | null; now?: number } = {}): Promise<boolean> {
  const claim = () => claimToast(seq, storage, now)
  if (!locks) return claim()
  try {
    return await locks.request(LOCK_NAME, claim)
  } catch {
    return claim()
  }
}
