import * as Icon from '../Icons.tsx'
import { useT, useI18n } from '../../lib/i18n.tsx'
import { uncItemsFromBlocks } from '../message/citationMarks.ts'
import type { UncItem } from '../message/citationMarks.ts'

type Translate = (key: string, vars?: Record<string, unknown>) => string

const STEPS = 3
const filled = (c: UncItem['confidence']) => (c === 'low' ? 1 : 2)

function reviewDate(iso: string | undefined, locale: string): string | null {
  if (!iso) return null
  const d = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(d)
  } catch {
    return null
  }
}

/**
 * The `uncertainty` block: one card per provisional value the model flagged, with a 3-step confidence meter
 * (never a percentage: only low and medium exist, a confident value is not flagged), the reason, and the
 * review date when the evidence had one. No "notify me" action.
 */
export default function UncertaintyCard({ block }: { block: { type?: string; items?: unknown } }) {
  const t = useT() as Translate
  const { locale } = useI18n()
  const items = [...uncItemsFromBlocks([block]).values()]
  if (items.length === 0) return null
  return (
    <>
      {items.map((it) => {
        const level = t(it.confidence === 'low' ? 'message.unc.levelLow' : 'message.unc.levelMedium')
        const review = reviewDate(it.reviewBy, locale)
        return (
          <div key={it.id} role="note" data-uncertainty-card className="conf-card">
            <span className="conf-ico" aria-hidden>
              <Icon.Gauge size={18} />
            </span>
            <div className="conf-body">
              <div className="conf-top">
                <h4 className="conf-title">{t('message.unc.cardTitle', { level, label: it.label })}</h4>
                <span className="conf-meter" role="img" aria-label={t('message.unc.meterAria', { level, n: filled(it.confidence) })}>
                  {Array.from({ length: STEPS }, (_, i) => (
                    <i key={i} className={i < filled(it.confidence) ? 'on' : undefined} />
                  ))}
                </span>
              </div>
              <p className="conf-reason">{it.reason}</p>
              {review && (
                <p className="conf-review">
                  {t('message.unc.reviewBy')}: {review}
                </p>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
}
