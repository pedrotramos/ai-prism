import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { offCardKeys } from '../../lib/scheduleOffCard.ts'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import Pager from '../Pager.tsx'
import { pageCount } from '../../../../shared/pagination.ts'
import { useI18n } from '../../lib/i18n.tsx'
import { clearResumeIntent, setResumeIntent, takeResumeIntent } from '../../lib/resumeIntent.ts'
import { fetchGrant, revokeGrant, useGrantAuthorize, useScheduleGrant } from '../../lib/useScheduleGrant.ts'
import type { AuthorizeState } from '../../lib/useScheduleGrant.ts'
import { useAssistantName } from '../../lib/branding.tsx'
import { RUNS_PAGE_SIZE, ScheduleApiError, schedulesApi } from '../../lib/schedulesApi.ts'
import type { RunItem, ScheduleItem } from '../../lib/schedulesApi.ts'
import { cadenceLabel, canRunNow, errorKeyOf, runReasonKey, runStatusKey, runTone, scheduleState } from '../../lib/scheduleUi.ts'
import type { RunTone } from '../../lib/scheduleUi.ts'
import { formatInstant } from '../agents/agentsLogic.ts'
import { ConfirmDialog, ghostBtn } from '../projects/ui.tsx'
import GrantBanner, { authorizeMessageKey, formatGrantDate } from './GrantBanner.tsx'
import ScheduleEditDialog from './ScheduleEditDialog.tsx'

/** Why a Resume that asked for an authorization did not go through (the schedule stays paused). null while it is still going or untouched. */
function resumeProblemKey(a: AuthorizeState): string | null {
  if (a.kind === 'closed' || (a.kind === 'failed' && a.code !== 'grant_identity_mismatch')) return 'schedules.resume.stillPaused'
  return authorizeMessageKey(a)
}

const Dot = ({ label }: { label: string }) => <span data-testid="unread-dot" role="img" aria-label={label} className="inline-block w-2 h-2 shrink-0 rounded-full bg-[var(--accent)]" />

// The status of a run: a small dot AND its word (the dot never carries the meaning alone: it is hidden from assistive technology and the word is always there). The color is a
// theme token: green for a success, red for a failure, muted for the rest (skipped, running, waiting).
const TONE_BG: Record<RunTone, string> = { success: 'bg-[var(--success)]', failed: 'bg-[var(--danger)]', neutral: 'bg-[var(--faint)]' }
function RunStatus({ status, errorCode, testId, reasonTestId }: { status: string; errorCode?: string | null; testId?: string; reasonTestId: string }) {
  const { t } = useI18n()
  const tone = runTone(status)
  return (
    <>
      <span data-testid={testId} className="inline-flex items-center gap-1.5 text-[var(--text)]">
        <span data-testid="run-dot" data-tone={tone} aria-hidden="true" className={`inline-block w-2 h-2 shrink-0 rounded-full ${TONE_BG[tone]}`} />
        {t(runStatusKey(status))}
      </span>
      {tone === 'failed' && (
        <span data-testid={reasonTestId} className="text-[var(--muted)]">
          {t(runReasonKey(errorCode))}
        </span>
      )}
    </>
  )
}

interface Props {
  onOpenChat: (sessionId: string) => void
  onBack: () => void
  onOpenMenu: () => void
  /** the administrator sees one note when the schedules setup is missing (never a user banner) */
  isAdmin?: boolean
}
type Notice = { tone: 'ok' | 'error'; text: string } | null

