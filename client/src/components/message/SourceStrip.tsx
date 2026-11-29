import { useState } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { Disclosure, SourceDetails, SourceKindIcon, kindLabel } from './SourcePopover.tsx'
import type { ClientSource } from './citationMarks.ts'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// With nothing cited, this many unnumbered cards show and the rest wait behind "+N consulted".
const UNCITED_VISIBLE = 3

function Card({ source }: { source: ClientSource }) {
  const t = useT() as Translate
  const detail = source.via || source.page || source.host || source.fullName || ''
  return (
    <Disclosure
      panelLabel={source.title}
      trigger={(p) => (
        <button {...p} type="button" data-source-card className="src-card">
          <span className="src-top">
            {source.n != null && (
              <span className="src-n" data-source-n>
                {source.n}
              </span>
            )}
            <SourceKindIcon kind={source.kind} size={14} />
            <span className="src-kind">{kindLabel(t, source.kind, true)}</span>
          </span>
          <span className="src-title">{source.title}</span>
          {detail && <span className="src-via">{detail}</span>}
        </button>
      )}
    >
      <SourceDetails source={source} />
    </Disclosure>
  )
}

/**
 * What the answer consulted. The cited sources are numbered cards in citation order; the ones the model read
 * but never cited stay behind "+N consulted" (never padded in as evidence). With nothing cited the cards are
 * unnumbered. Cards are buttons that open the same popover as the chips; nothing here makes a request.
 */
export default function SourceStrip({ sources }: { sources: ClientSource[] }) {
  const t = useT() as Translate
  const [expanded, setExpanded] = useState(false)
  const cited = sources.filter((s) => s.n != null).sort((a, b) => (a.n as number) - (b.n as number))
  const uncited = sources.filter((s) => s.n == null)
  const shown = cited.length > 0 ? cited : uncited.slice(0, UNCITED_VISIBLE)
  const rest = cited.length > 0 ? uncited : uncited.slice(UNCITED_VISIBLE)
  if (shown.length === 0 && rest.length === 0) return null
  return (
    <section aria-label={t('message.sources.label')} className="src-strip">
      <div className="src-cards">
        {shown.map((s) => (
          <Card key={s.id} source={s} />
        ))}
      </div>
      {rest.length > 0 && (
        <>
          <button type="button" className="src-more" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
            {t('message.sources.more', { count: rest.length })}
          </button>
          {expanded && (
            <div role="group" aria-label={t('message.sources.consultedNotCited')} className="src-cards">
              {rest.map((s) => (
                <Card key={s.id} source={s} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
