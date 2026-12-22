import { useSyncExternalStore } from 'react'
import { useT } from '../lib/i18n.tsx'
import { isStaleChunk, subscribeStaleChunk } from '../lib/staleChunk.ts'

// Non-blocking, app-wide: the page keeps working (and keeps any unsaved edits) until the user chooses to reload.
export default function StaleChunkNotice() {
  const t = useT()
  const stale = useSyncExternalStore(subscribeStaleChunk, isStaleChunk, () => false)
  if (!stale) return null
  return (
    <div
      role="status"
      data-testid="stale-chunk-notice"
      className="fixed bottom-4 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-card border border-[var(--border)] bg-raised px-4 py-2 text-body shadow-lg"
    >
      <span>{t('errors.staleChunk')}</span>
      <button type="button" onClick={() => location.reload()} className="min-h-8 min-w-8 shrink-0 rounded-control border border-[var(--border)] px-3 font-semibold">
        {t('errors.staleChunkReload')}
      </button>
    </div>
  )
}
