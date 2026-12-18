// The chats of scheduled runs the user has not opened. One read at mount, one at each change of page and one on focus (the database is awake for any
// request anyway, D52), plus the live refresh (scheduleRefresh.ts): around each active schedule's next_run_at the same read is repeated until that run
// shows as ended, so a tab that stays open and focused sees the dots, the card and the history change with no navigation. Opening one of those chats
// tells the server, so the dot clears on the page, on the run and on the chat row.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ScheduleApiError, schedulesApi } from './schedulesApi.ts'
import type { ScheduleItem } from './schedulesApi.ts'
import { createScheduleWatcher } from './scheduleRefresh.ts'
import type { WatcherRead } from './scheduleRefresh.ts'

interface Options {
  /** a due run was seen as ended (by a live look or by any read): its schedule, with the chat of that run */
  onRunEnded?: (s: ScheduleItem) => void
}

export function useScheduleUnread(openChatId: string | number | null, view: string, { onRunEnded }: Options = {}) {
  const [list, setList] = useState<string[]>([])
  const [schedules, setSchedules] = useState<ScheduleItem[] | null>(null)
  /** bumped by each live look: the schedules page takes the new list, and reads the open history again */
  const [version, setVersion] = useState(0)
  const alive = useRef(true)
  const watcher = useRef<ReturnType<typeof createScheduleWatcher> | null>(null)
  const listOff = useRef(false) // the schedules list answered "feature off": it is not asked again
  const onEndedRef = useRef(onRunEnded)
  onEndedRef.current = onRunEnded

  // one look: the unread list and (while the feature answers) the schedules, whose next_run_at says when to look again
  const read = useCallback(async (): Promise<WatcherRead> => {
    const [unread, sch] = await Promise.all([
      schedulesApi.unread(),
      listOff.current
        ? Promise.resolve(null)
        : schedulesApi.list().catch((e) => {
            if (e instanceof ScheduleApiError && e.status === 404) listOff.current = true
            return null
          }),
    ])
    return { unread, schedules: sch ?? [] }
  }, [])

  useEffect(() => {
    alive.current = true
    const w = createScheduleWatcher({
      read,
      hidden: () => document.hidden,
      onTick: (r, ended) => {
        if (!alive.current) return
        setList(r.unread)
        setSchedules(r.schedules)
        setVersion((v) => v + 1)
        for (const s of ended) onEndedRef.current?.(s)
      },
    })
    watcher.current = w
    const onVisible = () => w.visibilityChanged()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive.current = false
      document.removeEventListener('visibilitychange', onVisible)
      w.stop()
      watcher.current = null
    }
  }, [read])

  const reload = useCallback(async () => {
    try {
      const r = await read()
      if (!alive.current) return
      setList(r.unread)
      if (r.schedules.length > 0 || !listOff.current) setSchedules(r.schedules)
      for (const s of watcher.current?.ingest(r.schedules) ?? []) onEndedRef.current?.(s)
    } catch {
      // the dots are a courtesy: no dot is the safe answer
    }
  }, [read])
  useEffect(() => {
    void reload()
  }, [reload, view])
  useEffect(() => {
    const onFocus = () => void reload()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [reload])

  const open = openChatId == null ? null : String(openChatId)
  useEffect(() => {
    if (open == null || !list.includes(open)) return
    setList((l) => l.filter((x) => x !== open))
    void schedulesApi.opened(open).catch(() => void reload())
  }, [open, list, reload])

  const ids = useMemo(() => new Set(list), [list])
  const live = useMemo(() => ({ version, schedules }), [version, schedules])
  return { ids, reload, live }
}
