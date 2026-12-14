import { useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { Switch } from '../SettingsControls.tsx'
import { useT } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { forgetBridge, useBridgeState } from '../../lib/useBridgeState.ts'
import { BROKEN_COPY } from '../../lib/scheduleBridge.ts'
import ActivationDialog from './ActivationDialog.tsx'

const btn = 'rounded-control min-h-10 max-md:min-h-11 px-4 text-body font-semibold inline-flex items-center justify-center'

function TurnOffDialog({ busy, failed, onConfirm, onClose }: { busy: boolean; failed: boolean; onConfirm: () => void; onClose: () => void }) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(ref, { onClose })
  return (
    <div className="fixed inset-0 z-modal-nested grid place-items-center p-4 bg-scrim">
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="w-full max-w-md rounded-panel border border-[var(--border)] bg-raised shadow-modal p-5 space-y-3">
        <h3 id={titleId} className="text-title font-semibold">
          {t('schedules.turnOff.title')}
        </h3>
        <p className="text-body text-[var(--muted)]">{t('schedules.turnOff.body')}</p>
        {failed && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {t('schedules.turnOff.failed')}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
            {t('schedules.turnOff.cancel')}
          </button>
          <button type="button" onClick={onConfirm} disabled={busy} className={`${btn} border border-[var(--border)] text-[var(--danger)] hover:bg-[var(--surface-3)] disabled:opacity-50`}>
            {t('schedules.turnOff.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

// The "Scheduled tasks" row of Settings → Preferences: the toggle that opens the activation, and the D60 states around it
// (design-schedules-jobs.md 7.1): off by the env flag or the admin (disabled, D63 hover), not activated, active, broken, degraded.
export default function SchedulesRow() {
  const t = useT()
  const app = useAssistantName()
  const titleId = useId()
  const [dialog, setDialog] = useState<'activate' | 'turnoff' | null>(null)
  const [watchKey, setWatchKey] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const { view, ui, timedOut, reload } = useBridgeState(dialog === 'activate' ? watchKey : null)

  const off = ui?.kind === 'feature_off' || ui?.kind === 'admin_off'
  const active = ui?.kind === 'active'
  const disabled = !ui || off || ui.kind === 'unavailable'
  const hint = !ui ? t('schedules.row.checking') : off ? t('schedules.off.hover') : ui.kind === 'unavailable' ? t('schedules.row.unavailable') : t('schedules.row.hint', { app })
  const broken = ui?.kind === 'broken' ? BROKEN_COPY[ui.code] ?? 'reactivate' : null
  const degraded = (ui?.kind === 'active' || ui?.kind === 'not_activated' || ui?.kind === 'broken') && ui.degraded

  const closeDialog = () => {
    setDialog(null)
    setWatchKey(null)
    setFailed(false)
  }
  const turnOff = async () => {
    setBusy(true)
    setFailed(false)
    try {
      await forgetBridge()
      closeDialog()
      await reload()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="schedules-row" className="py-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div id={titleId} className="flex items-center gap-2 text-body font-medium">
            <Icon.Clock size={16} className="text-[var(--muted)] shrink-0" />
            {t('schedules.row.title')}
          </div>
          <p id={`${titleId}-hint`} className="text-label text-[var(--muted)] mt-0.5">
            {hint}
          </p>
        </div>
        <span title={off ? t('schedules.off.hover') : undefined}>
          <Switch checked={active} disabled={disabled} onChange={() => setDialog(active ? 'turnoff' : 'activate')} labelledBy={titleId} describedBy={`${titleId}-hint`} />
        </span>
      </div>
      {broken && (
        <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-control border border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-[var(--warning-soft)] px-3 py-2 text-label">
          <span>{broken === 'contact_admin' ? t('schedules.broken.contactAdmin') : t('schedules.broken.reactivate')}</span>
          {broken === 'reactivate' && (
            <button type="button" onClick={() => setDialog('activate')} className="min-h-10 max-md:min-h-11 px-3 rounded-control bg-action text-on-action text-label font-semibold hover:opacity-90">
              {t('schedules.activate.cta')}
            </button>
          )}
        </div>
      )}
      {degraded && (
        <div role="status" className="mt-2 rounded-control border border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-[var(--warning-soft)] px-3 py-2 text-label">
          <div className="font-semibold">{t('schedules.degraded.title')}</div>
          <div>{t('schedules.degraded.body', { app })}</div>
        </div>
      )}
      {dialog === 'activate' && (
        <ActivationDialog view={view} ui={ui} watching={watchKey !== null} timedOut={timedOut} onOpened={() => setWatchKey((k) => (k ?? 0) + 1)} onRetry={() => setWatchKey((k) => (k ?? 0) + 1)} onClose={closeDialog} />
      )}
      {dialog === 'turnoff' && <TurnOffDialog busy={busy} failed={failed} onConfirm={() => void turnOff()} onClose={closeDialog} />}
    </div>
  )
}
