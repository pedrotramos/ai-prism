import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject, MutableRefObject } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { answerSnippet, activeTurn, buildTurns, stepIndex, turnTimestamp, railCardPlacement, TURN_RAIL_MIN_TURNS } from './turnRailLogic.ts'
import type { RailMessage, RailStep } from './turnRailLogic.ts'

// a jump's hold is released when the animation ends, or the user takes the scroll back, or after this long
const JUMP_MAX_MS = 1500
const STICK_THRESHOLD = 120
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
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
  /** set while a jump animates; ChatView's scroll listener then never re-arms following the tail */
  jumpingRef: MutableRefObject<boolean>
}

/**
 * A thin rail of dashes at the left edge of the thread, one per user turn. The dash of the turn being read is
 * coloured (it only grows on hover or keyboard focus); hovering or focusing one opens a card (the prompt, the start of the answer, when it was sent);
 * click/Enter scrolls there. Hidden under three turns and on narrow screens. Rows are found by the data-turn
 * attribute ChatView puts on each user turn.
 */
export default function TurnRail({ scrollRef, messages, stickToBottomRef, jumpingRef }: Props) {
  const { t, locale } = useI18n()
  const turns = useMemo(() => buildTurns(messages), [messages])
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const keysSig = turns.map((x) => x.key).join('|')
  const [active, setActive] = useState(0)
  const [shown, setShown] = useState(-1)
  const [focusIdx, setFocusIdx] = useState(-1)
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

  const jump = (i: number) => {
    const sc = scrollRef.current
    const row = rowOf(turnsRef.current[i]!.key)
    if (!sc || !row) return
    // let go of the follow-the-tail flag BEFORE the animation starts and hold it off while it runs: its first
    // frames are still within reach of the tail, and a streaming update would otherwise pin the view back down
    stickToBottomRef.current = false
    jumpingRef.current = true
    const release = () => {
      clearTimeout(timer)
      sc.removeEventListener('scrollend', release)
      for (const ev of USER_SCROLL_EVENTS) sc.removeEventListener(ev, release)
      jumpingRef.current = false
      // from here the scroll listener decides again: back at the bottom, following resumes
      stickToBottomRef.current = sc.scrollHeight - sc.scrollTop - sc.clientHeight <= STICK_THRESHOLD
    }
    const timer = setTimeout(release, JUMP_MAX_MS)
    sc.addEventListener('scrollend', release, { once: true })
    for (const ev of USER_SCROLL_EVENTS) sc.addEventListener(ev, release, { once: true, passive: true })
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

  const shownTurn = shown >= 0 ? turns[shown] : undefined
  const cardPrompt = shownTurn ? answerSnippet(shownTurn.prompt, PROMPT_MAX) || '…' : ''
  const cardAnswer = shownTurn ? answerSnippet(shownTurn.answer, SNIPPET_MAX) : ''

  // The card is measured, not laid out: it sits beside the hovered dash, centered on it and clamped into the chat
  // scroller (never over the top bar or the composer, never off-screen). The coordinates reach CSS only as
  // --turn-card-x/y (same approach as SourcePopover); the classes do the rest. Re-placed when the window resizes
  // or anything scrolls (capture: the rail list's own scroll does not bubble), and when the card's text changes.
  useLayoutEffect(() => {
    const card = cardRef.current
    const dash = itemRefs.current[shown]
    if (!card || !dash) return
    const place = () => {
      const d = dash.getBoundingClientRect()
      const b = scrollRef.current?.getBoundingClientRect()
      const { x, y } = railCardPlacement({
        dashTop: d.top,
        dashBottom: d.bottom,
        dashRight: d.right,
        cardH: card.offsetHeight,
        boundTop: b?.top ?? 0,
        boundBottom: b?.bottom ?? window.innerHeight,
        viewportH: window.innerHeight,
      })
      card.style.setProperty('--turn-card-x', `${Math.round(x)}px`)
      card.style.setProperty('--turn-card-y', `${Math.round(y)}px`)
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [shown, cardPrompt, cardAnswer, scrollRef])

  if (!visible) return null
  const stamp = shownTurn ? turnTimestamp(shownTurn.createdAt, locale) : ''
  const roving = focusIdx >= 0 ? focusIdx : active

  return (
    <div className="hidden md:block absolute inset-y-0 left-0 w-6 z-raised pointer-events-none">
      <nav aria-label={t('turnRail.label')} className="h-full flex items-center">
        <div ref={listRef} className="pointer-events-auto max-h-full overflow-y-auto py-8 flex flex-col">
          {turns.map((turn, i) => (
            <div key={turn.key} className="shrink-0">
              <button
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
                className="group flex h-3 w-6 items-center pl-1 rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
              >
                <span
                  aria-hidden="true"
                  className={`h-0.5 rounded-pill transition-all duration-fast ${i === active ? 'bg-accent' : 'bg-faint'} w-2 group-hover:w-4 group-focus-visible:w-4 group-hover:bg-fg group-focus-visible:bg-fg`}
                />
              </button>
            </div>
          ))}
        </div>
      </nav>
      {shownTurn && (
        <div
          ref={cardRef}
          id="turn-rail-card"
          role="tooltip"
          className="fixed left-[var(--turn-card-x,0)] top-[var(--turn-card-y,-9999px)] z-dropdown w-72 rounded-card border border-[var(--border)] bg-raised shadow-overlay px-4 py-3 space-y-1 pointer-events-none"
        >
          <p className="text-body font-semibold text-fg line-clamp-2">{cardPrompt}</p>
          <p className="text-body text-muted line-clamp-3">{cardAnswer || t('turnRail.noAnswer')}</p>
          {stamp && <p className="text-caption text-faint pt-1">{stamp}</p>}
        </div>
      )}
    </div>
  )
}
