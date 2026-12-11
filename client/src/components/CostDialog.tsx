import { useId, useRef } from 'react'
import * as Icon from './Icons.tsx'
import { useI18n } from '../lib/i18n.tsx'
import { useModalDialog } from '../lib/useModalDialog.ts'
import { fmtCost } from './CostBadge.tsx'
import type { UsageSummary } from './CostMeter.tsx'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// the ledger kinds, in the order the breakdown lists them
const KINDS = ['chat', 'tweak', 'artifact', 'image', 'media', 'intent', 'title', 'embedding', 'asset_label', 'web_search', 'deck_review']

// $0 reads better as "$0.00" than "<$0.01" on a ledger that hasn't run yet
const money = (v?: number) => (v !== undefined && v > 0 ? fmtCost(v) : '$0.00')

/**
 * What /cost opens (the header no longer carries a cost chip; the sidebar keeps the month's figure): this
 * month's spend and when it resets, this conversation's spend by kind, and the list-price / estimate /
 * unpriced-model disclosures. Read-only, modal: focus is trapped, Escape and the scrim close it and focus
 * returns to the composer.
 */
export default function CostDialog({ summary, onClose }: { summary: UsageSummary; onClose: () => void }) {
  const { t, locale } = useI18n() as { t: Translate; locale: string }
  const titleId = useId()
  const ref = useRef<HTMLDivElement>(null)
  useModalDialog(ref, { onClose, initialFocus: (el) => el.querySelector<HTMLElement>('[data-close]') })
  const month = summary.month || {}
  const session = summary.session
  const approx = month.estimated || session?.estimated ? '≈' : ''
  // in the billing month's own time zone: in the browser's, a UTC reset at 00:00 on the 1st would read as the
  // last day of the month in the Americas
  const resets = month.resetsAt
    ? new Date(month.resetsAt).toLocaleDateString(locale, { day: 'numeric', month: 'long', timeZone: month.timezone || 'UTC' })
    : ''
  const kinds = session ? KINDS.filter((k) => session.byKind?.[k]) : []
  // any other ledger kind (memory, scheduled runs, intent_openjev, seeds…) is still in the total: one line, so the
  // breakdown always adds up to the figure above it
  const other = session ? Object.entries(session.byKind || {}).filter(([k]) => !KINDS.includes(k)) : []
  const otherUsd = other.reduce((a, [, v]) => a + v.usd, 0)
  const otherCalls = other.reduce((a, [, v]) => a + v.calls, 0)
  return (
    <div className="fixed inset-0 z-modal grid place-items-center p-4">
      <div aria-hidden className="absolute inset-0 bg-scrim" onClick={onClose} />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative w-full max-w-sm rounded-card border border-[var(--border)] bg-[var(--raised)] shadow-modal animate-fade-in p-4 space-y-3 text-body"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-title font-bold">
            {t('meter.monthLabel')}
          </h2>
          <button
            type="button"
            data-close
            onClick={onClose}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="grid place-items-center w-11 h-11 md:w-9 md:h-9 -mr-2 rounded-control hover:bg-[var(--surface-3)] text-[var(--muted)]"
          >
            <Icon.Close size={18} />
          </button>
        </div>
        <div data-testid="meter-month" className="flex items-baseline justify-between">
          <span className="text-[var(--muted)]">{t('meter.monthLabel')}</span>
          <span className="text-title font-semibold tabular-nums">
            {approx}
            {money(month.usd)}
          </span>
        </div>
        {resets && <div className="text-caption text-[var(--faint)] -mt-2">{t('meter.resets', { date: resets })}</div>}
        {(month.usd ?? 0) > 0 && month.answersUsd !== undefined && (
          <div data-testid="meter-month-split" className="space-y-1 text-label text-[var(--muted)]">
            <div className="flex justify-between">
              <span>{t('meter.split.answers')}</span>
              <span className="tabular-nums">{money(month.answersUsd)}</span>
            </div>
            <div className="flex justify-between">
              <span title={t('meter.split.overheadHint')}>{t('meter.split.overhead')}</span>
              <span className="tabular-nums">{money(month.overheadUsd)}</span>
            </div>
          </div>
        )}

        {session && (
          <div className="space-y-1.5 border-t border-[var(--border)] pt-3">
            <div className="text-[var(--muted)]">{t('meter.sessionLabel')}</div>
            {session.monthUsd !== undefined && (
              // the part of this chat inside the sidebar's month (same window and time zone): Σ chats' "this month" +
              // the unattributed spend = the sidebar figure
              <div data-testid="meter-session-month" className="flex items-baseline justify-between">
                <span className="text-[var(--muted)]">{t('meter.session.thisMonth')}</span>
                <span className="font-semibold tabular-nums">
                  {approx}
                  {money(session.monthUsd)}
                </span>
              </div>
            )}
            <div data-testid="meter-session-total" className="flex items-baseline justify-between">
              <span className="text-[var(--muted)]">{t('meter.session.total')}</span>
              <span className="font-semibold tabular-nums">
                {approx}
                {money(session.usd)}
              </span>
            </div>
            {session.answersUsd !== undefined && (
              <div data-testid="meter-session-split" className="flex justify-between text-label text-[var(--muted)]">
                <span title={t('meter.split.overheadHint')}>{t('meter.split.overhead')}</span>
                <span className="tabular-nums">{money(session.overheadUsd)}</span>
              </div>
            )}
            {kinds.map((k) => (
              <div key={k} className="flex justify-between text-label text-[var(--muted)]">
                <span>
                  {t(`meter.kind.${k}`)}
                  <span className="text-[var(--faint)]"> · {session.byKind[k]!.calls}×</span>
                </span>
                <span className="tabular-nums">{money(session.byKind[k]!.usd)}</span>
              </div>
            ))}
            {other.length > 0 && (
              <div className="flex justify-between text-label text-[var(--muted)]">
                <span>
                  {t('meter.kind.other')}
                  <span className="text-[var(--faint)]"> · {otherCalls}×</span>
                </span>
                <span className="tabular-nums">{money(otherUsd)}</span>
              </div>
            )}
          </div>
        )}

        <div className="border-t border-[var(--border)] pt-3 space-y-1 text-caption leading-relaxed text-[var(--faint)]">
          <p>{t('meter.disclaimer')}</p>
          {approx && <p>{t('meter.estimatedNote')}</p>}
          {(month.unpriced || session?.unpriced) && <p>{t('meter.unpricedNote')}</p>}
        </div>
      </div>
    </div>
  )
}
