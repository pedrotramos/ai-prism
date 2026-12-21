import { useCallback, useEffect, useRef, useState } from 'react'
import { artifactsApi } from './artifactsApi.ts'
import { listKey, mergePages, showsLoading } from './artifactsLogic.ts'
import type { ApiFailure, ArtifactItem, ArtifactKind, ArtifactScope } from './artifactsLogic.ts'

/** Page size of the tab: a whole number of rows at 1, 2 and 3 columns. */
export const PAGE_SIZE = 24
/** The title search waits for the user to stop typing. */
export const SEARCH_DEBOUNCE_MS = 250

/**
 * The tab's list: the first page for (scope, kind, search), then "load more" with the server's cursor. A change of filter drops the
 * list and its in-flight request (an older answer never overwrites a newer filter's), and a failure keeps what is on screen.
 */
export function useArtifacts(scope: ArtifactScope, kind: ArtifactKind | null, search: string, projectId: string | null = null) {
  const [items, setItems] = useState<ArtifactItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // the key of the list the last answer settled on: a different key reads as loading in the SAME render (no empty-state flash)
  const [settledKey, setSettledKey] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<ApiFailure | null>(null)
  const [debounced, setDebounced] = useState(search)
  const run = useRef(0)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), search ? SEARCH_DEBOUNCE_MS : 0)
    return () => clearTimeout(t)
  }, [search])

  const load = useCallback(async () => {
    const mine = ++run.current
    abort.current?.abort()
    const ctl = (abort.current = new AbortController())
    setLoading(true)
    setError(null)
    try {
      const page = await artifactsApi.list({ scope, kind, q: debounced, limit: PAGE_SIZE, projectId }, ctl.signal)
      if (mine !== run.current) return
      setItems(page.items)
      setCursor(page.nextCursor)
    } catch (e) {
      if (mine !== run.current || (e as Error)?.name === 'AbortError') return
      setItems([])
      setCursor(null)
      setError(e as ApiFailure)
    } finally {
      if (mine === run.current) {
        setLoading(false)
        setSettledKey(listKey(scope, kind, debounced, projectId))
      }
    }
  }, [scope, kind, debounced, projectId])

  useEffect(() => {
    void load()
    return () => abort.current?.abort()
  }, [load])

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return
    const mine = run.current
    setLoadingMore(true)
    setError(null)
    try {
      const page = await artifactsApi.list({ scope, kind, q: debounced, cursor, limit: PAGE_SIZE, projectId })
      if (mine !== run.current) return
      setItems((prev) => mergePages(prev, page.items))
      setCursor(page.nextCursor)
    } catch (e) {
      if (mine === run.current) setError(e as ApiFailure)
    } finally {
      if (mine === run.current) setLoadingMore(false)
    }
  }, [cursor, loadingMore, scope, kind, debounced, projectId])

  /** Drops a row once the server confirmed its delete. */
  const forget = useCallback((i: Pick<ArtifactItem, 'kind' | 'id'>) => setItems((prev) => prev.filter((x) => !(x.kind === i.kind && x.id === i.id))), [])

  return { items, hasMore: !!cursor, loading: showsLoading({ loading, settledKey, key: listKey(scope, kind, debounced, projectId) }), loadingMore, error, reload: load, loadMore, forget, searching: search !== debounced }
}
