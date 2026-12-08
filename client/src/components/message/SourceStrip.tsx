import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { Disclosure, SourceDetails, SourceKindIcon, kindLabel } from './SourcePopover.tsx'
import { sourceCount } from './citationMarks.ts'
import type { ClientSource } from './citationMarks.ts'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// With nothing cited, this many unnumbered cards show and the rest wait behind "+N consulted".
const UNCITED_VISIBLE = 3

// Card count follows the carousel's own width (the message column), so a side panel narrows it too.
// A CSS container query would do it, but its layout containment would re-anchor the fixed popovers.
const FIT_ONE_MAX = 480
const FIT_TWO_MAX = 640

function Card({ source }: { source: ClientSource }) {
  const t = useT() as Translate
  const count = sourceCount(source)
  const detail = (count != null ? t('message.source.snippetsCount', { count }) : '') || source.via || source.page || source.host || source.fullName || ''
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
 * A horizontal, scroll-snapped list of cards. The CSS sizes the cards so that, when there are more than fit,
 * the next one shows about a third (the hint that more exist); the prev/next buttons exist only while it
 * overflows. Arrow keys move focus between the cards; Tab and the browser scroll the focused one into view.
 */
function Carousel({ items, label }: { items: ClientSource[]; label?: string }) {
  const t = useT() as Translate
  const listRef = useRef<HTMLDivElement>(null)
  const [edge, setEdge] = useState({ overflow: false, atStart: true, atEnd: true })
  const [fit, setFit] = useState(3) // full cards that fit the carousel's own width (not the viewport's)
  const measure = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const overflow = el.scrollWidth > el.clientWidth + 1
    const atStart = el.scrollLeft <= 1
    const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1
    setFit(el.clientWidth <= FIT_ONE_MAX ? 1 : el.clientWidth <= FIT_TWO_MAX ? 2 : 3)
    setEdge((e) => (e.overflow === overflow && e.atStart === atStart && e.atEnd === atEnd ? e : { overflow, atStart, atEnd }))
  }, [])
  // layout effect: the nav row is there on the first paint, so the strip does not jump when it measures
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    measure()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [measure, items.length])
  // the fit tier resizes the cards without resizing the list box, so the ResizeObserver stays quiet:
  // measure again once the new tier is laid out, or a row that now scrolls would render no buttons
  useLayoutEffect(() => {
    measure()
  }, [fit, measure])
  const page = (dir: 1 | -1) => {
    const el = listRef.current
    if (!el) return
    const cards = el.children
    const pitch = cards.length > 1 ? (cards[1] as HTMLElement).offsetLeft - (cards[0] as HTMLElement).offsetLeft : el.clientWidth
    const step = Math.max(1, Math.floor(el.clientWidth / pitch)) * pitch
    const calm = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollBy({ left: dir * step, behavior: calm ? 'auto' : 'smooth' })
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const target = e.target as HTMLElement
    if (!target.matches?.('[data-source-card]') || !e.currentTarget.contains(target)) return // keys inside an open popover are not ours
    const cards = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-source-card]'))
    const next = cards[cards.indexOf(target) + (e.key === 'ArrowRight' ? 1 : -1)]
    if (!next) return
    e.preventDefault()
    next.focus()
  }
  return (
    <div className="src-carousel" data-src-carousel>
      {edge.overflow && (
        <div className="src-nav-row">
          <button
            type="button"
            className="src-nav src-nav--prev"
            aria-label={t('message.sources.prev')}
            aria-disabled={edge.atStart}
            onClick={() => !edge.atStart && page(-1)}
          >
            <Icon.ChevronLeft size={16} />
          </button>
          <button
            type="button"
            className="src-nav src-nav--next"
            aria-label={t('message.sources.next')}
            aria-disabled={edge.atEnd}
            onClick={() => !edge.atEnd && page(1)}
          >
            <Icon.ChevronRight size={16} />
          </button>
        </div>
      )}
      <div
        ref={listRef}
        role="list"
        aria-label={label}
        className="src-cards"
        data-fit={fit}
        data-count={items.length > 3 ? '4+' : String(items.length)}
        onScroll={measure}
        onKeyDown={onKeyDown}
      >
        {items.map((s) => (
          <div key={s.id} role="listitem" className="src-item">
            <Card source={s} />
          </div>
        ))}
      </div>
    </div>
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
      <Carousel items={shown} />
      {rest.length > 0 && (
        <>
          <button type="button" className="src-more" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
            {t('message.sources.more', { count: rest.length })}
          </button>
          {expanded && (
            <Carousel items={rest} label={t('message.sources.consultedNotCited')} />
          )}
        </>
      )}
    </section>
  )
}
