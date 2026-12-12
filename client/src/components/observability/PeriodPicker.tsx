import { useId, useState } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { presetOf, presetPeriod } from '../costs/costsData.ts'
import type { Period } from '../costs/costsData.ts'
import { ACTIVITY_MAX_DAYS } from '../../../../shared/observability.ts'
import { control, segBtn, segWell } from './parts.tsx'

const DAY_MS = 86_400_000
export const OBS_PRESETS = [7, 30, 90]

/** Same rules the server applies (it re-checks): real ISO days, from ≤ to ≤ today (UTC), at most ACTIVITY_MAX_DAYS days. */
export function validObsPeriod(p: Partial<Period> | null | undefined, now = new Date()): boolean {
  const ok = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s
  if (!ok(p?.from) || !ok(p?.to)) return false
  if (p.from > p.to || p.to > now.toISOString().slice(0, 10)) return false
  return (Date.parse(p.to) - Date.parse(p.from)) / DAY_MS + 1 <= ACTIVITY_MAX_DAYS
}

/** The presets (7, 30, 90 days) and a custom range; only a valid period is handed to `onChange`. */
export default function PeriodPicker({ period, onChange }: { period: Period; onChange: (p: Period) => void }) {
  const { t } = useI18n()
  const fromId = useId()
  const toId = useId()
  const [draft, setDraft] = useState(period)
  const valid = validObsPeriod(draft)
  const preset = presetOf(period)
  const change = (patch: Partial<Period>) => {
    const next = { ...draft, ...patch }
    setDraft(next)
    if (validObsPeriod(next)) onChange(next)
  }
  const choose = (days: number) => {
    const p = presetPeriod(days)
    setDraft(p)
    onChange(p)
  }
  return (
    <fieldset className="flex flex-wrap items-end gap-3 min-w-0">
      <legend className="text-label font-semibold text-[var(--muted)] mb-1.5">{t('obs.period')}</legend>
      <div className={segWell}>
        {OBS_PRESETS.map((d) => (
          <button key={d} type="button" onClick={() => choose(d)} aria-pressed={preset === d} className={segBtn(preset === d)}>
            {t(`obs.last${d}`)}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={fromId} className="text-caption text-[var(--muted)]">
            {t('obs.from')}
          </label>
          <input id={fromId} type="date" value={draft.from} max={draft.to || undefined} onChange={(e) => change({ from: e.target.value })} aria-invalid={!valid || undefined} className={control} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={toId} className="text-caption text-[var(--muted)]">
            {t('obs.to')}
          </label>
          <input id={toId} type="date" value={draft.to} min={draft.from || undefined} onChange={(e) => change({ to: e.target.value })} aria-invalid={!valid || undefined} className={control} />
        </div>
      </div>
      {!valid && (
        <p role="status" className="basis-full text-label text-[var(--danger)]">
          {t('obs.badPeriod')}
        </p>
      )}
    </fieldset>
  )
}
