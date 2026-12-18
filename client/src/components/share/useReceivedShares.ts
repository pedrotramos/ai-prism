import { useCallback, useEffect, useRef, useState } from 'react'
import { shareApi } from './shareApi.ts'
import type { ShareSummary } from './shareLogic.ts'

/**
 * The chats other people shared with the caller, live and snapshot (GET /api/shares?direction=in): the sidebar's "Compartilhados comigo".
 * Read when the app opens, when the tab becomes visible again and whenever `version` changes (a share was opened or changed). A failed
 * read keeps the last list: the section is a shortcut, the share link itself always works.
 */
export function useReceivedShares(version = 0) {
  const [items, setItems] = useState<ShareSummary[]>([])
  const run = useRef(0)
  const load = useCallback(async () => {
    const mine = ++run.current
    try {
      const page = await shareApi.listIn('chat')
      if (mine === run.current) setItems(page.items.filter((x) => x.kind === 'chat' && !x.revokedAt))
    } catch {
      // keep the last list
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load, version])
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && void load()
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [load])
  return { items, reload: load }
}
