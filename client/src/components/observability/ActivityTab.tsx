import { useEffect, useMemo, useState } from 'react'
import * as Icon from '../Icons.tsx'
import ChartBlock from '../blocks/ChartBlock.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { formatNumber, formatUsd, intlLocale, presetPeriod } from '../costs/costsData.ts'
import type { Period } from '../costs/costsData.ts'
import { ACTIVITY_DIMS } from '../../../../shared/observability.ts'
import type { ActivityBreakdownRow, ActivityDim, ActivityResponse, ActivityTotals } from '../../../../shared/observability.ts'
import { activityChartBlock, activityQuery, obsErrorState, userDrillable } from '../../lib/observabilityUi.ts'
import type { ObsErrorState } from '../../lib/observabilityUi.ts'
import PeriodPicker from './PeriodPicker.tsx'
import { LoadingRows, StatePanel, card, getObsJson, primaryBtn, secondaryBtn } from './parts.tsx'

// The Activity tab (GET /api/admin/observability/activity): totals, turns per day, users (with a drill-down, which the server audits) and
// the four breakdowns. Metadata only (D6): counts, kinds, e-mails and dates; the page never asks for, nor shows, a title or a message.

const TILES: Array<keyof ActivityTotals> = [
  'activeUsers', 'chatsCreated', 'chatsActive', 'turns', 'artifactsCreated', 'artifactEdits', 'images',
  'toolCalls', 'toolErrors', 'modelCalls', 'promptTokens', 'completionTokens', 'costUsd', 'unpricedCalls',
]
const ARTIFACT_KINDS = ['deck', 'spreadsheet', 'document', 'image']

type Load = { state: 'loading' | 'ok' | ObsErrorState; data: ActivityResponse | null }

const isEmpty = (t: ActivityTotals) =>
  !(t.activeUsers || t.chatsCreated || t.chatsActive || t.turns || t.artifactsCreated || t.artifactEdits || t.images || t.toolCalls || t.modelCalls)

