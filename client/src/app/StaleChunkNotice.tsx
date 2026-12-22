import { useSyncExternalStore } from 'react'
import { useT } from '../lib/i18n.tsx'
import { isStaleChunk, subscribeStaleChunk } from '../lib/staleChunk.ts'

// Non-blocking, app-wide, in flow above the app (never over a control): the page keeps working (and keeps any unsaved edits) until the user chooses to reload.
export default function StaleChunkNotice() {
  const t = useT()
  const stale = useSyncExternalStore(subscribeStaleChunk, isStaleChunk, () => false)
  if (!stale) return null
  return (
    <div
      role="status"
      data-testid="stale-chunk-notice"
      className="relative z-[100] flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-2 border-b border-[var(--border)] bg-raised px-4 py-2 text-body"
    >
      <span>{t('errors.staleChunk')}</span>
      <button type="button" onClick={() => location.reload()} className="min-h-8 min-w-8 shrink-0 rounded-control border border-[var(--border)] px-3 font-semibold">
        {t('errors.staleChunkReload')}
      </button>
    </div>
  )
}
