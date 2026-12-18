// The chats whose turn the user left (bg-turns): the turn kept running on the server, and when it ends unseen the chat's row carries a dot (a red one
// when it did not finish). Read at mount, on each change of page, on focus and on the chat the user opens; while a left turn is still going the list
// is read every few seconds (the database is awake for it anyway). Opening a chat tells the server, so the dot clears everywhere.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getUnreadTurns, markTurnOpened } from '../api.ts'
import type { UnreadTurns } from '../api.ts'

/** how often a turn that was left is looked at while it runs (ms) */
export const TURN_UNREAD_POLL_MS = 3000

export function useTurnUnread(openChatId: string | number | null, view: string) {
  const [state, setState] = useState<UnreadTurns>({ unread: [], running: [] })
  const alive = useRef(true)
  // chats this tab just left mid-turn: their run is going even if the server has not been asked yet
  const [left, setLeft] = useState<string[]>([])
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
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

  const watching = state.running.length > 0 || left.length > 0
  useEffect(() => {
    if (!watching) return undefined
    const h = setInterval(() => void reload(), TURN_UNREAD_POLL_MS)
    return () => clearInterval(h)
  }, [watching, reload])
  // a left chat is no longer "just left" once the server reports its run (running or ended): the poll above takes over from the lists
  useEffect(() => {
    if (!left.length) return
    const known = new Set([...state.running, ...state.unread.map((u) => u.sessionId)])
    setLeft((l) => (l.some((x) => known.has(x)) ? l.filter((x) => !known.has(x)) : l))
  }, [state, left.length])

  // opening a chat: its mark clears here at once and on the server (also when its run is still going: the user is watching it again)
  useEffect(() => {
    if (open == null) return
    const wasLeft = left.includes(open)
    if (wasLeft) setLeft((l) => l.filter((x) => x !== open))
    const marked = wasLeft || state.unread.some((u) => u.sessionId === open) || state.running.includes(open)
    if (!marked) return
    setState((s) => ({ unread: s.unread.filter((u) => u.sessionId !== open), running: s.running.filter((x) => x !== open) }))
    void markTurnOpened(open).catch(() => void reload())
  }, [open, state, left, reload])

  const unread = useMemo(() => new Map(state.unread.map((u) => [u.sessionId, u.status] as const)), [state.unread])
  /** called when the user leaves a chat whose turn is still going */
  const leftChat = useCallback((id: string | number) => {
    setLeft((l) => (l.includes(String(id)) ? l : [...l, String(id)]))
  }, [])
  return { unread, reload, leftChat }
}
