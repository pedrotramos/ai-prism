// A tab that outlives a deploy still points at hashed chunk names that no longer exist. The first lazy import
// after the deploy then fails ("Failed to fetch dynamically imported module"). Recovery: reload ONCE so the page
// picks up the new index.html (served no-cache) and its chunk names. The sessionStorage flag makes the reload
// impossible to loop: it is only cleared after the new page has stayed up for HEALTHY_MS.
export const RELOAD_FLAG = 'prism-stale-chunk-reload'
export const HEALTHY_MS = 10_000

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const CHUNK_ERROR = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|ChunkLoadError/i

export function isChunkLoadError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : ''
  return CHUNK_ERROR.test(msg)
}

// true when a reload was triggered; false when this tab already reloaded for a stale chunk (or storage is unusable)
export function reloadOnceForStaleChunk(store: Store | undefined = safeStore(), reload: () => void = () => location.reload()): boolean {
  if (!store) return false
  try {
    if (store.getItem(RELOAD_FLAG)) return false
    store.setItem(RELOAD_FLAG, String(Date.now()))
  } catch {
    return false
  }
  reload()
  return true
}

export function installStaleChunkRecovery(target: Pick<Window, 'addEventListener'> = window, store: Store | undefined = safeStore(), reload?: () => void, setTimer: (f: () => void, ms: number) => unknown = setTimeout) {
  // the page that survives HEALTHY_MS was loaded from a current index.html: a later deploy may reload again
  setTimer(() => {
    try {
      store?.removeItem(RELOAD_FLAG)
    } catch {
      /* storage unavailable: the flag was never set either */
    }
  }, HEALTHY_MS)
  // not preventDefault: the failing import still rejects so a user-initiated caller can show its message
  target.addEventListener('vite:preloadError', () => {
    reloadOnceForStaleChunk(store, reload)
  })
  // a bare import() whose own chunk is gone rejects without a preload event: same recovery
  target.addEventListener('unhandledrejection', (ev) => {
    if (isChunkLoadError((ev as PromiseRejectionEvent).reason)) reloadOnceForStaleChunk(store, reload)
  })
}

function safeStore(): Store | undefined {
  try {
    return globalThis.sessionStorage
  } catch {
    return undefined
  }
}
