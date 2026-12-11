// The visual review as the user sees it (design-slides §4.5): the summary of a finished review (the studio and the chat card share it) and the chip on a rail
// slot. Theme tokens only. An incomplete review (alerts left, slides skipped) is a warning, never the success tone.
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { alertLines, findingLines, summaryView } from './deckReview.ts'
import type { FindingLine, ReviewSummaryLike, SlideChip } from './deckReview.ts'

const ruleLabel = (t: TFn, rule: string): string => {
  const key = `deck.review.rule.${rule}`
  const text = t(key)
  return text === key ? rule.replace(/_/g, ' ') : text // a rule this build has no label for still reads as words
}

const SHOWN = 5 // the rest sits behind a disclosure: the chat card stays short

/** One leftover: "Slide 2 · Text overflow · "snippet"". The snippet is the user's text and is only ever rendered as a React text node. */
function FindingRow({ f }: { f: FindingLine }) {
  const t: TFn = useT()
  return (
    <p data-review-finding>
      {`${t('deck.review.slideN', { n: f.n })} · ${ruleLabel(t, f.rule)}`}
      {f.text && <span className="text-muted">{` · “${f.text}”`}</span>}
    </p>
  )
}

export function ReviewSummary({ review, className = '' }: { review: ReviewSummaryLike | null | undefined; className?: string }) {
  const t: TFn = useT()
  const v = summaryView(review)
  if (!v) return null
  const bad = v.kind === 'incomplete' || v.kind === 'skipped'
  const lines = alertLines(review)
  const found = findingLines(review)
  return (
    <div data-deck-review={v.kind} className={`text-label ${bad ? 'text-warning' : 'text-muted'} ${className}`}>
      <p className="flex items-start gap-1.5">
        {bad ? <Icon.AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0" /> : <Icon.Check size={14} aria-hidden className="mt-0.5 shrink-0 text-success" />}
        <span>
          {v.kind === 'skipped' ? t('deck.review.skipped') : t('deck.review.summary', { checked: v.checked, fixed: v.fixed })}
          {v.kind === 'incomplete' && v.remaining > 0 && <span>{` · ${v.remaining === 1 ? t('deck.review.remainingOne') : t('deck.review.remaining', { n: v.remaining })}`}</span>}
          {v.kind === 'incomplete' && v.skipped > 0 && <span>{` · ${v.skipped === 1 ? t('deck.review.notCheckedOne') : t('deck.review.notChecked', { n: v.skipped })}`}</span>}
        </span>
      </p>
      {v.kind === 'incomplete' && found.length > 0 && (
        <div data-review-findings className="mt-0.5 ml-5 space-y-0.5 text-caption">
          <p>{t('deck.review.alertsLeft')}</p>
          {found.slice(0, SHOWN).map((f, i) => (
            <FindingRow key={i} f={f} />
          ))}
          {found.length > SHOWN && (
            <details>
              <summary className="cursor-pointer select-none">{t('deck.review.moreFindings', { n: found.length - SHOWN })}</summary>
              <div className="space-y-0.5 pt-0.5">
                {found.slice(SHOWN).map((f, i) => (
                  <FindingRow key={i} f={f} />
                ))}
              </div>
            </details>
          )}
        </div>
      )}
      {v.kind === 'incomplete' && found.length === 0 && lines.length > 0 && (
        <p className="mt-0.5 ml-5 text-caption">{`${t('deck.review.alertsLeft')}: ${lines.map((l) => `${ruleLabel(t, l.rule)} ×${l.n}`).join(' · ')}`}</p>
      )}
    </div>
  )
}

const TONE: Record<SlideChip['state'], string> = {
  building: 'bg-surface-3 text-muted',
  checking: 'bg-accent-soft text-accent-text',
  fixing: 'bg-accent-soft text-accent-text',
  ok: 'bg-success-soft text-success',
  fixed: 'bg-success-soft text-success',
  alerts: 'bg-warning-soft text-warning',
  skipped: 'bg-warning-soft text-warning',
}

/** The chip on a rail slot: building → checking → fixing → ok | fixed | n alerts. Sits on the thumbnail (a button owns the click; the chip is not interactive). */
export function ReviewChip({ chip, index }: { chip: SlideChip; index: number }) {
  const t: TFn = useT()
  const label = chip.state === 'alerts' ? ((chip.n ?? 1) === 1 ? t('deck.review.chip.alertsOne') : t('deck.review.chip.alerts', { n: chip.n ?? 1 })) : t(`deck.review.chip.${chip.state}`)
  const rules = Object.entries(chip.rules ?? {})
    .map(([r, n]) => `${ruleLabel(t, r)} ×${n}`)
    .join(', ')
  const busy = chip.state === 'checking' || chip.state === 'fixing'
  return (
    <span
      data-review-chip={chip.state}
      data-slide={index + 1}
      title={rules || undefined}
      className={`pointer-events-none absolute inset-x-1 bottom-1 mx-auto w-fit max-w-full truncate rounded-pill px-2 py-px text-caption font-semibold ${TONE[chip.state]}`}
    >
      {busy && <span className="inline-block w-1.5 h-1.5 mr-1 rounded-pill bg-current align-middle motion-safe:animate-pulse" aria-hidden />}
      {label}
    </span>
  )
}
