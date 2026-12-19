// smooth-stream: the paced reveal of a streamed answer.
//
// The network hands the text over in bursts (measured: the gateway sends ~90 chars every ~220 ms, a slow one 400 chars every 600 ms), and the screen
// used to paint each burst whole on the next frame: the text jumped by hundreds of chars on 3% of the frames and stood still on the rest. The pacer
// keeps the text that arrived and shows a growing prefix of it, so the visible text grows a little on every frame.
//
// The law: every chunk that arrives gets a time budget (the lag it may have behind the network) and the reveal speed each frame is the least that
// has every pending chunk shown by its deadline. So the lag is bounded by construction (MAX_LAG_MS), a small chunk is shown within a frame or two,
// and a big one is spread over about the time the next one takes to come (the budget follows the observed pace of the feed).
//
// Plain functions over injected time and frame callbacks, so the tests drive it with a fake clock.

/** the most the screen trails the network (ms): the hard bound, reached only by a feed that bursts rarer than this */
export const MAX_LAG_MS = 600
/** a chunk is shown no slower than this per char while the pace of the feed is unknown (ms): ~330 chars/s */
export const MS_PER_CHAR = 3
/** the pace estimate is stretched by this, so the reveal runs a little slower than the arrival and never stalls waiting for the next burst */
export const LAG_SLACK = 1.15
export const FRAME_MS = 1000 / 60
/** more than this behind at a frame means a replay or a paste, not a live feed: shown at once (live chunks measured: up to ~400 chars) */
export const INSTANT_BACKLOG = 2500
/** the weight of the newest chunk in the pace estimate */
const EWMA = 0.3
/** a grapheme is never longer than this many UTF-16 units in practice (the longest ZWJ family emoji is 11) */
const CLUSTER_WINDOW = 48

export interface PacerOptions {
  /** the whole text accumulated so far (the pacer reveals a prefix of it) */
  getText: () => string
  /** show text[0, shown) */
  paint: (shown: number) => void
  now: () => number
  raf: (cb: (t: number) => void) => number
  caf: (h: number) => void
  /** false: reveal per chunk at the next frame, no animation (prefers-reduced-motion) */
  paced: boolean
  /** the tab is in the background: no frames run there, so the text is shown at once (the pace estimate is left alone) */
  hidden?: () => boolean
  /** subscribe to visibility changes; returns the unsubscribe. Called while a reveal is pending, so a tab hidden mid-reveal is flushed at once */
  onVisibility?: (cb: () => void) => () => void
}
export interface Pacer {
  /** the text grew (tokens were appended to what getText returns); `budgetMs` overrides the lag this chunk may have (0: history, shown at the next frame) */
  push: (budgetMs?: number) => void
  /** show everything now (a sequence point: a tool call, the blocks, the end of the turn) */
  flush: () => void
  /** Stop: keep what is on screen; nothing more is revealed, not even by flush */
  freeze: () => void
  frozen: () => boolean
  shown: () => number
}

const segmenter: Intl.Segmenter | null = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

/** The largest grapheme boundary of `text` that is <= `want` and > `from` (or `from` when the next grapheme does not fit yet). */
export function snapToGrapheme(text: string, from: number, want: number): number {
  if (want >= text.length) return text.length
  if (want <= from) return from
  if (segmenter) {
    let best = from
    const end = Math.min(text.length, want + CLUSTER_WINDOW)
    const slice = text.slice(from, end)
    for (const s of segmenter.segment(slice)) {
      const b = from + s.index + s.segment.length
      if (b > want) break
      best = b
    }
    return best
  }
  return snapFallback(text, from, want)
}

// A cut at index b (between b-1 and b) is not allowed before a code point that extends the previous one, or after a ZWJ.
const EXTENDS = /^(?:\p{M}|\u200d|\p{Variation_Selector}|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}])/u
const isRegional = (cp: number) => cp >= 0x1f1e6 && cp <= 0x1f1ff

/** the code point that ends at index i (exclusive) */
const cpBefore = (text: string, i: number): number => {
  const lo = text.charCodeAt(i - 1)
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = text.charCodeAt(i - 2)
    if (hi >= 0xd800 && hi <= 0xdbff) return text.codePointAt(i - 2)!
  }
  return lo
}
const unitsOf = (cp: number) => (cp > 0xffff ? 2 : 1)

