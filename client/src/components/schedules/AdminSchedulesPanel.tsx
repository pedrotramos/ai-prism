import { useCallback, useEffect, useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { Field, SaveStatus, Switch } from '../SettingsControls.tsx'
import { ghostBtn, inputCls, primaryBtn, selectCls } from '../projects/ui.tsx'
import { useSettingsUnsaved } from '../../lib/settingsUnsaved.tsx'
import { readinessParts } from '../../lib/schedulesReadiness.ts'
import { adminSchedulesApi, AdminSchedulesApiError } from './adminSchedulesApi.ts'
import type { AdminScheduleRow, ScheduleEnvelopeSettings, ScheduleFrequency } from './adminSchedulesApi.ts'

// Settings → Agents (admins): the scheduled-tasks envelope and the metadata list (sched-t7, design-schedules-jobs.md §5.5).
// The list shows metadata only (owner, cadence, status, bridge state, cost): the server never sends the text of a schedule, so there is nothing here to hide.
// This is admin-only copy, so the prerequisites line may name the platform pieces.

const errorKey = (code: string | null | undefined) => `schedAdmin.errors.${code && KNOWN.has(code) ? code : 'internal_error'}`
const KNOWN = new Set(['admin_required', 'invalid_setting', 'reason_required', 'reason_too_long', 'owner_required', 'not_found', 'not_active', 'not_paused', 'grant_required', 'network', 'internal_error'])
const codeOf = (e: unknown) => (e instanceof AdminSchedulesApiError ? e.code : 'internal_error')

export default function AdminSchedulesPanel({ open = true }: { open?: boolean }) {
  return (
    <div className="space-y-6">
      <EnvelopeCard open={open} />
      <ScheduleList open={open} />
    </div>
  )
}

function EnvelopeCard({ open }: { open: boolean }) {
  const { t } = useI18n()
  const titleId = useId()
  const enabledId = useId()
  const [s, setS] = useState<ScheduleEnvelopeSettings | null>(null)
  const [cost, setCost] = useState('')
  const [max, setMax] = useState('')
  const [floor, setFloor] = useState<ScheduleFrequency>('hourly')
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [error, setError] = useState<string | null>(null)

  const apply = (v: ScheduleEnvelopeSettings) => {
    setS(v)
    setCost(String(v.maxRunCostUsd))
    setMax(String(v.maxPerUser))
    setFloor(v.minFrequency)
  }
  useEffect(() => {
    if (!open) return
    void adminSchedulesApi
      .settings()
      .then(apply)
      .catch((e) => setError(codeOf(e)))
  }, [open])

  const save = async (patch: Parameters<typeof adminSchedulesApi.saveSettings>[0]): Promise<boolean> => {
    setState('saving')
    setError(null)
    try {
      const v = await adminSchedulesApi.saveSettings(patch)
      // the switch saves on its own: its answer must not overwrite numbers the admin is still typing
      if (Object.keys(patch).length === 1 && 'enabled' in patch) setS((prev) => (prev ? { ...prev, enabled: v.enabled } : v))
      else apply(v)
      setState('saved')
      return true
    } catch (e) {
      setError(codeOf(e))
      setState('error')
      return false
    }
  }
  const draft = () => ({ maxRunCostUsd: Number(cost), maxPerUser: Number(max), minFrequency: floor })
  useSettingsUnsaved({
    dirty: !!s && (cost !== String(s.maxRunCostUsd) || max !== String(s.maxPerUser) || floor !== s.minFrequency),
    save: () => save(draft()),
    discard: () => s && apply(s),
  })
  const r = s?.ranges

  return (
    <section aria-labelledby={titleId} className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
      <h3 id={titleId} className="text-title font-semibold text-[var(--text)]">
        {t('schedAdmin.settings.title')}
      </h3>
      {s && (
        <>
          <div className="flex items-start gap-3">
            <Switch checked={s.enabled} labelledBy={enabledId} onChange={(v) => void save({ enabled: v })} />
            <div>
              <p id={enabledId} className="text-body font-medium text-[var(--text)]">
                {t('schedAdmin.settings.enabled')}
              </p>
              <p className="text-caption text-[var(--muted)]">{t('schedAdmin.settings.enabledHint')}</p>
              {!s.featureFlag && (
                <p role="status" className="mt-1 text-caption text-[var(--warning-text,var(--text))]">
                  {t('schedAdmin.settings.flagOff')}
                </p>
              )}
            </div>
          </div>
          {(() => {
            const rp = readinessParts(s)
            return (
              <>
                {rp.warning && (
                  <div role="status" data-testid="schedules-readiness" className="rounded-control border border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-[var(--warning-soft)] px-3 py-2.5 space-y-1">
                    <p className="text-label font-semibold text-[var(--text)]">{t('schedAdmin.readiness.title')}</p>
                    <ul className="list-disc pl-5 text-caption text-[var(--text)]">
                      {rp.warning.integration && <li>{t('schedAdmin.readiness.integration')}</li>}
                      {rp.warning.keyStore && <li>{t('schedAdmin.readiness.keyStore')}</li>}
                    </ul>
                    <p className="text-caption text-[var(--muted)]">{t('schedAdmin.readiness.action')}</p>
                  </div>
                )}
                {rp.slow && (
                  <p role="status" data-testid="schedules-readiness-slow" className="text-caption text-[var(--muted)]">
                    {t('schedAdmin.readiness.slow')}
                  </p>
                )}
                {rp.ready && (
                  <p data-testid="schedules-readiness-ok" className="text-caption text-[var(--muted)]">
                    {t('schedAdmin.readiness.ready')}
                  </p>
                )}
              </>
            )
          })()}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t('schedAdmin.settings.maxRunCostUsd')} hint={r ? t('schedAdmin.settings.range', { min: r.maxRunCostUsd[0], max: r.maxRunCostUsd[1] }) : undefined}>
              {(p) => <input {...p} type="number" inputMode="decimal" step="0.05" className={inputCls} value={cost} onChange={(e) => setCost(e.target.value)} />}
            </Field>
            <Field label={t('schedAdmin.settings.maxPerUser')} hint={r ? t('schedAdmin.settings.range', { min: r.maxPerUser[0], max: r.maxPerUser[1] }) : undefined}>
              {(p) => <input {...p} type="number" inputMode="numeric" className={inputCls} value={max} onChange={(e) => setMax(e.target.value)} />}
            </Field>
            <Field label={t('schedAdmin.settings.minFrequency')} hint={t('schedAdmin.settings.minFrequencyHint')}>
              {(p) => (
                <select {...p} className={`${selectCls} w-full`} value={floor} onChange={(e) => setFloor(e.target.value as ScheduleFrequency)}>
                  {s.frequencies.map((f) => (
                    <option key={f} value={f}>
                      {t(`schedAdmin.freq.${f}`)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <p className="text-caption text-[var(--muted)]">{t('schedAdmin.settings.capNote')}</p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={primaryBtn} disabled={state === 'saving'} onClick={() => void save(draft())}>
              {state === 'saving' ? t('schedAdmin.settings.saving') : t('schedAdmin.settings.save')}
            </button>
            <SaveStatus state={state} error={error ? t(errorKey(error)) : undefined} />
          </div>
          <div className="rounded-control border border-[var(--border)] bg-[var(--surface-2,var(--surface))] px-3 py-2.5">
            <p className="text-label font-semibold text-[var(--text)]">{t('schedAdmin.prereq.title')}</p>
            <p className="text-caption text-[var(--muted)] mt-0.5">{t('schedAdmin.prereq.body')}</p>
          </div>
        </>
      )}
      {!s && error && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {t(errorKey(error))}
        </p>
      )}
    </section>
  )
}

function ScheduleList({ open }: { open: boolean }) {
  const { t, locale } = useI18n()
  const titleId = useId()
  const [rows, setRows] = useState<AdminScheduleRow[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (cursor?: string) => {
    setLoading(true)
    try {
      const page = await adminSchedulesApi.list(cursor ? { cursor } : {})
      setRows((prev) => (cursor ? [...prev, ...page.items] : page.items))
      setNext(page.nextCursor)
      setError(null)
    } catch (e) {
      setError(codeOf(e))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  return (
    <section aria-labelledby={titleId} className="space-y-3">
      <div>
        <h3 id={titleId} className="text-title font-semibold text-[var(--text)]">
          {t('schedAdmin.list.title')}
        </h3>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('schedAdmin.list.intro')}</p>
      </div>
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
          <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" aria-hidden />
          <p className="min-w-0 flex-1 text-body text-[var(--text)]">{t(errorKey(error))}</p>
          <button type="button" className={ghostBtn} onClick={() => void load()}>
            {t('schedAdmin.retry')}
          </button>
        </div>
      )}
      {loading && rows.length === 0 ? (
        <div role="status" aria-label={t('schedAdmin.list.loading')} aria-busy="true">
          <Skeleton className="h-20 w-full" rounded="rounded-card" />
        </div>
      ) : rows.length === 0 && !error ? (
        <p className="text-body text-[var(--muted)]">{t('schedAdmin.list.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <Row key={r.id} row={r} locale={locale} onChanged={() => void load()} />
          ))}
        </ul>
      )}
      {next && (
        <button type="button" className={ghostBtn} disabled={loading} onClick={() => void load(next)}>
          {t('schedAdmin.list.more')}
        </button>
      )}
    </section>
  )
}

function Row({ row, locale, onChanged }: { row: AdminScheduleRow; locale: string; onChanged: () => void }) {
  const { t } = useI18n()
  const [asking, setAsking] = useState<'one' | 'owner' | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const when = (iso: string | null) => (iso ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(iso)) : '—')

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      setAsking(null)
      setReason('')
      onChanged()
    } catch (e) {
      setError(codeOf(e))
      if (codeOf(e) === 'not_active' || codeOf(e) === 'not_paused' || codeOf(e) === 'not_found') onChanged()
    } finally {
      setBusy(false)
    }
  }
  const confirm = () => {
    const r = reason.trim()
    if (!r) return setError('reason_required')
    void run(() => (asking === 'owner' ? adminSchedulesApi.pauseOwner(row.ownerEmail, r) : adminSchedulesApi.pause(row.id, r)))
  }
  const paused = row.status === 'paused_admin'

  return (
    <li className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-body font-medium text-[var(--text)] truncate">
          {t('schedAdmin.row.id', { id: row.id })} · {row.ownerEmail}
        </p>
        <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(`schedAdmin.status.${row.status}`)}</span>
        <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(`schedAdmin.bridge.${row.bridgeState}`)}</span>
      </div>
      <p className="text-label text-[var(--muted)]">
        {t(`schedAdmin.freq.${row.frequency}`)} · {row.cadenceLabel.split(' · ')[1]} · {t('schedAdmin.row.next', { when: when(row.nextRunAt) })} · {t('schedAdmin.row.runs', { n: row.runCount })}
        {row.avgCostUsd != null ? ` · ${t('schedAdmin.row.avgCost', { usd: row.avgCostUsd.toFixed(3) })}` : ''}
      </p>
      {row.lastErrorCode && <p className="text-caption text-[var(--muted)]">{t('schedAdmin.row.lastError', { code: row.lastErrorCode })}</p>}
      {row.disabledReason && <p className="text-caption text-[var(--muted)]">{t('schedAdmin.row.disabledReason', { code: row.disabledReason })}</p>}
      {paused && row.pausedReason && <p className="text-caption text-[var(--muted)]">{t('schedAdmin.row.pausedReason', { reason: row.pausedReason })}</p>}
      {asking ? (
        <div className="space-y-2">
          <Field label={t(asking === 'owner' ? 'schedAdmin.row.reasonOwner' : 'schedAdmin.row.reason')} className="max-w-md">
            {(p) => <input {...p} className={inputCls} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />}
          </Field>
          <div className="flex gap-2">
            <button type="button" className={primaryBtn} disabled={busy} onClick={confirm}>
              {t('schedAdmin.row.confirm')}
            </button>
            <button type="button" className={ghostBtn} disabled={busy} onClick={() => setAsking(null)}>
              {t('schedAdmin.row.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {row.status === 'active' && (
            <>
              <button type="button" className={ghostBtn} disabled={busy} onClick={() => setAsking('one')}>
                {t('schedAdmin.row.pause')}
              </button>
              <button type="button" className={ghostBtn} disabled={busy} onClick={() => setAsking('owner')}>
                {t('schedAdmin.row.pauseOwner')}
              </button>
            </>
          )}
          {paused && (
            <>
              <button type="button" className={ghostBtn} disabled={busy} onClick={() => void run(() => adminSchedulesApi.resume(row.id))}>
                {t('schedAdmin.row.resume')}
              </button>
              <button type="button" className={ghostBtn} disabled={busy} onClick={() => void run(() => adminSchedulesApi.resumeOwner(row.ownerEmail))}>
                {t('schedAdmin.row.resumeOwner')}
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {t(errorKey(error))}
        </p>
      )}
    </li>
  )
}
