import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { decideToolApproval } from '../../lib/toolApproval.ts'
import type { ApprovalDecision, ToolApproval } from '../../lib/toolApproval.ts'

// The card of a write MCP call waiting for the user (C-06): the tool, the server and the arguments, Approve and Deny. Nothing runs until Approve; Deny, Escape
// and the server's own timeout all mean no. The arguments are TEXT from the model and are rendered as text only (a <pre>, never HTML).
type Phase = 'ask' | 'sending' | 'approved' | 'denied' | 'error'

export default function ToolApprovalCard({ approval }: { approval: ToolApproval }) {
  const t = useT()
  const [phase, setPhase] = useState<Phase>('ask')
  const denyRef = useRef<HTMLButtonElement | null>(null)

  const answer = async (decision: ApprovalDecision) => {
    if (phase !== 'ask') return
    setPhase('sending')
    try {
      await decideToolApproval(approval, decision)
      setPhase(decision === 'approve' ? 'approved' : 'denied')
    } catch {
      setPhase('error')
    }
  }
  // a failed answer may be retried (the network, not the server's "no"): the buttons come back
  useEffect(() => {
    if (phase === 'error') denyRef.current?.focus()
  }, [phase])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && phase === 'ask') {
      e.stopPropagation()
      void answer('deny')
    }
  }
  const btn = 'tap-target inline-flex items-center justify-center gap-1.5 rounded-control px-3 text-label font-semibold transition duration-fast disabled:opacity-60'
  const expires = approval.expiresAt ? new Date(approval.expiresAt) : null
  const time = expires && !Number.isNaN(expires.getTime()) ? expires.toLocaleTimeString() : null
  const done = phase === 'approved' || phase === 'denied'

  return (
    <div
      role="group"
      aria-label={t('message.approval.region', { tool: approval.tool })}
      data-tool-approval={approval.approvalId}
      data-phase={phase}
      onKeyDown={onKeyDown}
      className="mt-3 rounded-control border border-border bg-info-soft px-3 py-2.5"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0 text-info" aria-hidden>
          <Icon.AlertTriangle size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-label font-semibold text-fg">{t('message.approval.title')}</p>
          <p className="mt-0.5 text-caption text-fg-muted">{t('message.approval.lead')}</p>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-caption">
            <dt className="text-fg-muted">{t('message.approval.tool')}</dt>
            <dd className="min-w-0 break-words font-mono text-fg" data-approval-tool>{approval.tool}</dd>
            <dt className="text-fg-muted">{t('message.approval.server')}</dt>
            <dd className="min-w-0 break-words text-fg" data-approval-server>{approval.server}</dd>
          </dl>
          {approval.args ? (
            <div className="mt-2">
              <p className="text-caption text-fg-muted">
                {t('message.approval.args')} {approval.argsTruncated ? t('message.approval.truncated') : ''}
              </p>
              <pre tabIndex={0} data-approval-args className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-surface p-2 font-mono text-caption text-fg">
                {approval.args}
              </pre>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" data-approval-approve disabled={phase !== 'ask'} onClick={() => void answer('approve')} className={`${btn} bg-accent-strong text-on-accent hover:brightness-110`}>
              {t('message.approval.approve')}
            </button>
            <button ref={denyRef} type="button" data-approval-deny disabled={phase !== 'ask' && phase !== 'error'} onClick={() => void (phase === 'error' ? (setPhase('ask'), answer('deny')) : answer('deny'))} className={`${btn} bg-surface border border-border text-fg hover:bg-surface-3`}>
              {t('message.approval.deny')}
            </button>
            <span role="status" aria-live="assertive" className="text-caption text-fg-muted" data-approval-status>
              {phase === 'sending' ? t('message.approval.sending') : phase === 'approved' ? t('message.approval.approved') : phase === 'denied' ? t('message.approval.denied') : phase === 'error' ? t('message.approval.error') : ''}
            </span>
          </div>
          {!done && (
            <p className="mt-2 text-caption text-fg-muted">
              {t('message.approval.hint')}
              {time ? ` ${t('message.approval.expires', { time })}` : ''}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
