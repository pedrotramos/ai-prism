import { useId, useRef, useState } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { ShareApiError, shareApi } from '../share/shareApi.ts'
import { ADMIN_REASON_MAX } from '../../../../shared/observability.ts'
import { revokeReasonCheck, shareErrorKey } from '../../lib/observabilityUi.ts'
import type { AdminShareRow } from '../../../../shared/observability.ts'
import { control, secondaryBtn } from './parts.tsx'

// The red action is FILLED with --danger and lettered with --surface (light 5.3:1, dark 6.3:1; the pair is validated in tokens.css). It never
// fades opacity (a disabled button is dimmed by its own state, not animated: axe sampled the half-faded text at 3.5:1 in QA r1) and never
// uses a brightness filter on hover (it lightens the red below AA on light). Hover mixes toward --text, which only raises the contrast.
const dangerAction =
  'min-h-11 inline-flex items-center justify-center rounded-control border border-[var(--danger)] bg-[var(--danger)] px-3.5 text-body font-semibold text-[var(--surface)] ' +
  'transition-colors duration-fast hover:bg-[color-mix(in_srgb,var(--danger)_85%,var(--text))] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--border)] disabled:text-[var(--disabled-text)] disabled:cursor-not-allowed'

// The admin's revoke of one share: a REASON is required (1..500, the owner reads it in their bell and the audit trail keeps it), the
// server's refusal stays in the dialog in words, and on success the row is refreshed by the caller. The reason is plain text everywhere.
export default function RevokeDialog({ row, what, onClose, onRevoked }: { row: AdminShareRow; what: string; onClose: () => void; onRevoked: (id: string) => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const bodyId = useId()
  const fieldId = useId()
  const hintId = useId()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useModalDialog(ref, { onClose: busy ? undefined : onClose, initialFocus: (el) => el.querySelector<HTMLElement>('textarea') })

  const check = revokeReasonCheck(reason)
  const count = [...reason].length

  const submit = async () => {
    if (check !== 'ok' || busy) return
    setBusy(true)
    setError(null)
    try {
      await shareApi.adminRevoke(row.id, reason)
      onRevoked(row.id)
    } catch (e) {
      const err = e instanceof ShareApiError ? e : null
      setError(t(shareErrorKey(err?.status ?? 0, err?.code)))
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId} className="w-full max-w-md rounded-card bg-[var(--surface)] border border-[var(--border)] p-5 shadow-modal space-y-3">
        <h2 id={titleId} className="text-body font-semibold text-[var(--text)]">{t('obs.shares.revoke.title')}</h2>
        <p id={bodyId} className="text-body text-[var(--muted)]">{t('obs.shares.revoke.body', { what, by: row.createdBy })}</p>
        <div className="flex flex-col gap-1">
          <label htmlFor={fieldId} className="text-caption text-[var(--muted)]">{t('obs.shares.revoke.reason')}</label>
          <textarea
            id={fieldId}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            aria-describedby={hintId}
            aria-invalid={check === 'too_long' || undefined}
            disabled={busy}
            className={`${control} py-2 w-full resize-y`}
          />
          <div className="flex items-start justify-between gap-3">
            <p id={hintId} className="text-caption text-[var(--muted)]">{t('obs.shares.revoke.reasonHint')}</p>
            <span aria-live="polite" className={`shrink-0 text-caption tabular-nums ${check === 'too_long' ? 'text-[var(--danger)] font-semibold' : 'text-[var(--muted)]'}`}>
              {t('obs.shares.revoke.counter', { n: count, max: ADMIN_REASON_MAX })}
            </span>
          </div>
        </div>
        {error && <p role="alert" className="text-label font-semibold text-[var(--danger)]">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} disabled={busy} className={secondaryBtn}>{t('common.cancel')}</button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={check !== 'ok' || busy}
            className={dangerAction}
          >
            {busy ? t('obs.shares.revoke.busy') : t('obs.shares.revoke.submit')}
          </button>
        </div>
      </div>
    </div>
  )
}
