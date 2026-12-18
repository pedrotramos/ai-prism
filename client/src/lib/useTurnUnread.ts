// The chats whose turn the user left (bg-turns): the turn kept running on the server, and when it ends unseen the chat's row carries a dot (a red one
// when it did not finish). Read at mount, on each change of page, on focus and on the chat the user opens; while a left turn is still going the list
// is read every few seconds (the database is awake for it anyway). Opening a chat tells the server, so the dot clears everywhere.
//
// The same read is how this tab learns that a left turn ended: the stream was dropped when the user left, so nothing else says so. That moment is
// reported once per left turn through `onEnded` (the opt-in desktop alert), and never for a chat the user opened again (they are watching it).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getUnreadTurns, markTurnOpened } from '../api.ts'
import type { UnreadTurns } from '../api.ts'

/** how often a turn that was left is looked at while it runs (ms) */
export const TURN_UNREAD_POLL_MS = 3000
/** a left turn that never shows up as ended (stopped by an admin, a failed mark) stops being waited for after this long: above the server's turn ceiling (ms) */
export const TURN_AWAIT_MAX_MS = 15 * 60_000

interface Options {
  /** a left turn ended while the user was elsewhere; `chatId` is null only for a turn left before its chat had an id */
  onEnded?: (chatId: string | null, status: 'succeeded' | 'failed' | null) => void
}

export function useTurnUnread(openChatId: string | number | null, view: string, { onEnded }: Options = {}) {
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
  const [awaitingCount, setAwaitingCount] = useState(0)
  const sync = () => setAwaitingCount(awaiting.current.size)
  const onEndedRef = useRef(onEnded)
  onEndedRef.current = onEnded

  const reload = useCallback(async () => {
    try {
      const r = await getUnreadTurns()
      if (alive.current) setState({ unread: Array.isArray(r.unread) ? r.unread : [], running: Array.isArray(r.running) ? r.running : [] })
    } catch {
      // the dots are a courtesy: no dot is the safe answer
    }
  }, [])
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
      sync()
      void reload()
    }, TURN_UNREAD_POLL_MS)
    return () => clearInterval(h)
  }, [watching, reload])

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
  return { unread, reload, leftChat, endedChat }
}