function Breakdown({ dim, rows }: { dim: ActivityDim; rows: ActivityBreakdownRow[] }) {
  const { t, locale } = useI18n()
  const loc = intlLocale(locale)
  const label = (key: string) => (key === '(other)' ? t('obs.other') : dim === 'artifactKind' && ARTIFACT_KINDS.includes(key) ? t(`obs.artifactKind.${key}`) : key)
  const title = t(`obs.dim.${dim}`)
  return (
    <section aria-label={title} className={`${card} px-4 py-4 min-w-0`}>
      <h3 className="text-body font-semibold">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-label text-[var(--muted)]">{t('obs.dim.empty')}</p>
      ) : (
        <div className="mt-2 overflow-x-auto">
          <table data-testid={`obs-breakdown-${dim}`} aria-label={title} className="w-full text-body">
            <thead className="text-label text-[var(--muted)] border-b border-[var(--border)]">
              <tr>
                <th scope="col" className="px-2 py-1.5 text-left font-semibold">{t('obs.col.name')}</th>
                <th scope="col" className="px-2 py-1.5 text-right font-semibold">{t('obs.col.calls')}</th>
                <th scope="col" className="px-2 py-1.5 text-right font-semibold">{t('obs.col.errors')}</th>
                <th scope="col" className="px-2 py-1.5 text-right font-semibold">{t('obs.col.cost')}</th>
                <th scope="col" className="px-2 py-1.5 text-right font-semibold">{t('obs.col.users')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-soft)]">
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="px-2 py-1.5 text-left break-all">{label(r.key)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{formatNumber(r.calls, loc)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{formatNumber(r.errors, loc)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">{formatUsd(r.costUsd, loc)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{formatNumber(r.users, loc)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

export default function ActivityTab() {
  const { t, locale } = useI18n()
  const loc = intlLocale(locale)
  const [period, setPeriod] = useState<Period>(() => presetPeriod(30))
  const [user, setUser] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [load, setLoad] = useState<Load>({ state: 'loading', data: null })

  useEffect(() => {
    const ctrl = new AbortController()
    setLoad({ state: 'loading', data: null })
    getObsJson<ActivityResponse>(`/api/admin/observability/activity?${activityQuery({ ...period, user })}`, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return
        if (r.ok && r.body) setLoad({ state: 'ok', data: r.body })
        else setLoad({ state: obsErrorState(r.status, r.body?.code), data: null })
      })
      .catch((e) => {
        if (e?.name !== 'AbortError') setLoad({ state: 'error', data: null })
      })
    return () => ctrl.abort()
  }, [period, user, reload])

  const data = load.state === 'ok' ? load.data : null
  const chart = useMemo(
    () => (data && !isEmpty(data.totals) ? activityChartBlock(data.byDay, { title: t('obs.chart.title'), seriesLabel: t('obs.chart.series') }) : null),
    [data, t]
  )
  const when = (iso: string | null) => (iso ? new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : '—')
  const tileValue = (k: keyof ActivityTotals, v: number) => (k === 'costUsd' ? formatUsd(v, loc) : formatNumber(v, loc))

  return (
    <div className="flex flex-col gap-5">
      <PeriodPicker period={period} onChange={setPeriod} />

      {user && (
        <div data-testid="obs-drilldown" className={`${card} px-4 py-3 flex flex-wrap items-center gap-3`}>
          <div className="min-w-0 flex-1">
            <h2 className="text-body font-semibold break-all">{t('obs.drill.title', { user })}</h2>
            <p className="text-label text-[var(--muted)]">{t('obs.drill.audited')}</p>
          </div>
          <button type="button" onClick={() => setUser(null)} className={secondaryBtn}>
            <Icon.ChevronLeft size={15} /> {t('obs.drill.back')}
          </button>
        </div>
      )}

      {load.state === 'loading' ? (
        <LoadingRows label={t('obs.loading')} />
      ) : load.state === 'notAdmin' ? (
        <StatePanel icon={Icon.Shield} title={t('obs.notAdmin.title')} hint={t('obs.notAdmin.hint')} />
      ) : load.state === 'badPeriod' ? (
        <p role="status" className="text-label text-[var(--danger)]">{t('obs.badPeriod')}</p>
      ) : load.state === 'timeout' || load.state === 'error' ? (
        <StatePanel icon={Icon.AlertTriangle} role="alert" title={t(load.state === 'timeout' ? 'obs.timeout.title' : 'obs.error.title')} hint={t(load.state === 'timeout' ? 'obs.timeout.hint' : 'obs.error.hint')}>
          <button type="button" onClick={() => setReload((n) => n + 1)} className={primaryBtn}>
            <Icon.Regenerate size={15} /> {t('obs.retry')}
          </button>
        </StatePanel>
      ) : data ? (
        <>
          {isEmpty(data.totals) ? (
            <StatePanel title={t('obs.empty.title')} hint={t('obs.empty.hint')} />
          ) : (
            <>
              <section aria-label={t('obs.totals')} className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2.5">
                {TILES.map((k) => (
                  <div key={k} className={`${card} px-3 py-2.5`}>
                    <div className="text-label text-[var(--muted)]">{t(`obs.total.${k}`)}</div>
                    <div data-testid={`obs-total-${k}`} className="mt-0.5 text-title font-bold tabular-nums">
                      {tileValue(k, data.totals[k])}
                    </div>
                    {k === 'unpricedCalls' && <div className="mt-0.5 text-caption text-[var(--faint)]">{t('obs.total.unpricedHint')}</div>}
                  </div>
                ))}
              </section>

              {chart && (
                <div data-testid="obs-day-chart">
                  <ChartBlock block={chart} />
                </div>
              )}

              {!user && (
                <section aria-label={t('obs.users.title')} className={`${card} px-4 py-4`}>
                  <h2 className="text-body font-semibold">{t('obs.users.title')}</h2>
                  <p className="mt-0.5 text-label text-[var(--muted)]">{t('obs.users.hint')}</p>
                  {data.byUser.length === 0 ? (
                    <p className="mt-3 text-body text-[var(--muted)]">{t('obs.users.empty')}</p>
                  ) : (
                    <div role="region" tabIndex={0} aria-label={t('obs.users.title')} className="mt-3 overflow-x-auto">
                      <table aria-label={t('obs.users.title')} className="w-full min-w-[40rem] text-body">
                        <thead className="text-label text-[var(--muted)] border-b border-[var(--border)]">
                          <tr>
                            <th scope="col" className="px-3 py-2 text-left font-semibold">{t('obs.col.user')}</th>
                            <th scope="col" className="px-3 py-2 text-left font-semibold whitespace-nowrap">{t('obs.col.lastActive')}</th>
                            <th scope="col" className="px-3 py-2 text-right font-semibold">{t('obs.col.turns')}</th>
                            <th scope="col" className="px-3 py-2 text-right font-semibold">{t('obs.col.toolCalls')}</th>
                            <th scope="col" className="px-3 py-2 text-right font-semibold">{t('obs.col.cost')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-soft)]">
                          {data.byUser.map((u) => (
                            <tr key={u.userEmail}>
                              <td className="px-3 py-1 text-left whitespace-nowrap">
                                {userDrillable(u.userEmail) ? (
                                  <button
                                    type="button"
                                    aria-label={t('obs.users.view', { user: u.userEmail })}
                                    onClick={() => setUser(u.userEmail)}
                                    className="min-h-11 text-left underline decoration-[var(--border)] underline-offset-2 hover:decoration-current"
                                  >
                                    {u.userEmail}
                                  </button>
                                ) : (
                                  u.userEmail
                                )}
                              </td>
                              <td className="px-3 py-2 whitespace-nowrap text-[var(--muted)]">{when(u.lastActiveAt)}</td>
                              <td className="px-3 py-2 text-right tabular-nums">{formatNumber(u.turns, loc)}</td>
                              <td className="px-3 py-2 text-right tabular-nums">{formatNumber(u.toolCalls, loc)}</td>
                              <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{formatUsd(u.costUsd, loc)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                {ACTIVITY_DIMS.map((d) => (
                  <Breakdown key={d} dim={d} rows={data.breakdowns[d] ?? []} />
                ))}
              </div>
            </>
          )}

          {data.notes.length > 0 && (
            <aside data-testid="obs-notes" aria-label={t('obs.notes.title')} className="text-label text-[var(--muted)] flex flex-col gap-1">
              <p className="font-semibold">{t('obs.notes.title')}</p>
              <ul className="list-disc pl-5">
                {data.notes.map((n) => (
                  <li key={n}>{t(`obs.note.${n}`)}</li>
                ))}
              </ul>
            </aside>
          )}
        </>
      ) : null}
    </div>
  )
}
