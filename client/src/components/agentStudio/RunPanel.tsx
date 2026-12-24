import { useEffect, useId, useRef } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import { formatMs } from './studioLogic.ts'
import type { Graph, RunState } from './studioLogic.ts'

// The run panel: the input, the live steps (each with its active and waiting time), the approval prompt, and the output. The run reads the version
// named at the top (the published one, or the one picked in Versions); a draft that was not published says so instead of running something else quietly.

interface Props {
  run: RunState
  graph: Graph
  input: string
  onInput: (v: string) => void
  /** the version a run executes, null when none is published */
  version: number | null
  /** the version was picked in Versions (else it is the latest saved) */
  picked: boolean
  /** the canvas has changes the run would not see: Run saves them first as the next version */
  saveFirst: boolean
  busy: boolean
  problem: string | null
  onRun: () => void
  onCancel: () => void
  onDecision: (d: 'approve' | 'reject') => void
  onSelectNode: (id: string) => void
}

const money = (v: number) => (v < 0.01 ? '< $0.01' : `$${v.toFixed(2)}`)

export default function RunPanel({ run, graph, input, onInput, version, picked, saveFirst, busy, problem, onRun, onCancel, onDecision, onSelectNode }: Props) {
  const t = useT()
  const uid = useId()
  const live = run.status === 'running' || run.status === 'awaiting_approval'
  const approvalRef = useRef<HTMLDivElement>(null)
  const typeOf = (id: string) => graph.nodes.find((n) => n.id === id)?.type
  // the approval prompt takes the focus when it appears: the run is paused until someone answers
  useEffect(() => {
    if (run.approval) approvalRef.current?.focus()
  }, [run.approval])

  return (
    <div data-tour="studio-run" className="p-3 space-y-4" role="group" aria-label={t('agentStudio.run.title')}>
      <h2 className="text-body font-semibold text-[var(--text)]">{t('agentStudio.run.title')}</h2>
      <p className="text-label text-[var(--muted)]" data-run-version>
        {saveFirst ? t('agentStudio.run.runsNext') : version ? t(picked ? 'agentStudio.run.runsPicked' : 'agentStudio.run.runsLatest', { n: version }) : t('agentStudio.run.noVersion')}
      </p>
      {saveFirst && (
        <p className="rounded-control border border-[var(--warning)] bg-[var(--warning-soft)] px-3 py-2 text-label text-[var(--warning)]" role="status">
          {t('agentStudio.run.unsaved')}
        </p>
      )}
      <div className="space-y-1">
        <label htmlFor={`${uid}-in`} className="block text-label font-semibold text-[var(--text)]">
          {t('agentStudio.run.input')}
        </label>
        <textarea id={`${uid}-in`} rows={3} className={`${inputCls} py-2 resize-y`} value={input} onChange={(e) => onInput(e.target.value)} disabled={live} maxLength={20000} />
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryBtn} onClick={onRun} disabled={live || busy || (!version && !saveFirst) || !input.trim()} data-run-start>
          <Icon.Play size={16} /> {t(saveFirst ? 'agentStudio.run.saveAndRun' : 'agentStudio.run.start')}
        </button>
        {live && (
          <button type="button" className={ghostBtn} onClick={onCancel} data-run-cancel>
            <Icon.Stop size={16} /> {t('agentStudio.run.cancel')}
          </button>
        )}
      </div>
      {problem && (
        <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]" data-run-problem>
          {problem}
        </p>
      )}

      {run.approval && (
        <div ref={approvalRef} tabIndex={-1} role="alertdialog" aria-labelledby={`${uid}-ap`} aria-describedby={`${uid}-apd`} className="rounded-card border-2 border-[var(--warning)] bg-[var(--warning-soft)] p-3 space-y-2 focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]" data-approval>
          <h3 id={`${uid}-ap`} className="text-label font-semibold text-[var(--text)]">
            {t('agentStudio.approval.title')}
          </h3>
          <p id={`${uid}-apd`} className="text-label text-[var(--text)]">
            {run.approval.sends.length ? t('agentStudio.approval.sends') : t('agentStudio.approval.plain')}
          </p>
          {run.approval.sends.length > 0 && (
            <ul className="space-y-1.5">
              {run.approval.sends.map((s, i) => (
                <li key={i} className="rounded-control border border-[var(--border)] bg-raised px-2 py-1.5 text-label">
                  <span className="font-semibold text-[var(--text)]">{s.kind}</span>
                  {s.target ? <span className="text-[var(--muted)]"> · {s.target}</span> : null}
                  {s.payload !== undefined && <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words text-[var(--text)]">{JSON.stringify(s.payload, null, 2).slice(0, 1500)}</pre>}
                </li>
              ))}
            </ul>
          )}
          <p className="text-label text-[var(--muted)]">{t('agentStudio.approval.waitLeft', { time: formatMs(run.approval.waitLeftMs) })}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primaryBtn} onClick={() => onDecision('approve')} data-approve>
              <Icon.Check size={16} /> {t('agentStudio.approval.approve')}
            </button>
            <button type="button" className={ghostBtn} onClick={() => onDecision('reject')} data-reject>
              {t('agentStudio.approval.reject')}
            </button>
          </div>
        </div>
      )}

      {run.steps.length > 0 && (
        <section aria-labelledby={`${uid}-st`}>
          <h3 id={`${uid}-st`} className="mb-1.5 text-label font-semibold text-[var(--text)]">
            {t('agentStudio.run.steps')}
          </h3>
          <ol className="space-y-1" aria-live="polite" data-run-steps>
            {run.steps.map((s) => (
              <li key={s.nodeId}>
                <button type="button" onClick={() => onSelectNode(s.nodeId)} className="w-full text-left rounded-control border border-[var(--border)] bg-raised px-2.5 py-1.5 min-h-11 hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]" data-step-node={s.nodeId} data-step-status={s.status}>
                  <span className="flex items-baseline justify-between gap-2 text-label">
                    <span className="font-semibold text-[var(--text)] break-words">
                      {typeOf(s.nodeId) ? t(`agentStudio.node.${typeOf(s.nodeId)}`) : s.nodeId} <span className="font-normal text-[var(--muted)]">({s.nodeId})</span>
                    </span>
                    <span className={s.status === 'error' || s.status === 'rejected' ? 'text-[var(--danger)]' : s.status === 'ok' ? 'text-[var(--success)]' : s.status === 'awaiting' ? 'text-[var(--warning)]' : 'text-[var(--muted)]'}>{t(`agentStudio.step.${s.status}`)}</span>
                  </span>
                  {s.ms !== undefined && s.status !== 'running' && (
                    <span className="block text-label text-[var(--muted)]">
                      {t('agentStudio.run.stepTimes', { active: formatMs(s.activeMs ?? 0), wait: formatMs(s.waitMs ?? 0) })}
                    </span>
                  )}
                  {s.status === 'error' && s.message && (
                    <span className="block text-label text-[var(--danger)] break-words" data-step-error={s.errorCode}>
                      {s.message}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}

      {(run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') && (
        <section aria-labelledby={`${uid}-out`} className="space-y-2" data-run-result={run.status}>
          <h3 id={`${uid}-out`} className="text-label font-semibold text-[var(--text)]">
            {t(`agentStudio.run.end.${run.status}`)}
          </h3>
          {run.status === 'failed' && (
            <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]">
              {run.message || t('agentStudio.run.failedGeneric')}
              {run.errorCode ? <span className="text-[var(--muted)]"> ({run.errorCode})</span> : null}
            </p>
          )}
          {run.output && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-control border border-[var(--border)] bg-raised p-2.5 text-label text-[var(--text)]" data-run-output>{run.output}</pre>}
          {run.truncated && <p className="text-label text-[var(--muted)]">{t('agentStudio.run.truncated')}</p>}
          <p className="text-label text-[var(--muted)]">
            {run.timing ? t('agentStudio.run.timing', { wall: formatMs(run.timing.wallMs), active: formatMs(run.timing.activeMs), wait: formatMs(run.timing.waitMs) }) : ''}
            {run.costUsd !== null ? ` · ${money(run.costUsd)}` : ''}
          </p>
        </section>
      )}
    </div>
  )
}
