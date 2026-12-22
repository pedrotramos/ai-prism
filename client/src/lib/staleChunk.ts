// A tab that outlives a deploy still points at hashed chunk names that no longer exist, so the first lazy import
// after the deploy fails ("Failed to fetch dynamically imported module"). Recovery is the USER's call: we raise ONE
// app-wide notice ("the app was updated, reload") and never reload by ourselves, so unsaved work is never lost and
// there is no reload loop to guard against.
type Listener = () => void

const CHUNK_ERROR = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|ChunkLoadError/i

export function isChunkLoadError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : ''
  return CHUNK_ERROR.test(msg)
}

let stale = false
const listeners = new Set<Listener>()

// one notice no matter how many chunks fail
export function markStaleChunk() {
  if (stale) return
  stale = true
  for (const l of [...listeners]) l()
}
export const isStaleChunk = () => stale
export function subscribeStaleChunk(l: Listener) {
  listeners.add(l)
  return () => void listeners.delete(l)
}
export function resetStaleChunkForTests() {
  stale = false
  listeners.clear()
}

export function installStaleChunkNotice(target: Pick<Window, 'addEventListener'> = window) {
  // not preventDefault: the failing import still rejects so a user-initiated caller can show its own message
  target.addEventListener('vite:preloadError', () => markStaleChunk())
  // a bare import() whose own chunk is gone rejects without a preload event
  target.addEventListener('unhandledrejection', (ev) => {
    if (isChunkLoadError((ev as PromiseRejectionEvent).reason)) markStaleChunk()
  })
}
