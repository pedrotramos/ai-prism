// The chats of scheduled runs the user has not opened. One read at mount, one at each change of page and one on focus (the database is awake for any
// request anyway, D52). Opening one of those chats tells the server, so the dot clears on the page, on the run and on the chat row.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { schedulesApi } from './schedulesApi.ts'
import { onCatchUp, onUserEvent } from './userEvents.ts'

export function useScheduleUnread(openChatId: string | number | null, view: string) {
  const [list, setList] = useState<string[]>([])
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const reload = useCallback(async () => {
    try {
      const ids = await schedulesApi.unread()
      if (alive.current) setList(ids)
    } catch {
      // the dots are a courtesy: no dot is the safe answer
    }
  }, [])
  useEffect(() => {
    void reload()
  }, [reload, view])
  useEffect(() => {
    const onFocus = () => void reload()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [reload])

  // F5: the server says a run finished (or the stream was away and is back): read the dots now, without waiting for a focus
  useEffect(() => {
    const go = () => void reload()
    const offs = [onUserEvent('schedule_run_finished', go), onUserEvent('agent_run_finished', go), onUserEvent('resync', go), onCatchUp(go)]
    return () => offs.forEach((off) => off())
  }, [reload])

  const open = openChatId == null ? null : String(openChatId)
  useEffect(() => {
    if (open == null || !list.includes(open)) return
    setList((l) => l.filter((x) => x !== open))
    void schedulesApi.opened(open).catch(() => void reload())
  }, [open, list, reload])

  const ids = useMemo(() => new Set(list), [list])
  return { ids, reload }
}
