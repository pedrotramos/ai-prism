// The chats whose turn the user left (bg-turns): the turn kept running on the server, and when it ends unseen the chat's row carries a dot (a red one
// when it did not finish). Read at mount, on each change of page, on focus and on the chat the user opens; while a left turn is still going the list
// is read every few seconds (the database is awake for it anyway). Opening a chat tells the server, so the dot clears everywhere.
//
// The same read is how this tab learns that a left turn ended: the stream was dropped when the user left, so nothing else says so. That moment is
// reported once per left turn through `onEnded` (the opt-in desktop alert), and never for a chat the user opened again (they are watching it).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { onCatchUp, onUserEvent } from './userEvents.ts'
import { getUnreadTurns, markTurnOpened } from '../api.ts'
import type { UnreadTurns } from '../api.ts'
import type { Session } from '../app/hooks/useSessions.ts'

/** how often a turn that was left is looked at while it runs (ms) */
export const TURN_UNREAD_POLL_MS = 3000
/** a left turn that never shows up as ended (stopped by an admin, a failed mark) stops being waited for after this long: above the server's turn ceiling (ms) */
export const TURN_AWAIT_MAX_MS = 15 * 60_000

/** The sidebar row a new chat gets (what the server's `meta` frame would have created), known to the client from the first message. */
export type NewChatRow = Pick<Session, 'title' | 'model' | 'system_prompt' | 'enabled_tools' | 'ephemeral' | 'project_id'>

interface Options {
  /** a left turn ended while the user was elsewhere; `chatId` is null only for a turn left before its chat had an id */
  onEnded?: (chatId: string | null, status: 'succeeded' | 'failed' | null) => void
  /** the ids of the chats the sidebar lists: an id the unread list reports that is not among them (and is newer than all of them) is a new chat left before its `meta` */
  knownIds?: ReadonlySet<string>
  /** a new chat left before the server announced it was recognised: put its row in the sidebar */
  onAdopt?: (chatId: string, row: NewChatRow) => void
}

/** Ids are bigints in strings; a value that is not one never counts as newer. */
const idNewerThan = (id: string, known: ReadonlySet<string>): boolean => {
  if (!/^\d{1,18}$/.test(id)) return false
  let max = -1n
  for (const k of known) if (/^\d{1,18}$/.test(k) && BigInt(k) > max) max = BigInt(k)
  return BigInt(id) > max
}

export function useTurnUnread(openChatId: string | number | null, view: string, { onEnded, knownIds, onAdopt }: Options = {}) {
  const [state, setState] = useState<UnreadTurns>({ unread: [], running: [] })
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // the chats this tab left mid-turn whose end has not been reported yet (id → when it was left); the size drives the poll below
  const awaiting = useRef(new Map<string, number>())
  // new chats left before the server told this tab their id (the stream was let go at the run frame, and the `meta` behind it with it): they are
  // recognised by the unread list, which reports the chat; the row they get is the one the first message gave them
  const pendingNew = useRef<{ row: NewChatRow; at: number }[]>([])
  const [awaitingCount, setAwaitingCount] = useState(0)
  const sync = () => setAwaitingCount(awaiting.current.size + pendingNew.current.length)
  const onEndedRef = useRef(onEnded)
  onEndedRef.current = onEnded
  const onAdoptRef = useRef(onAdopt)
  onAdoptRef.current = onAdopt
  const knownRef = useRef(knownIds)
  knownRef.current = knownIds

  const reload = useCallback(async () => {
    try {
      const r = await getUnreadTurns()
      if (alive.current) setState({ unread: Array.isArray(r.unread) ? r.unread : [], running: Array.isArray(r.running) ? r.running : [] })
    } catch {
      // the dots are a courtesy: no dot is the safe answer
    }
  }, [])
  // F5: another tab's backgrounded turn ended (or the stream was away and is back): read the dots now
  useEffect(() => {
    const go = () => void reload()
    const offs = [onUserEvent('turn_finished', go), onUserEvent('resync', go), onCatchUp(go)]
    return () => offs.forEach((off) => off())
  }, [reload])
  const open = openChatId == null ? null : String(openChatId)
  useEffect(() => {
    void reload()
  }, [reload, view, open])
  useEffect(() => {
    const onFocus = () => void reload()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [reload])

  const watching = state.running.length > 0 || awaitingCount > 0
  useEffect(() => {
    if (!watching) return undefined
    const h = setInterval(() => {
      const now = Date.now()
      for (const [id, at] of awaiting.current) if (now - at > TURN_AWAIT_MAX_MS) awaiting.current.delete(id)
      pendingNew.current = pendingNew.current.filter((p) => now - p.at <= TURN_AWAIT_MAX_MS)
      sync()
      void reload()
    }, TURN_UNREAD_POLL_MS)
    return () => clearInterval(h)
  }, [watching, reload])

  // a new chat that was left before its id was known shows up in the unread list: its row goes into the sidebar and it is waited for like any left chat.
  // Declared before the end-of-turn effect below, so a chat that already ended is reported in the same pass.
  useEffect(() => {
    if (!pendingNew.current.length) return
    const known = knownRef.current ?? new Set<string>()
    const fresh = [...new Set([...state.running, ...state.unread.map((u) => u.sessionId)])]
      .filter((id) => !known.has(id) && idNewerThan(id, known))
      .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
    for (const id of fresh) {
      const p = pendingNew.current.shift()
      if (!p) break
      awaiting.current.set(id, Date.now())
      onAdoptRef.current?.(id, p.row)
    }
    sync()
  }, [state, knownIds])

  // a left turn that now shows as ended: report it once
  useEffect(() => {
    if (!awaiting.current.size) return
    for (const u of state.unread) {
      if (!awaiting.current.delete(u.sessionId)) continue
      onEndedRef.current?.(u.sessionId, u.status)
    }
    sync()
  }, [state.unread])

  // opening a chat: it is watched again (its end is the watching path's), its mark clears here at once and on the server (also when its run is still going)
  useEffect(() => {
    if (open == null) return
    const wasLeft = awaiting.current.delete(open)
    if (wasLeft) sync()
    const marked = wasLeft || state.unread.some((u) => u.sessionId === open) || state.running.includes(open)
    if (!marked) return
    setState((s) => ({ unread: s.unread.filter((u) => u.sessionId !== open), running: s.running.filter((x) => x !== open) }))
    void markTurnOpened(open).catch(() => void reload())
  }, [open, state, reload])

  const unread = useMemo(() => new Map(state.unread.map((u) => [u.sessionId, u.status] as const)), [state.unread])
  /** called when the user leaves a chat whose turn is still going */
  const leftChat = useCallback((id: string | number) => {
    awaiting.current.set(String(id), Date.now())
    sync()
  }, [])
  /** called when the user leaves a NEW chat before its id is known: `row` is what its sidebar entry will be (null for a temporary chat, which is not listed) */
  const leftNewChat = useCallback(
    (row: NewChatRow | null) => {
      if (row) pendingNew.current.push({ row, at: Date.now() })
      sync()
      void reload()
    },
    [reload]
  )
  /** this tab saw the left turn end on its own stream: reported once, whichever of the stream and the unread list says so first */
  const endedChat = useCallback(
    (id: string | number | null) => {
      if (id != null && !awaiting.current.delete(String(id))) return // opened again, or already reported
      if (id != null) sync()
      onEndedRef.current?.(id == null ? null : String(id), null)
      void reload()
    },
    [reload]
  )
  return { unread, reload, leftChat, leftNewChat, endedChat }
}
