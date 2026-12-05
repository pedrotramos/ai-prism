import { useId } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { inputCls, selectCls } from '../projects/ui.tsx'
import { customExpiryError, expiryOptions } from './shareLogic.ts'
import type { ExpiryChoice, ExpiryUnit } from './shareLogic.ts'

// The expiry control of the share dialog and of the manage view: presets (days within the admin maximum), "Custom" (a whole number of hours
// or days, up to the admin maximum) and "Never" (only while the admin policy allows it: `policy.allowNeverExpire`). It reports a choice;
// `expiryError` says whether the choice can be sent (the server validates again).
type Policy = { maxExpiryDays?: number; allowNeverExpire?: boolean } | undefined

export const expiryError = (c: ExpiryChoice, policy: Policy): 'invalid' | 'too_long' | 'never_off' | null => {
  const o = expiryOptions(policy)
  if (c.kind === 'never') return o.never ? null : 'never_off'
  if (c.kind === 'custom') return customExpiryError(c.value, c.unit, o.maxDays)
  return c.days > o.maxDays ? 'too_long' : null
}

export default function ExpiryPicker({ id, value, onChange, policy, disabled = false }: { id: string; value: ExpiryChoice; onChange: (c: ExpiryChoice) => void; policy: Policy; disabled?: boolean }) {
  const t = useT()
  const o = expiryOptions(policy)
  const numId = useId()
  const errId = useId()
  const sel = value.kind === 'preset' ? `p${value.days}` : value.kind
  const err = value.kind === 'custom' ? customExpiryError(value.value, value.unit, o.maxDays) : null
  const pick = (v: string) => {
    if (v === 'never') onChange({ kind: 'never' })
    else if (v === 'custom') onChange({ kind: 'custom', value: value.kind === 'custom' ? value.value : 8, unit: value.kind === 'custom' ? value.unit : 'hours' })
    else onChange({ kind: 'preset', days: Number(v.slice(1)) })
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select id={id} value={sel} onChange={(e) => pick(e.target.value)} disabled={disabled} className={selectCls}>
        {o.presets.map((d) => (
          <option key={d} value={`p${d}`}>
            {t('share.expiry.days', { n: d })}
          </option>
        ))}
        <option value="custom">{t('share.expiry.custom')}</option>
        {o.never && <option value="never">{t('share.expiry.never')}</option>}
      </select>
      {value.kind === 'custom' && (
        <>
          <input
            id={numId}
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            value={Number.isNaN(value.value) ? '' : value.value}
            onChange={(e) => onChange({ ...value, value: e.target.value === '' ? NaN : Number(e.target.value) })}
            aria-label={t('share.expiry.amount')}
            aria-invalid={err !== null}
            aria-describedby={err ? errId : undefined}
            disabled={disabled}
            className={`${inputCls} !w-24`}
          />
          <select value={value.unit} onChange={(e) => onChange({ ...value, unit: e.target.value as ExpiryUnit })} aria-label={t('share.expiry.unit')} disabled={disabled} className={selectCls}>
            <option value="hours">{t('share.expiry.unit.hours')}</option>
            <option value="days">{t('share.expiry.unit.days')}</option>
          </select>
        </>
      )}
      {err && (
        <p id={errId} role="alert" className="basis-full text-label font-semibold text-[var(--danger)]">
          {err === 'too_long' ? t('share.expiry.tooLong', { n: o.maxDays }) : t('share.expiry.invalid')}
        </p>
      )}
    </div>
  )
}
