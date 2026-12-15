import { useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { acceptProposal, refusalKey } from '../../lib/scheduleProposal.ts'
import type { AcceptResult, ProposalBlock } from '../../lib/scheduleProposal.ts'
import { useBridgeState } from '../../lib/useBridgeState.ts'
import ActivationDialog from './ActivationDialog.tsx'

// The card the model's `propose_schedule` stages in the chat (sched-t6, design-runner.md 4.2, design-schedules-jobs.md 14.3 T6). It shows the cadence label, the
// next run and the prompt, carries the financial notice (R12-4) and has two buttons. NOTHING is written until "Schedule" is clicked: rendering the card, in a
// new answer, a continued one, a regenerated one or an old chat, makes no request. While the owner has not activated scheduled tasks the click saves the
// schedule paused and opens the activation dialog (T4); the user resumes it on her page once it is on.
//
// The WHOLE prompt is shown (wrapped, never clipped): it is what will run with the user's access and spend, and what the server will execute is the staged copy of it.
// Dismiss only hides the card in this browser (the persisted answer keeps the block); it never writes.

const btn = 'rounded-control min-h-10 max-md:min-h-11 px-4 text-body font-semibold inline-flex items-center justify-center disabled:opacity-50'
const dismissedKey = (id: string) => `aip.scheduleProposal.dismissed.${id}`
const wasDismissed = (id: string) => {
  try {
    return localStorage.getItem(dismissedKey(id)) === '1'
  } catch {
    return false
  }
}

/** Mounted only once the dialog is needed, so a card that is merely read never asks the server about the bridge. */
function ActivationHost({ onClose }: { onClose: () => void }) {
  const [watchKey, setWatchKey] = useState<number | null>(null)
  const { view, ui, timedOut } = useBridgeState(watchKey)
  return (
    <ActivationDialog view={view} ui={ui} watching={watchKey !== null} timedOut={timedOut} onOpened={() => setWatchKey((k) => (k ?? 0) + 1)} onRetry={() => setWatchKey((k) => (k ?? 0) + 1)} onClose={onClose} />
  )
}

type Phase = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; paused: boolean } | { kind: 'refused'; code: string } | { kind: 'failed' }

export default function ScheduleProposalCard({ block }: { block: ProposalBlock }) {
  const { locale, t } = useI18n()
  const [phase, setPhase] = useState<Phase>(block.refusal ? { kind: 'refused', code: block.refusal } : { kind: 'idle' })
  const [hidden, setHidden] = useState(() => wasDismissed(block.proposalId))
  const [dialog, setDialog] = useState(false)
  if (hidden) return null

  const nextRun = block.nextRunAt
    ? (() => {
        try {
          return new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short', timeZone: block.cadence?.tz || 'UTC' }).format(new Date(block.nextRunAt))
        } catch {
          return block.nextRunAt
        }
      })()
    : null

  const accept = async () => {
    setPhase({ kind: 'saving' })
    const r: AcceptResult = await acceptProposal(block)
    if (r.kind === 'created' || r.kind === 'exists') {
      setPhase({ kind: 'saved', paused: r.needsActivation })
      if (r.needsActivation) setDialog(true)
    } else if (r.kind === 'refused') setPhase({ kind: 'refused', code: r.code })
    else setPhase({ kind: 'failed' })
  }
  const dismiss = () => {
    try {
      localStorage.setItem(dismissedKey(block.proposalId), '1')
    } catch {
      /* private mode: hidden for this view only */
    }
    setHidden(true)
  }
  const readOnly = block.readOnly === true
  const open = !readOnly && (phase.kind === 'idle' || phase.kind === 'saving' || phase.kind === 'failed')

  return (
    <section data-testid="schedule-proposal" data-block="schedule-proposal" aria-label={t('schedules.proposal.title')} className="rounded-card border border-border bg-raised px-4 py-3 my-3 space-y-3">
      <div className="flex items-start gap-3">
        <span aria-hidden className="grid place-items-center shrink-0 w-8 h-8 rounded-control text-info bg-info-soft">
          <Icon.Clock size={16} />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-body font-semibold text-fg break-words">{block.name}</div>
          {block.cadenceLabel && <div className="text-body text-fg">{block.cadenceLabel}</div>}
          {nextRun && (
            <div className="text-label text-muted">
              {t('schedules.proposal.nextRun')}: {nextRun}
            </div>
          )}
        </div>
      </div>
      {block.prompt && (
        <div>
          <div className="text-label text-muted">{t('schedules.proposal.prompt')}</div>
          <p className="text-body text-fg whitespace-pre-wrap break-words mt-0.5">{block.prompt}</p>
        </div>
      )}
      <p data-testid="schedule-proposal-notice" className="text-label text-muted">
        {t('schedules.proposal.notice')}
      </p>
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
      {phase.kind === 'saved' && (
        <p role="status" className="text-label font-medium text-fg inline-flex items-center gap-1.5">
          <Icon.Check size={14} className="text-success" />
          {phase.paused ? t('schedules.proposal.donePaused') : t('schedules.proposal.done')}
        </p>
      )}
      {!readOnly && (open || phase.kind === 'refused') && (
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={dismiss} disabled={phase.kind === 'saving'} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)]`}>
            {t('schedules.proposal.dismiss')}
          </button>
          {open && (
            <button type="button" onClick={() => void accept()} disabled={phase.kind === 'saving'} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110`}>
              {phase.kind === 'saving' ? t('schedules.proposal.saving') : t('schedules.proposal.accept')}
            </button>
          )}
        </div>
      )}
      {dialog && <ActivationHost onClose={() => setDialog(false)} />}
    </section>
  )
}
