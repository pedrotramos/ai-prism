import { useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import type { ActivationUi, BridgeView } from '../../lib/scheduleBridge.ts'

/** "**x**" in a catalog string is bold; nothing else is markup. */
export function renderBold(s: string): ReactNode {
  return s.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))
}

const btn = 'rounded-control min-h-10 max-md:min-h-11 px-4 text-body font-semibold inline-flex items-center justify-center'

// The one moment the user switches scheduled tasks on (design-schedules-jobs.md 14.2): the page that does the work opens in a new
// tab, the user clicks once there, and this dialog notices by itself (useBridgeState polls while it is open and `watching`).
export default function ActivationDialog({
  view,
  ui,
  watching,
  timedOut,
  onOpened,
  onRetry,
  onClose,
}: {
  view: BridgeView | null
  ui: ActivationUi | null
  watching: boolean
  timedOut: boolean
  onOpened: () => void
  onRetry: () => void
  onClose: () => void
}) {
  const t = useT()
  const app = useAssistantName()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(ref, { onClose })
  const active = ui?.kind === 'active'
  const url = view?.activateUrl ?? null

  return (
    <div className="fixed inset-0 z-modal-nested grid place-items-center p-4 bg-scrim">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="w-full max-w-md rounded-panel border border-[var(--border)] bg-raised shadow-modal p-5 space-y-3">
        <h3 id={titleId} className="text-title font-semibold">
          {t('schedules.activate.title')}
        </h3>
        {active ? (
          <>
            <p role="status" className="text-body">
              {t('schedules.activate.success')}
            </p>
            <div className="flex justify-end pt-1">
              <button type="button" onClick={onClose} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110`}>
                {t('schedules.activate.done')}
              </button>
            </div>
          </>
        ) : !url ? (
          // fail closed: without a link there is nothing the user can do here, so say who can
          <>
            <p role="alert" className="text-body text-[var(--muted)]">
              {t('schedules.activate.noLink')}
            </p>
            <div className="flex justify-end pt-1">
              <button type="button" onClick={onClose} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
                {t('schedules.activate.later')}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="text-body text-[var(--muted)]">{renderBold(t('schedules.activate.body', { app }))}</p>
            <p className="text-label text-[var(--muted)]">{t('schedules.activate.disclosure', { app })}</p>
            {watching && !timedOut && (
              <p role="status" className="text-label">
                {t('schedules.activate.waiting')}
              </p>
            )}
            {watching && timedOut && (
              <p role="status" className="text-label text-[var(--warning)]">
                {renderBold(t('schedules.activate.timeout'))}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
                {t('schedules.activate.later')}
              </button>
              {watching && timedOut && (
                <button type="button" onClick={onRetry} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
                  {t('schedules.activate.retry')}
                </button>
              )}
              <a href={url} target="_blank" rel="noopener noreferrer" onClick={onOpened} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110`}>
                {t('schedules.activate.open')}
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
