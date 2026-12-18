import { useId, useRef, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useI18n } from '../lib/i18n.tsx'
import { useModalDialog } from '../lib/useModalDialog.ts'
import { COST_KINDS, chatDecimals, fmtExactUsd, fmtMonthTotal, monthDecimals, reconcileCosts, sessionParts, type ReconRow } from '../../../shared/costRecon.ts'
import type { UnpricedItem, UsageSummary } from './CostMeter.tsx'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// the lines of the month, in the order the dialog lists them (a line with nothing in it is not shown)
const BUCKETS = ['thisChat', 'otherChats', 'deleted', 'scheduled', 'deploy', 'other'] as const

/** One figure of the dialog: the label on the left, the amount (tabular, right-aligned) on the right, the exact amount in its tooltip. */
function Line({ testid, label, hint, row, approx, unpricedText, strong, sub, children }: {
  testid?: string
  label: React.ReactNode
  hint?: string
  row: Pick<ReconRow, 'text' | 'exact' | 'unpriced' | 'usd'>
  approx?: string
  unpricedText?: string
  strong?: boolean
  sub?: boolean
  children?: React.ReactNode
}) {
  const noPrice = !!unpricedText && row.unpriced && row.usd === 0
  return (
    <div data-testid={testid} className={`flex items-baseline justify-between gap-2 ${strong ? 'font-semibold' : sub ? 'text-label text-[var(--muted)]' : ''}`}>
      <span className={strong ? 'text-[var(--muted)] font-normal' : ''} title={hint}>
        {label}
        {children}
      </span>
      <span data-amount title={noPrice ? undefined : row.exact} className={`tabular-nums ${noPrice ? 'text-[var(--faint)]' : ''}`}>
        {noPrice ? unpricedText : `${approx ?? ''}${row.text}`}
      </span>
    </div>
  )
}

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
  const [overheadOpen, setOverheadOpen] = useState(false)
  // the month: lines that cover every ledger row once; the sidebar prints this total at the same precision
  const buckets = month.buckets || []
  const shown = BUCKETS.map((k) => buckets.find((b) => b.key === k)).filter((b): b is NonNullable<typeof b> => !!b && (b.usd > 0 || b.calls > 0))
  const monthRecon = reconcileCosts(
    shown.map((b) => ({ key: b.key, usd: b.usd })),
    { decimals: monthDecimals(buckets) }
  )
  // the chat: Answers, then one Overhead line that opens into its parts
  const chatRecon = session ? reconcileCosts(sessionParts(session.byKind, COST_KINDS), { decimals: chatDecimals(session.byKind, session.minFooterUsd) }) : null
  const answersRow = chatRecon?.rows[0]
  const overheadRow = chatRecon?.rows[1]
  // a chat that spans months shows both figures; one that does not, a single "Chat total"
  const spansMonths = !!session && session.monthUsd !== undefined && Math.abs(session.monthUsd - session.usd) > 1e-6
  const monthOfChat = session && spansMonths ? reconcileCosts([{ key: 'm', usd: session.monthUsd ?? 0 }], { decimals: chatRecon?.decimals }) : null
  const itemLabel = (i: UnpricedItem) => {
    const base = t(COST_KINDS.includes(i.kind) || i.kind === 'chat' ? `meter.kind.${i.kind}` : 'meter.kind.other')
    return `${base}${i.model ? ` (${i.model})` : ''} · ${i.calls}×`
  }
  const unpricedItems = [...(session?.unpricedItems ?? []), ...(month.unpricedItems ?? []).filter((m) => !(session?.unpricedItems ?? []).some((x) => x.kind === m.kind && x.model === m.model))]
  const noPrice = t('meter.noPrice')
  // calls behind an overhead line; "other" is every kind the dialog has no label for
  const callsOf = (key: string) =>
    Object.entries(session?.byKind ?? {})
      .filter(([k]) => (key === 'other' ? !COST_KINDS.includes(k) && k !== 'chat' : k === key))
      .reduce((a, [, v]) => a + v.calls, 0)
  const bucketLabel = (b: (typeof shown)[number]) => (b.key === 'otherChats' ? t('meter.bucket.otherChats', { n: b.chats ?? 0 }) : b.key === 'deleted' && b.chats ? t('meter.bucket.deletedN', { n: b.chats }) : t(`meter.bucket.${b.key}`))
  return (
    <div className="fixed inset-0 z-modal grid place-items-center p-4">
      <div aria-hidden className="absolute inset-0 bg-scrim" onClick={onClose} />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative w-full max-w-sm max-h-full overflow-y-auto rounded-card border border-[var(--border)] bg-[var(--raised)] shadow-modal animate-fade-in p-4 space-y-3 text-body"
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
        {resets && <div className="text-caption text-[var(--faint)] -mt-2">{t('meter.resets', { date: resets })}</div>}
        {shown.length > 0 ? (
          <div className="space-y-1 text-label text-[var(--muted)]">
            {monthRecon.rows.map((row, i) => {
              const b = shown[i]!
              return <Line key={b.key} testid={`meter-bucket-${b.key}`} label={bucketLabel(b)} hint={b.key === 'deploy' ? t('meter.bucket.deployHint') : b.key === 'deleted' ? t('meter.bucket.deletedHint') : undefined} row={row} approx={approx} />
            })}
          </div>
        ) : null}
        <div className="border-t border-[var(--border)] pt-2">
          <div data-testid="meter-month" className="flex items-baseline justify-between">
            <span className="text-[var(--muted)]">{t('meter.monthLabel')}</span>
            <span data-amount title={monthRecon.total.exact} className="text-title font-semibold tabular-nums">
              {approx}
              {shown.length ? monthRecon.total.text : fmtMonthTotal(month.usd ?? 0)}
            </span>
          </div>
        </div>

        {session && chatRecon && answersRow && overheadRow && (
          <div className="space-y-1.5 border-t border-[var(--border)] pt-3">
            <div className="text-[var(--muted)]">{t('meter.sessionLabel')}</div>
            <Line testid="meter-session-answers" label={<>{t('meter.split.answers')}<span className="text-[var(--faint)]"> · {session.byKind.chat?.calls ?? 0}×</span></>} row={answersRow} approx={approx} sub />
            <div data-testid="meter-session-overhead">
              <Line label={<>{t('meter.split.overhead')}<button type="button" aria-expanded={overheadOpen} aria-label={t('meter.overhead.toggle')} onClick={() => setOverheadOpen((v) => !v)} className="ml-1 inline-grid place-items-center align-middle min-w-6 min-h-6 rounded-control text-[var(--faint)] hover:text-[var(--text)] [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11">{overheadOpen ? <Icon.ChevronDown size={14} /> : <Icon.ChevronRight size={14} />}</button></>} hint={t('meter.split.overheadHint')} row={overheadRow} approx={approx} sub />
              {overheadOpen && (
                <div className="mt-1 ml-3 space-y-1 border-l border-[var(--border)] pl-3">
                  {overheadRow.children.map((c) => (
                    <div key={c.key} data-testid="meter-overhead-part">
                      <Line
                        sub
                        label={
                          <>
                            {t(`meter.kind.${c.key}`)}
                            <span className="text-[var(--faint)]"> · {callsOf(c.key)}×</span>
                          </>
                        }
                        row={c}
                        approx={approx}
                        unpricedText={noPrice}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="border-t border-[var(--border)] pt-2 space-y-1">
              {monthOfChat && <Line testid="meter-session-month" label={t('meter.session.thisMonth')} row={monthOfChat.rows[0]!} approx={approx} strong />}
              <Line testid="meter-session-total" label={t('meter.session.total')} row={{ text: chatRecon.total.text, exact: chatRecon.total.exact, unpriced: false, usd: chatRecon.total.usd }} approx={approx} strong />
            </div>
          </div>
        )}

        <div className="border-t border-[var(--border)] pt-3 space-y-1 text-caption leading-relaxed text-[var(--faint)]">
          <p>{t('meter.disclaimer')}</p>
          {session && (session.outsideTurnsUsd ?? 0) > 0.0000005 && <p data-testid="meter-outside-note">{t('meter.outsideNote', { amount: fmtExactUsd(session.outsideTurnsUsd ?? 0) })}</p>}
          {approx && <p>{t('meter.estimatedNote')}</p>}
          {(month.unpriced || session?.unpriced) && (
            <p data-testid="meter-unpriced-note">
              {unpricedItems.length ? t('meter.unpricedItems', { items: unpricedItems.map(itemLabel).join(', ') }) : t('meter.unpricedNote')}
              {unpricedItems.some((i) => i.kind === 'web_search') && <> {t('meter.unpricedWebHint')}</>}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
