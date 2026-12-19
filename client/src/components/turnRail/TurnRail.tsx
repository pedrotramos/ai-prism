import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject, MutableRefObject } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { answerSnippet, activeTurn, buildTurns, stepIndex, turnTimestamp, TURN_RAIL_MIN_TURNS } from './turnRailLogic.ts'
import type { RailMessage, RailStep } from './turnRailLogic.ts'

const SNIPPET_MAX = 160
const PROMPT_MAX = 90
// the observed band runs from far above the scroller down to the reading line (a third of its height): a row
// intersects it exactly while its top is at or above that line, so a jump that skips a row still reports it
const ABOVE_PX = 10_000_000

const KEY_STEP: Record<string, RailStep> = { ArrowUp: 'up', ArrowDown: 'down', Home: 'home', End: 'end' }

interface Props {
  scrollRef: RefObject<HTMLDivElement>
  messages: readonly RailMessage[]
  /** ChatView's follow-the-tail flag: jumping to a turn lets go of it */
  stickToBottomRef: MutableRefObject<boolean>
}

/**
 * A thin rail of dashes at the left edge of the thread, one per user turn. The dash of the turn being read is
 * longer; hovering or focusing one opens a card (the prompt, the start of the answer, when it was sent);
 * click/Enter scrolls there. Hidden under three turns and on narrow screens. Rows are found by the data-turn
 * attribute ChatView puts on each user turn.
 */
export default function TurnRail({ scrollRef, messages, stickToBottomRef }: Props) {
  const { t, locale } = useI18n()
  const turns = useMemo(() => buildTurns(messages), [messages])
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const keysSig = turns.map((x) => x.key).join('|')
  const [active, setActive] = useState(0)
  const [shown, setShown] = useState(-1)
  const [focusIdx, setFocusIdx] = useState(-1)
  const wrapRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const visible = turns.length >= TURN_RAIL_MIN_TURNS

  const rowOf = useCallback((key: string) => scrollRef.current?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(key)}"]`) ?? null, [scrollRef])

  // which turn is being read: an IntersectionObserver reports each row as it crosses the reading line (the
  // band above the reading line), so a scroll costs work per crossing, not per frame
  useEffect(() => {
    const root = scrollRef.current
    if (!root || !visible || typeof IntersectionObserver === 'undefined') return
    const keys = keysSig.split('|')
    const crossed = new Map<Element, boolean>()
    const index = new Map<Element, number>()
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) crossed.set(e.target, e.isIntersecting)
        let a = 0
        for (const [el, c] of crossed) if (c) a = Math.max(a, index.get(el)!)
        setActive(a)
      },
      { root, rootMargin: `${ABOVE_PX}px 0px -66% 0px` },
    )
    keys.forEach((k, i) => {
      const el = rowOf(k)
      if (el) {
        index.set(el, i)
        io.observe(el)
      }
    })
    return () => io.disconnect()
  }, [keysSig, visible, scrollRef, rowOf])

  // keep the active dash in view when the rail itself scrolls (long chats)
  useEffect(() => {
    const list = listRef.current
    const el = itemRefs.current[active]
    if (!list || !el) return
    if (el.offsetTop < list.scrollTop) list.scrollTop = el.offsetTop
    else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight
  }, [active])

  // the card sits beside the dash it describes (imperative: the offset is measured, and tokens-only markup carries no inline style)
  useEffect(() => {
    const card = cardRef.current
    const btn = itemRefs.current[shown]
    const wrap = wrapRef.current
    if (!card || !btn || !wrap) return
    const b = btn.getBoundingClientRect()
    const w = wrap.getBoundingClientRect()
    const h = card.offsetHeight
    const top = Math.max(0, Math.min(b.top - w.top + b.height / 2 - h / 2, w.height - h))
    card.style.top = `${top}px`
  }, [shown])

  const jump = (i: number) => {
    const sc = scrollRef.current
    const row = rowOf(turnsRef.current[i]!.key)
    if (!sc || !row) return
    // let go of the follow-the-tail flag first: the effect that follows streaming would otherwise pull the view back down
    stickToBottomRef.current = false
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    const top = row.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop
    sc.scrollTo({ top: Math.max(0, top - 16), behavior: reduce ? 'auto' : 'smooth' })
    setActive(i)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = KEY_STEP[e.key]
    if (!step) return
    e.preventDefault()
    const n = stepIndex(i, step, turnsRef.current.length)
    itemRefs.current[n]?.focus()
  }

  if (!visible) return null
  const card = shown >= 0 ? turns[shown] : undefined
  const stamp = card ? turnTimestamp(card.createdAt, locale) : ''
  const roving = focusIdx >= 0 ? focusIdx : active

  return (
    <div ref={wrapRef} className="hidden md:block absolute inset-y-0 left-0 w-6 z-raised pointer-events-none">
      <nav aria-label={t('turnRail.label')} className="h-full flex items-center">
        <div ref={listRef} className="pointer-events-auto max-h-full overflow-y-auto py-8 flex flex-col">
          {turns.map((turn, i) => (
            <button
              key={turn.key}
              ref={(el) => (itemRefs.current[i] = el)}
              type="button"
              tabIndex={i === roving ? 0 : -1}
              aria-current={i === active ? 'true' : undefined}
              aria-describedby={i === shown ? 'turn-rail-card' : undefined}
              aria-label={t('turnRail.goTo', { n: i + 1, total: turns.length, prompt: answerSnippet(turn.prompt, PROMPT_MAX) })}
              onClick={() => jump(i)}
              onKeyDown={(e) => onKeyDown(e, i)}
              onMouseEnter={() => setShown(i)}
              onMouseLeave={() => setShown(-1)}
              onFocus={() => (setFocusIdx(i), setShown(i))}
              onBlur={() => (setFocusIdx(-1), setShown(-1))}
              className="group flex h-3 w-6 shrink-0 items-center pl-1 rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
            >
              <span
                aria-hidden="true"
                className={`h-0.5 rounded-pill transition-all duration-fast ${i === active ? 'w-4 bg-fg' : 'w-2 bg-faint group-hover:bg-fg group-focus-visible:bg-fg'}`}
              />
            </button>
          ))}
        </div>
      </nav>
      {card && (
        <div
          ref={cardRef}
          id="turn-rail-card"
          role="tooltip"
          className="absolute left-full ml-2 w-72 rounded-card border border-[var(--border)] bg-raised shadow-overlay px-4 py-3 space-y-1 pointer-events-none animate-fade-in"
        >
          <p className="text-body font-semibold text-fg line-clamp-2">{answerSnippet(card.prompt, PROMPT_MAX) || '…'}</p>
          <p className="text-body text-muted line-clamp-3">{answerSnippet(card.answer, SNIPPET_MAX) || t('turnRail.noAnswer')}</p>
          {stamp && <p className="text-caption text-faint pt-1">{stamp}</p>}
        </div>
      )}
    </div>
  )
}