/** snapToGrapheme without Intl.Segmenter: never cuts a surrogate pair, before a combining mark / ZWJ / variation selector / emoji modifier / tag, after a ZWJ, or inside a flag. */
export function snapFallback(text: string, from: number, want: number): number {
  let b = Math.min(want, text.length)
  while (b > from) {
    const hi = text.charCodeAt(b - 1)
    const lo = text.charCodeAt(b)
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      b-- // inside a surrogate pair
      continue
    }
    const here = b < text.length ? text.codePointAt(b)! : -1
    const prev = cpBefore(text, b)
    let bad = here >= 0 && EXTENDS.test(String.fromCodePoint(here))
    bad = bad || prev === 0x200d // after a ZWJ: the next one is part of the sequence
    if (!bad && here >= 0 && isRegional(here) && isRegional(prev)) {
      // a flag is two regional indicators: cut only between pairs
      let n = 0
      for (let i = b; i > from && isRegional(cpBefore(text, i)); i -= 2) n++
      bad = n % 2 === 1
    }
    if (!bad) return b
    b -= unitsOf(prev)
  }
  return from
}

interface Chunk {
  end: number
  deadline: number
}

export function createPacer(o: PacerOptions): Pacer {
  let shown = 0
  let seen = 0 // length of the text at the last push
  let handle: number | null = null
  let frozen = false
  let last: number | null = null // the time of the previous frame of the current run (null: idle)
  let owed = 0 // chars the clock says are due but a grapheme boundary has not allowed yet
  let queue: Chunk[] = []
  let lastPushAt: number | null = null
  let gapAvg = 0
  let sizeAvg = 0

  const paint = (n: number) => {
    shown = n
    o.paint(n)
  }
  let unsub: (() => void) | null = null
  const cancelFrame = () => {
    if (handle != null) o.caf(handle)
    handle = null
    last = null
    unsub?.()
    unsub = null
  }
  const showAll = () => {
    cancelFrame()
    queue = []
    owed = 0
    const total = o.getText().length
    if (total !== shown) paint(total)
  }
  const schedule = () => {
    if (frozen) return
    if (!unsub && o.onVisibility) unsub = o.onVisibility(() => void (o.hidden?.() && !frozen && showAll()))
    if (handle == null) handle = o.raf(step)
  }

  function step() {
    const t = o.now() // the pacer's own clock: the deadlines are on it
    handle = null
    if (frozen) return
    if (o.hidden?.()) return showAll() // the frame ran in a tab that went to the background after the push
    const text = o.getText()
    const total = text.length
    if (!o.paced || total - shown > INSTANT_BACKLOG) {
      cancelFrame()
      queue = []
      owed = 0
      if (total !== shown) paint(total)
      return
    }
    const dt = last == null ? FRAME_MS : Math.min(Math.max(t - last, 1), 100)
    last = t
    queue = queue.filter((c) => c.end > shown)
    let rate = 0 // chars per ms
    for (const c of queue) rate = Math.max(rate, (c.end - shown) / Math.max(c.deadline - t, dt))
    owed = Math.min(owed + rate * dt, total - shown)
    const want = shown + Math.floor(owed + 1e-9)
    const next = snapToGrapheme(text, shown, want)
    if (next > shown) {
      owed = Math.max(0, owed - (next - shown))
      paint(next)
    }
    if (shown < total) handle = o.raf(step)
    else cancelFrame()
  }

  return {
    push(budgetMs?: number) {
      const text = o.getText()
      const total = text.length
      if (total <= seen) {
        seen = total
        return
      }
      const now = o.now()
      const chars = total - seen
      seen = total
      if (o.hidden?.() && !frozen) return void (total !== shown && paint(total))
      if (!o.paced) return void schedule()
      if (budgetMs != null) {
        queue.push({ end: total, deadline: now + budgetMs })
        return void schedule()
      }
      // the pace of the feed: the budget of a chunk is about the time its successor takes to come
      if (lastPushAt != null) {
        const gap = Math.min(now - lastPushAt, MAX_LAG_MS)
        gapAvg = gapAvg ? gapAvg * (1 - EWMA) + gap * EWMA : gap
        sizeAvg = sizeAvg ? sizeAvg * (1 - EWMA) + chars * EWMA : chars
      }
      lastPushAt = now
      const perChar = sizeAvg > 0 ? (gapAvg / sizeAvg) * LAG_SLACK : MS_PER_CHAR
      const budget = Math.min(MAX_LAG_MS, Math.max(FRAME_MS, chars * perChar))
      queue.push({ end: total, deadline: now + budget })
      schedule()
    },
    flush() {
      cancelFrame()
      queue = []
      owed = 0
      // after Stop nothing of the buffered answer is revealed any more: the end of the turn shows what the server kept
      if (frozen) return
      const total = o.getText().length
      seen = total
      if (total !== shown) paint(total)
    },
    freeze() {
      frozen = true
      cancelFrame()
      queue = []
      owed = 0
    },
    frozen: () => frozen,
    shown: () => shown,
  }
}
