import { useId, useRef, useState } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { FREQUENCIES, errorKeyOf } from '../../lib/scheduleUi.ts'
import type { Cadence } from '../../lib/scheduleUi.ts'
import { ScheduleApiError, schedulesApi } from '../../lib/schedulesApi.ts'
import type { ScheduleItem } from '../../lib/schedulesApi.ts'
import { ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
const pad = (n: number) => String(n).padStart(2, '0')

// Edit a schedule: its name, its instructions and its cadence. Hourly is the lowest frequency there is (no sub-hour choice exists to pick); the 48-a-day cap is
// the server's, and its refusal is shown here. Only what changed is sent.
export default function ScheduleEditDialog({ item, onSaved, onClose }: { item: ScheduleItem; onSaved: (s: ScheduleItem) => void; onClose: () => void }) {
  const t = useT()
  const ref = useRef<HTMLFormElement>(null)
  const titleId = useId()
  const id = useId()
  useModalDialog(ref, { onClose })
  const [name, setName] = useState(item.name)
  const [prompt, setPrompt] = useState(item.prompt)
  const [c, setC] = useState<Cadence>(item.cadence)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (patch: Partial<Cadence>) => setC((x) => ({ ...x, ...patch }))
  const sameCadence = JSON.stringify(shape(c)) === JSON.stringify(shape(item.cadence))
  const changed = name.trim() !== item.name || prompt !== item.prompt || !sameCadence
  const valid = name.trim().length > 0 && name.length <= 80 && prompt.trim().length > 0 && prompt.length <= 4000

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const patch: { name?: string; prompt?: string; cadence?: Cadence } = {}
      if (name.trim() !== item.name) patch.name = name.trim()
      if (prompt !== item.prompt) patch.prompt = prompt
      if (!sameCadence) patch.cadence = shape(c)
      onSaved(await schedulesApi.edit(item.id, patch))
    } catch (e) {
      setError(t(errorKeyOf(e instanceof ScheduleApiError ? e.code : undefined)))
      setBusy(false)
    }
  }
  const field = 'flex flex-col gap-1 text-label text-[var(--muted)]'
  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4">
      <form
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(e) => {
          e.preventDefault()
          if (changed && valid && !busy) void save()
        }}
        className="w-full max-w-lg max-h-full overflow-y-auto rounded-card bg-[var(--surface)] border border-[var(--border)] p-5 shadow-modal space-y-3"
      >
        <h2 id={titleId} className="text-title font-semibold text-[var(--text)]">
          {t('schedules.edit.title')}
        </h2>
        <label className={field} htmlFor={`${id}-name`}>
          {t('schedules.edit.name')}
          <input id={`${id}-name`} aria-label={t('schedules.edit.name')} className={inputCls} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className={field} htmlFor={`${id}-prompt`}>
          {t('schedules.edit.prompt')}
          <textarea id={`${id}-prompt`} aria-label={t('schedules.edit.prompt')} className={`${inputCls} min-h-28 py-2`} value={prompt} maxLength={4000} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className={`${field} col-span-2`} htmlFor={`${id}-freq`}>
            {t('schedules.edit.frequency')}
            <select id={`${id}-freq`} aria-label={t('schedules.edit.frequency')} className={inputCls} value={c.freq} onChange={(e) => set({ freq: e.target.value as Cadence['freq'], hour: c.hour ?? 8, weekday: c.weekday ?? 1, monthday: c.monthday ?? 1 })}>
              {FREQUENCIES.map((f) => (
                <option key={f} value={f}>
                  {t(`schedules.freq.${f}`)}
                </option>
              ))}
            </select>
          </label>
          {c.freq === 'weekly' && (
            <label className={`${field} col-span-2`} htmlFor={`${id}-wd`}>
              {t('schedules.edit.weekday')}
              <select id={`${id}-wd`} aria-label={t('schedules.edit.weekday')} className={inputCls} value={c.weekday ?? 1} onChange={(e) => set({ weekday: Number(e.target.value) })}>
                {range(0, 6).map((d) => (
                  <option key={d} value={d}>
                    {t(`schedules.weekday.${d}`)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {c.freq === 'monthly' && (
            <label className={`${field} col-span-2`} htmlFor={`${id}-md`}>
              {t('schedules.edit.monthday')}
              <select id={`${id}-md`} aria-label={t('schedules.edit.monthday')} className={inputCls} value={c.monthday ?? 1} onChange={(e) => set({ monthday: Number(e.target.value) })}>
                {range(1, 28).map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
          )}
          {c.freq !== 'hourly' && (
            <label className={field} htmlFor={`${id}-hour`}>
              {t('schedules.edit.hour')}
              <select id={`${id}-hour`} aria-label={t('schedules.edit.hour')} className={inputCls} value={c.hour ?? 8} onChange={(e) => set({ hour: Number(e.target.value) })}>
                {range(0, 23).map((h) => (
                  <option key={h} value={h}>
                    {pad(h)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className={field} htmlFor={`${id}-min`}>
            {t('schedules.edit.minute')}
            <select id={`${id}-min`} aria-label={t('schedules.edit.minute')} className={inputCls} value={c.minute} onChange={(e) => set({ minute: Number(e.target.value) })}>
              {range(0, 59).map((m) => (
                <option key={m} value={m}>
                  {pad(m)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-caption text-[var(--muted)]">{t('schedules.edit.zone', { tz: c.tz })}</p>
        {error && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} disabled={busy} className={ghostBtn}>
            {t('common.cancel')}
          </button>
          <button type="submit" disabled={busy || !changed || !valid} className={primaryBtn}>
            {t('common.save')}
          </button>
        </div>
      </form>
    </div>
  )
}

/** The cadence as the server wants it: only the fields its frequency uses. */
function shape(c: Cadence): Cadence {
  const out: Cadence = { freq: c.freq, minute: c.minute, tz: c.tz }
  if (c.freq !== 'hourly') out.hour = c.hour ?? 8
  if (c.freq === 'weekly') out.weekday = c.weekday ?? 1
  if (c.freq === 'monthly') out.monthday = c.monthday ?? 1
  return out
}
