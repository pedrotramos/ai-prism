import { useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { Switch } from '../SettingsControls.tsx'
import { useT } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { revokeGrant, useGrantAuthorize, useScheduleGrant } from '../../lib/useScheduleGrant.ts'
import { authorizeMessageKey } from './GrantBanner.tsx'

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

// The "Scheduled tasks" row of Settings → Preferences (sched-g-t5): the switch authorizes in one click (the same small window as the proposal card) and turning it off deletes
// the authorization. Off by the env flag, the admin or a missing setup (disabled, D63 hover); a renewal is offered while the authorization is over.
export default function SchedulesRow() {
  const t = useT()
  const app = useAssistantName()
  const titleId = useId()
  const [turnOff, setTurnOff] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const { ui, reload, setView } = useScheduleGrant()
  const { state: auth, authorize } = useGrantAuthorize(() => void reload())

  const off = ui?.kind === 'feature_off' || ui?.kind === 'admin_off' || ui?.kind === 'not_configured'
  const active = ui?.kind === 'active' || ui?.kind === 'expiring'
  const renew = ui?.kind === 'invalid'
  const disabled = !ui || off || ui.kind === 'unavailable' || auth.kind === 'waiting'
  const problem = authorizeMessageKey(auth)
  const hint = !ui ? t('schedules.row.checking') : off ? t('schedules.off.hover') : ui.kind === 'unavailable' ? t('schedules.row.unavailable') : renew ? t('schedules.grant.expired') : auth.kind === 'waiting' ? t(auth.slow ? 'schedules.grant.confirmWindow' : 'schedules.grant.authorizing') : problem ? t(problem, { app }) : t('schedules.row.hint', { app })

  const doTurnOff = async () => {
    setBusy(true)
    setFailed(false)
    try {
      setView(await revokeGrant())
      setTurnOff(false)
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
          <Switch checked={active} disabled={disabled} onChange={() => (active ? setTurnOff(true) : authorize())} labelledBy={titleId} describedBy={`${titleId}-hint`} />
        </span>
      </div>
      {turnOff && <TurnOffDialog busy={busy} failed={failed} onConfirm={() => void doTurnOff()} onClose={() => (setTurnOff(false), setFailed(false))} />}
    </div>
  )
}