// #/schedules, "Meus agendamentos" (design-schedules-jobs.md 5.5, 6.2, 15.5): the user's own scheduled tasks. It is the page's <main>. Her authorization (sched-g-t5:
// useScheduleGrant, GrantBanner) decides what is offered: the banners (renew, expiring, turned off), "Desativar", and the disabled state when the administrator has not
// configured schedules (D63). The list comes from the owner-scoped routes, so nothing here can see another user's schedule. An administrator's pause is shown and cannot be changed.
export default function SchedulesPage({ onOpenChat, onBack, onOpenMenu, isAdmin = false }: Props) {
  const { t, locale } = useI18n()
  const titleId = useId()
  const appName = useAssistantName()
  const { ui, reload, setView } = useScheduleGrant()
  const [turnOff, setTurnOff] = useState(false)
  const [turningOff, setTurningOff] = useState(false)
  const [items, setItems] = useState<ScheduleItem[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [editing, setEditing] = useState<ScheduleItem | null>(null)
  const [deleting, setDeleting] = useState<ScheduleItem | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [openRuns, setOpenRuns] = useState<string | null>(null)
  const [runs, setRuns] = useState<RunItem[] | null>(null)
  const [runsPage, setRunsPage] = useState(1)
  const [runsTotal, setRunsTotal] = useState(0)
  // the schedule whose Resume is waiting for an authorization: shown on its row, and resumed once the authorization succeeds (never when it fails or is cancelled)
  const [pendingResume, setPendingResume] = useState<string | null>(null)
  const resumeAfterAuth = useRef<string | null>(null)

  const off = ui?.kind === 'feature_off' || ui?.kind === 'admin_off' || ui?.kind === 'not_configured'
  const listable = ui != null && !off && ui.kind !== 'unavailable'
  // an administrator on "not configured" is told whether users' schedules exist (sched-k4 D3): the list is read for her too, and only for that
  const countOwn = ui?.kind === 'not_configured' && isAdmin
  const offKeys = ui ? offCardKeys({ kind: ui.kind, isAdmin, hasSchedules: (items?.length ?? 0) > 0 }) : null

  const load = useCallback(async () => {
    try {
      setItems(await schedulesApi.list())
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])
  useEffect(() => {
    if (listable || countOwn) void load()
  }, [listable, countOwn, load])
  // One resume at a time per schedule, latched until the request settles (a double click, or a click while the post-authorization resume is in flight, is one request).
  const resuming = useRef(new Set<string>())
  const resumeNow = useCallback(
    async (id: string) => {
      if (resuming.current.has(id)) return
      resuming.current.add(id)
      setBusyId(id)
      try {
        await schedulesApi.resume(id)
        setPendingResume(null)
        setNotice(null)
      } catch (e) {
        setNotice({ tone: 'error', text: t(errorKeyOf(e instanceof ScheduleApiError ? e.code : undefined)) })
      } finally {
        resuming.current.delete(id)
        setBusyId(null)
      }
      await load()
    },
    [load, t]
  )
  // a finished authorization resumes her schedules on the server: read both again
  const [renewed, setRenewed] = useState<string | null>(null)
  const wasOverRef = useRef(false)
  wasOverRef.current = ui?.kind === 'expiring' || ui?.kind === 'invalid'
  const authorized = useCallback(() => {
    const renewing = wasOverRef.current
    void (async () => {
      try {
        const v = await fetchGrant()
        setView(v)
        // a renewal restarts the 365 days: she is told until when
        if (renewing && v.sessionExpiresAt) setRenewed(formatGrantDate(v.sessionExpiresAt, locale))
      } catch {
        void reload()
      }
    })()
    const id = resumeAfterAuth.current
    resumeAfterAuth.current = null
    clearResumeIntent()
    // the authorization worked: now (and only now) the schedule resumes
    if (id) void resumeNow(id)
    else void load()
  }, [reload, load, setView, locale, resumeNow])
  const { state: auth, authorize } = useGrantAuthorize(authorized)
  // an authorization that ended without success: the intent dies (the message stays on the row)
  useEffect(() => {
    if (auth.kind === 'closed' || auth.kind === 'failed') {
      resumeAfterAuth.current = null
      clearResumeIntent()
    }
  }, [auth.kind])
  // back from the same-tab redirect with an authorization: the schedule she asked to resume resumes now (the server re-checks the owner and the grant)
  const intentChecked = useRef(false)
  useEffect(() => {
    // once per page load, when the list and her authorization are both known (an intent set LATER, by a click on this page, is the popup path's and is never taken here)
    if (intentChecked.current || !items || !ui || ui.kind === 'unavailable') return
    intentChecked.current = true
    if (ui.kind !== 'active' && ui.kind !== 'expiring') return clearResumeIntent()
    const id = takeResumeIntent()
    if (id && items.some((i) => i.id === id && i.status === 'paused_user')) void resumeNow(id)
  }, [items, ui?.kind, resumeNow])
  const authorizeFor = (id: string) => {
    resumeAfterAuth.current = id
    setResumeIntent(id) // survives the same-tab redirect of a blocked window
    setPendingResume(id)
    setNotice(null)
    authorize()
  }
  // the banner's own button authorizes without a resume intent
  const authorizeOnly = () => {
    resumeAfterAuth.current = null
    clearResumeIntent()
    setPendingResume(null)
    authorize()
  }
  const onResume = (item: ScheduleItem) => {
    // no usable grant as far as this view knows: ask for it first (inside the click, so the window is not blocked); the server enforces it too (409 grant_required)
    if (resuming.current.has(item.id)) return
    if (grantKind !== 'active') return authorizeFor(item.id)
    resuming.current.add(item.id)
    void act(item, () => schedulesApi.resume(item.id), undefined, true).finally(() => resuming.current.delete(item.id))
  }

  const loadRuns = useCallback(async (id: string, page = 1) => {
    setRuns(null)
    setRunsPage(page)
    try {
      const r = await schedulesApi.runs(id, page)
      // the last page emptied meanwhile (runs deleted): step back to the new last page
      if (r.runs.length === 0 && page > 1 && r.total > 0) return void (await loadRuns(id, pageCount(r.total, RUNS_PAGE_SIZE)))
      setRuns(r.runs)
      setRunsTotal(r.total)
    } catch {
      setRuns([])
      setRunsTotal(0)
    }
  }, [])

  const act = async (item: ScheduleItem, fn: () => Promise<unknown>, ok?: string, resuming = false, firstPage = false) => {
    setBusyId(item.id)
    setNotice(null)
    try {
      await fn()
      if (ok) setNotice({ tone: 'ok', text: t(ok) })
      await load()
      if (openRuns === item.id) void loadRuns(item.id, firstPage ? 1 : runsPage) // a new run lands on page 1 (newest first)
    } catch (e) {
      if (resuming && e instanceof ScheduleApiError && e.code === 'grant_required') {
        // a stale view of the grant: the server says there is none. Read it again and start the authorization (this click is no longer the browser's user gesture, so a blocked window is told)
        void reload()
        authorizeFor(item.id)
        return
      }
      setNotice({ tone: 'error', text: t(errorKeyOf(e instanceof ScheduleApiError ? e.code : undefined)) })
      if (e instanceof ScheduleApiError && (e.code === 'admin_paused' || e.code === 'not_found')) await load()
    } finally {
      setBusyId(null)
    }
  }
  const toggleRuns = (id: string) => {
    if (openRuns === id) return setOpenRuns(null)
    setOpenRuns(id)
    void loadRuns(id, 1)
  }
  const doTurnOff = async () => {
    setTurningOff(true)
    try {
      setView(await revokeGrant())
      setTurnOff(false)
      setNotice({ tone: 'ok', text: t('schedules.grant.disabled') })
      await load()
    } catch {
      setTurnOff(false)
      setNotice({ tone: 'error', text: t('schedules.turnOff.failed') })
    } finally {
      setTurningOff(false)
    }
  }
  const grantKind = ui?.kind === 'active' || ui?.kind === 'expiring' ? 'active' : 'other'
  const canTurnOff = ui?.kind === 'active' || ui?.kind === 'expiring' || ui?.kind === 'invalid' || ui?.kind === 'quiet'
  const hasPaused = (items ?? []).some((i) => i.status === 'paused_system')
  const when = (iso: string | null, tz: string) => formatInstant(iso, tz, locale)
  const small = 'min-h-9 px-3 text-label'

  return (
    <main aria-labelledby={titleId} data-testid="schedules-page" className="flex-1 flex flex-col min-w-0 overflow-hidden">
      <header className="shrink-0 flex items-center gap-2 px-3 min-[761px]:px-6 h-[var(--topbar-h)] border-b border-[var(--border-soft)] bg-[var(--surface)]">
        <button type="button" onClick={onOpenMenu} className="min-[761px]:hidden w-11 h-11 -ml-1 grid place-items-center rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')}>
          <Icon.Menu size={20} />
        </button>
        <button type="button" onClick={onBack} className="max-[760px]:hidden w-11 h-11 -ml-1 grid place-items-center rounded-control hover:bg-[var(--surface-3)] text-[var(--muted)] hover:text-[var(--text)]" aria-label={t('history.back')} title={t('history.back')}>
          <Icon.ChevronLeft size={20} />
        </button>
        <h1 id={titleId} className="font-semibold text-title flex items-center gap-2">
          <Icon.Clock size={18} /> {t('schedules.page.title')}
        </h1>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl w-full mx-auto px-4 md:px-6 py-5 flex flex-col gap-3">
          <GrantBanner ui={ui} hasPaused={hasPaused} auth={auth} onAuthorize={authorizeOnly} />
          {canTurnOff && (
            <div className="flex justify-end">
              <button type="button" onClick={() => setTurnOff(true)} className={`${ghostBtn} min-h-9 px-3 text-label`}>
                {t('schedules.grant.turnOffButton')}
              </button>
            </div>
          )}
          {renewed && (
            <p data-testid="grant-renewed" role="status" className="text-label rounded-control border border-[var(--border)] text-[var(--text)] bg-[var(--surface-2)] px-3 py-2">
              {t('schedules.grant.renewed', { date: renewed })}
            </p>
          )}
          {notice && (
            <p role={notice.tone === 'error' ? 'alert' : 'status'} className={`text-label rounded-control border px-3 py-2 ${notice.tone === 'error' ? 'border-[var(--danger)] text-[var(--danger)]' : 'border-[var(--border)] text-[var(--text)] bg-[var(--surface-2)]'}`}>
              {notice.text}
            </p>
          )}

          {!ui && <Skeleton className="h-24 w-full" />}
          {offKeys && (
            <section data-testid="schedules-off" className="rounded-card border border-[var(--border)] bg-[var(--surface-2)] p-5 text-body text-[var(--muted)]">
              {offKeys.map((k) => t(k)).join(' ')}
            </section>
          )}
          {ui?.kind === 'unavailable' && (
            <section role="alert" className="rounded-card border border-[var(--border)] bg-[var(--surface-2)] p-5 flex flex-wrap items-center justify-between gap-3">
              <span className="text-body text-[var(--muted)]">{t('schedules.row.unavailable')}</span>
              <button type="button" onClick={() => void reload()} className={ghostBtn}>
                {t('schedules.retry')}
              </button>
            </section>
          )}
          {listable && items === null && !loadFailed && <Skeleton className="h-24 w-full" />}
          {listable && loadFailed && (
            <section role="alert" className="rounded-card border border-[var(--border)] bg-[var(--surface-2)] p-5 flex flex-wrap items-center justify-between gap-3">
              <span className="text-body text-[var(--muted)]">{t('schedules.list.failed')}</span>
              <button type="button" onClick={() => void load()} className={ghostBtn}>
                {t('schedules.retry')}
              </button>
            </section>
          )}
          {listable && items && items.length === 0 && (
            <section className="rounded-card border border-dashed border-[var(--border)] p-6 text-center space-y-1">
              <p className="text-body font-semibold">{t('schedules.empty.title')}</p>
              <p className="text-label text-[var(--muted)]">{t('schedules.empty.hint')}</p>
            </section>
          )}

          {listable && items && items.length > 0 && (
            <ul className="flex flex-col gap-3">
              {items.map((it) => {
                const st = scheduleState(it.status)
                const tz = it.cadence.tz
                const busy = busyId === it.id
                // paused by the system with no usable authorization: Resume would not run anything, so she is offered the authorization instead (her own pause stays hers to undo)
                const needsAuth = it.status === 'paused_system' && grantKind !== 'active'
                return (
                  <li key={it.id} data-testid="schedule-row" className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h2 className="text-body font-semibold flex items-center gap-2 min-w-0">
                          <span className="truncate">{it.name}</span>
                          {it.unread > 0 && <Dot label={t('schedules.unread')} />}
                        </h2>
                        <p className="text-label text-[var(--muted)]">{cadenceLabel(it.cadence, t)}</p>
                      </div>
                      <span data-testid="schedule-state" className="text-caption rounded-full border border-[var(--border)] px-2 py-0.5 text-[var(--muted)]">
                        {t(st.key)}
                      </span>
                    </div>
                    <dl className="text-label text-[var(--muted)] grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 items-baseline">
                      <div data-testid="schedule-next-run" className="contents">
                        <dt>{t('schedules.nextRun')}</dt>
                        <dd className="text-[var(--text)] tabular-nums">{it.nextRunAt ? <time dateTime={it.nextRunAt}>{when(it.nextRunAt, tz)}</time> : t('schedules.noNextRun')}</dd>
                      </div>
                      <div data-testid="schedule-last-run" className="contents">
                        <dt>{t('schedules.lastRun')}</dt>
                        <dd className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0">
                        {it.lastRunAt && it.lastRunStatus ? (
                          <>
                            <time dateTime={it.lastRunAt} className="text-[var(--text)] tabular-nums">
                              {when(it.lastRunAt, tz)}
                            </time>
                            <RunStatus status={it.lastRunStatus} errorCode={it.lastRunErrorCode} testId="schedule-last-status" reasonTestId="schedule-last-reason" />
                            {it.lastRunSessionId && (
                              <button type="button" onClick={() => onOpenChat(it.lastRunSessionId!)} className="underline underline-offset-2 hover:text-[var(--text)]">
                                {t('schedules.history.open')}
                              </button>
                            )}
                          </>
                        ) : (
                          <span data-testid="schedule-last-status">{t('schedules.neverRan')}</span>
                        )}
                        </dd>
                      </div>
                    </dl>
                    {st.readOnly && <p className="text-label text-[var(--muted)]">{t('schedules.adminPaused.note')}</p>}
                    {it.status === 'paused_system' && (it.disabledReason || needsAuth) && <p className="text-label text-[var(--muted)]">{t(needsAuth ? 'schedules.grant.pausedNote' : 'schedules.systemPaused.note')}</p>}
                    {st.canResume && !needsAuth && grantKind !== 'active' && pendingResume !== it.id && (
                      <p data-testid="schedule-resume-hint" className="text-label text-[var(--muted)]">
                        {t('schedules.resume.needsAuthHint')}
                      </p>
                    )}
                    {pendingResume === it.id && (
                      <p data-testid="schedule-resume-auth" role="status" className="text-label text-[var(--muted)]">
                        {auth.kind === 'waiting' ? t('schedules.resume.waiting') : resumeProblemKey(auth) ? t(resumeProblemKey(auth)!, { app: appName }) : t('schedules.resume.needsAuthHint')}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2 pt-1">
                      {st.canPause && (
                        <button type="button" disabled={busy} onClick={() => void act(it, () => schedulesApi.pause(it.id))} className={`${ghostBtn} ${small}`}>
                          {t('schedules.action.pause')}
                        </button>
                      )}
                      {st.canResume && !needsAuth && (
                        <button type="button" data-testid="schedule-resume" disabled={busy || (auth.kind === 'waiting' && pendingResume === it.id)} onClick={() => onResume(it)} className={`${ghostBtn} ${small}`}>
                          {t('schedules.action.resume')}
                        </button>
                      )}
                      {st.canResume && needsAuth && (
                        <button type="button" disabled={auth.kind === 'waiting'} onClick={authorize} className={`${ghostBtn} ${small}`}>
                          {t('schedules.grant.authorize')}
                        </button>
                      )}
                      {canRunNow(it.status, grantKind) && (
                        <button type="button" disabled={busy} onClick={() => void act(it, () => schedulesApi.runNow(it.id), 'schedules.runRequested', false, true)} className={`${ghostBtn} ${small}`}>
                          {t('schedules.action.runNow')}
                        </button>
                      )}
                      {st.canEdit && (
                        <button type="button" disabled={busy} onClick={() => setEditing(it)} className={`${ghostBtn} ${small}`}>
                          {t('schedules.action.edit')}
                        </button>
                      )}
                      <button type="button" aria-expanded={openRuns === it.id} onClick={() => toggleRuns(it.id)} className={`${ghostBtn} ${small}`}>
                        {t('schedules.action.history')}
                      </button>
                      <button type="button" disabled={busy} onClick={() => setDeleting(it)} className={`${ghostBtn} ${small} ml-auto`}>
                        {t('schedules.action.delete')}
                      </button>
                    </div>
                    {openRuns === it.id && (
                      <div className="border-t border-[var(--border-soft)] pt-2">
                        {runs === null ? (
                          <Skeleton className="h-10 w-full" />
                        ) : runs.length === 0 ? (
                          <p className="text-label text-[var(--muted)]">{t('schedules.history.empty')}</p>
                        ) : (
                          <ul className="flex flex-col divide-y divide-[var(--border-soft)]">
                            {runs.map((r) => (
                              <li key={r.id} data-testid="run-item" className="flex flex-wrap items-center justify-between gap-2 py-2">
                                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-label min-w-0">
                                  {r.unread && <Dot label={t('schedules.unread')} />}
                                  <time dateTime={r.slotAt} className="tabular-nums">
                                    {when(r.slotAt, tz)}
                                  </time>
                                  <RunStatus status={r.status} errorCode={r.errorCode} reasonTestId="run-reason" />
                                </span>
                                {r.sessionId && (
                                  <button type="button" onClick={() => onOpenChat(r.sessionId!)} className={`${ghostBtn} ${small}`}>
                                    {t('schedules.history.open')}
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                        {runs !== null && <Pager page={runsPage} pages={pageCount(runsTotal, RUNS_PAGE_SIZE)} onPage={(p) => void loadRuns(it.id, p)} testId="runs-pager" />}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>

      {editing && (
        <ScheduleEditDialog
          item={editing}
          onClose={() => setEditing(null)}
          onSaved={(s) => {
            setItems((l) => (l ?? []).map((x) => (x.id === s.id ? s : x)))
            setEditing(null)
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={t('schedules.delete.title')}
          body={t('schedules.delete.body', { name: deleting.name })}
          confirmLabel={t('common.delete')}
          busy={busyId === deleting.id}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const d = deleting
            setDeleting(null)
            void act(d, () => schedulesApi.remove(d.id))
          }}
        />
      )}
      {turnOff && <ConfirmDialog title={t('schedules.turnOff.title')} body={t('schedules.turnOff.body')} confirmLabel={t('schedules.turnOff.confirm')} busy={turningOff} onCancel={() => setTurnOff(false)} onConfirm={() => void doTurnOff()} />}
    </main>
  )
}
