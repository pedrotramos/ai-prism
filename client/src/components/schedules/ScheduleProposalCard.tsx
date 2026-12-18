import { useEffect, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import { nextRunText, proposalCadenceLine } from '../../lib/scheduleUi.ts'
import { acceptProposal, refusalKey } from '../../lib/scheduleProposal.ts'
import type { AcceptResult, ProposalBlock } from '../../lib/scheduleProposal.ts'
import { authorizationUnknown, classifyGrant, needsAuthorization, offlineGaps } from '../../lib/scheduleGrant.ts'
import { currentReturn, fetchGrant, openGrantWindow, redirectToGrant, useScheduleGrant, waitForGrant } from '../../lib/useScheduleGrant.ts'
import { authorizeMessageKey } from './GrantBanner.tsx'
import { renderBold } from './renderBold.tsx'

// The card the model's `propose_schedule` stages in the chat (sched-t6, design-runner.md 4.2; reworked by sched-g-t5, design-schedules-jobs.md §15.5). It shows the cadence
// label, the next run and the prompt, carries the financial notice (R12-4) and has two buttons. NOTHING is written until "Schedule" is clicked: rendering the card, in a
// new answer, a continued one, a regenerated one or an old chat, makes no write. (An actionable card reads the user's authorization once, a GET, to know whether the first
// click must open the sign-in window.)
//
// The first "Schedule" authorizes: while she has no authorization the click opens a small window SYNCHRONOUSLY inside the handler (a window opened after an await is blocked),
// saves the schedule in parallel and waits for the window's answer; on success the card says "Scheduled". A blocked window, one the user closes, or a refusal leaves the
// schedule SAVED and the card says so, with [Authorize]: the second click opens the window again, or, if it was blocked, goes through the platform in this same tab
// and comes back to this chat. Later schedules open no window.
//
// The WHOLE prompt is shown (wrapped, never clipped): it is what will run with the user's access and spend, and what the server will execute is the staged copy of it.
// Dismiss only hides the card in this browser (the persisted answer keeps the block); it never writes.

const btn = 'rounded-control min-h-10 max-md:min-h-11 px-4 text-body font-semibold inline-flex items-center justify-center disabled:opacity-50'
const dismissedKey = (id: string) => `aip.scheduleProposal.dismissed.${id}`
const savedKey = (id: string) => `aip.scheduleProposal.saved.${id}`
const store = (kind: 'local' | 'session') => (kind === 'local' ? localStorage : sessionStorage)
const read = (kind: 'local' | 'session', k: string) => {
  try {
    return store(kind).getItem(k) === '1'
  } catch {
    return false
  }
}
const write = (kind: 'local' | 'session', k: string, on: boolean) => {
  try {
    if (on) store(kind).setItem(k, '1')
    else store(kind).removeItem(k)
  } catch {
    /* private mode: for this view only */
  }
}
/** the same-tab trip back from the platform: `/?schedules_grant=ok#/chat/<id>` */
const cameBack = () => {
  try {
    return new URLSearchParams(location.search).get('schedules_grant') === 'ok'
  } catch {
    return false
  }
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'authorizing'; slow: boolean }
  | { kind: 'saved' }
  /** the schedule is saved and waits for her authorization; `why` is what happened to the window */
  | { kind: 'needsAuth'; why: 'blocked' | 'closed' | 'failed'; code?: string }
  | { kind: 'refused'; code: string }
  | { kind: 'failed' }

export default function ScheduleProposalCard({ block }: { block: ProposalBlock }) {
  const { locale, t } = useI18n()
  const app = useAssistantName()
  const readOnly = block.readOnly === true
  const [hidden, setHidden] = useState(() => read('local', dismissedKey(block.proposalId)))
  const [phase, setPhase] = useState<Phase>(() => (block.refusal ? { kind: 'refused', code: block.refusal } : cameBack() && read('session', savedKey(block.proposalId)) ? { kind: 'saved' } : { kind: 'idle' }))
  const actionable = !readOnly && !hidden && phase.kind !== 'refused' && phase.kind !== 'saved'
  const grant = useScheduleGrant(actionable)
  const cancelWait = useRef<(() => void) | null>(null)
  /** the window was closed on purpose because her authorization turned out to be active already: its "closed" is not a failure */
  const superseded = useRef(false)
  useEffect(() => () => cancelWait.current?.(), [])
  useEffect(() => {
    if (phase.kind === 'saved' && cameBack()) {
      write('session', savedKey(block.proposalId), false)
      try {
        const u = new URL(location.href)
        u.searchParams.delete('schedules_grant')
        history.replaceState(history.state, '', u.pathname + (u.search || '') + u.hash)
      } catch {
        /* the param stays; harmless */
      }
    }
  }, [phase.kind, block.proposalId])
  if (hidden) return null

  const tz = block.cadence?.tz || 'UTC'
  const nextRun = block.nextRunAt ? nextRunText(block.nextRunAt, tz, locale, t) : null
  // the "Agendado. Próxima execução hoje às 15:00" line already sits under a card that names the zone
  const nextRunShort = block.nextRunAt ? nextRunText(block.nextRunAt, tz, locale, t, new Date(), false) : null
  const cadenceLine = block.cadence ? proposalCadenceLine(block.cadence, t) : block.cadenceLabel

  /** The wait starts at the click (an answer that comes before the save is not lost); the returned function settles the card once the window has answered. */
  const startWait = (win: Window, tabId: string) => {
    const w = waitForGrant(tabId, win, () => setPhase((p) => (p.kind === 'authorizing' ? { kind: 'authorizing', slow: true } : p)))
    cancelWait.current = w.cancel
    return async () => {
      const o = await w.promise
      cancelWait.current = null
      if (superseded.current) return
      if (o.kind === 'ok') {
        setPhase({ kind: 'saved' })
        void grant.reload()
      } else setPhase(o.kind === 'failed' ? { kind: 'needsAuth', why: 'failed', code: o.code } : { kind: 'needsAuth', why: 'closed' })
    }
  }

  const accept = () => {
    // synchronously, before any await: this is what keeps the browser from blocking the window. Her authorization may still be UNKNOWN (the first read is in flight):
    // the window opens anyway and is closed again below if she turns out to be authorized already
    const unknown = authorizationUnknown(grant.ui)
    const opened = needsAuthorization(grant.ui) || unknown ? openGrantWindow() : null
    superseded.current = false
    setPhase(opened?.win ? { kind: 'authorizing', slow: false } : { kind: 'saving' })
    if (unknown && opened?.win) {
      const win = opened.win
      void fetchGrant()
        .then((v) => {
          const k = classifyGrant(v).kind
          if (k === 'active' || k === 'expiring') {
            superseded.current = true
            try {
              win.close()
            } catch {
              /* already gone */
            }
            cancelWait.current?.()
          }
        })
        .catch(() => {})
    }
    void (async () => {
      const finishWait = opened?.win ? startWait(opened.win, opened.tabId) : null
      const r: AcceptResult = await acceptProposal(block)
      if (r.kind === 'refused') {
        cancelWait.current?.()
        return setPhase({ kind: 'refused', code: r.code })
      }
      if (r.kind === 'failed') {
        cancelWait.current?.()
        return setPhase({ kind: 'failed' })
      }
      write('session', savedKey(block.proposalId), true)
      if (opened && !opened.win) {
        // blocked while her state was unknown: if she is authorized already there is nothing to authorize
        if (unknown) {
          const k = await fetchGrant().then((v) => classifyGrant(v).kind, () => null)
          if (k === 'active' || k === 'expiring') return setPhase(r.needsActivation ? { kind: 'needsAuth', why: 'closed' } : { kind: 'saved' })
        }
        return setPhase({ kind: 'needsAuth', why: 'blocked' })
      }
      if (finishWait) {
        await finishWait()
        if (!superseded.current) return
      }
      // she already had an authorization: the server says whether it could start the schedule
      setPhase(r.needsActivation ? { kind: 'needsAuth', why: 'closed' } : { kind: 'saved' })
    })()
  }
  /** [Authorize] on a saved schedule: no second write */
  const authorize = () => {
    if (phase.kind === 'needsAuth' && phase.why === 'blocked') {
      write('session', savedKey(block.proposalId), true)
      return redirectToGrant(currentReturn())
    }
    const { win, tabId } = openGrantWindow()
    if (!win) return setPhase({ kind: 'needsAuth', why: 'blocked' })
    setPhase({ kind: 'authorizing', slow: false })
    void startWait(win, tabId)()
  }
  const dismiss = () => {
    write('local', dismissedKey(block.proposalId), true)
    setHidden(true)
  }

  const needs = needsAuthorization(grant.ui) // known only: the small print never flickers in while the read is in flight
  const gaps = offlineGaps(block)
  // §15.5's "Usa busca na web." is said only when the proposal's turn used web search (the server's optional `tools`); every card says the cost line
  const usesWebSearch = Array.isArray(block.tools) && block.tools.includes('web_search')
  const gapTools = gaps.tools.map((x) => t(`schedules.tool.${x}`))
  const open = !readOnly && (phase.kind === 'idle' || phase.kind === 'saving' || phase.kind === 'failed')
  const problem = phase.kind === 'needsAuth' ? authorizeMessageKey(phase.why === 'failed' ? { kind: 'failed', code: phase.code ?? '' } : { kind: phase.why }) : null

  return (
    <section data-testid="schedule-proposal" data-block="schedule-proposal" aria-label={t('schedules.proposal.title')} className="rounded-card border border-border bg-raised px-4 py-3 my-3 space-y-3">
      <div className="flex items-start gap-3">
        <span aria-hidden className="grid place-items-center shrink-0 w-8 h-8 rounded-control text-info bg-info-soft">
          <Icon.Clock size={16} />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-body font-semibold text-fg">{t('schedules.proposal.heading')}</div>
          {block.name && <div className="text-label text-muted break-words">{block.name}</div>}
        </div>
      </div>
      {block.prompt && (
        <div>
          <div className="text-label text-muted">{t('schedules.proposal.prompt')}</div>
          <p className="text-body text-fg whitespace-pre-wrap break-words mt-0.5">{block.prompt}</p>
        </div>
      )}
      {cadenceLine && (
        <div>
          <div className="text-label text-muted">{t('schedules.proposal.frequency')}</div>
          <p className="text-body font-semibold text-fg mt-0.5">{cadenceLine}</p>
        </div>
      )}
      {nextRun && (
        <div className="text-label text-muted">
          {t('schedules.proposal.nextRun')}: <span className="text-fg font-semibold">{nextRun}</span>
        </div>
      )}
      <p data-testid="schedule-proposal-notice" className="text-label text-muted">
        {usesWebSearch && `${t('schedules.proposal.noticeWeb')} `}
        {t('schedules.proposal.notice')}
      </p>
      {!readOnly && gaps.tools.length > 0 && (
        <p data-testid="schedule-offline-gap" className="text-label text-muted">
          {gaps.tools.includes('genie_one') && gaps.genieSpaces ? t('schedules.grant.gap.genieSpaces', { app }) : t('schedules.grant.gap.intro', { app, tools: gapTools.join(', ') })}
        </p>
      )}
      {open && needs && (
        <>
          <p data-testid="schedule-grant-scope" className="text-label text-muted">
            {t('schedules.grant.scopeNote')}
          </p>
          <p data-testid="schedule-grant-consent" className="text-label text-muted">
            {t('schedules.grant.consent', { app })}
          </p>
        </>
      )}
      {readOnly && <p className="text-label text-muted">{t('schedules.proposal.readOnly')}</p>}
      {phase.kind === 'refused' && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {t(refusalKey(phase.code))}
        </p>
      )}
      {phase.kind === 'failed' && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {t('schedules.proposal.failed')}
        </p>
      )}
      {phase.kind === 'authorizing' && (
        <p role="status" className="text-label font-medium text-fg">
          {phase.slow ? t('schedules.grant.confirmWindow') : t('schedules.grant.authorizing')}
        </p>
      )}
      {phase.kind === 'needsAuth' && problem && (
        <p role="alert" className="text-label text-fg">
          {t(problem, { app })}
        </p>
      )}
      {phase.kind === 'saved' && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-label font-medium text-fg inline-flex items-center gap-1.5">
            <Icon.Check size={14} className="text-success shrink-0" />
            <span>{renderBold(nextRunShort ? t('schedules.grant.done', { when: nextRunShort }) : t('schedules.grant.doneNoNext'))}</span>
          </p>
          <button type="button" onClick={() => (location.hash = '#/schedules')} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
            {t('schedules.grant.viewSchedules')}
          </button>
        </div>
      )}
      {!readOnly && (open || phase.kind === 'refused' || phase.kind === 'needsAuth') && (
        <div className="flex flex-wrap justify-end gap-2">
          {phase.kind !== 'needsAuth' && (
            <button type="button" onClick={dismiss} disabled={phase.kind === 'saving'} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
              {t('schedules.proposal.dismiss')}
            </button>
          )}
          {open && (
            <button type="button" onClick={accept} disabled={phase.kind === 'saving'} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110`}>
              {phase.kind === 'saving' ? t('schedules.proposal.saving') : t('schedules.proposal.accept')}
            </button>
          )}
          {phase.kind === 'needsAuth' && (
            <button type="button" onClick={authorize} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110`}>
              {t('schedules.grant.authorize')}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
