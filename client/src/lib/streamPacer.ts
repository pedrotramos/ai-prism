// smooth-stream: the paced reveal of a streamed answer, typed at a constant speed that follows the model's measured output rate.
//
// The network hands the text over in bursts (measured: the gateway sends ~90 chars every ~220 ms, a slow one 400 chars every 600 ms). The pacer keeps
// the text that arrived and shows a growing prefix of it. The law:
//  - the output rate (chars/ms) is an EWMA over windows of the feed (RATE_WINDOW_MS), so a burst is a sample of the long-run rate, not a spike;
//  - the reveal speed is (about) that rate while the backlog is inside the lead buffer (LEAD_MS), so the text grows by the same amount on every frame;
//  - a backlog beyond the lead raises the speed gradually (RAMP_MS per doubling, at most MAX_BOOST x, and the speed itself is slew-limited so it never
//    jumps), and every chunk is shown within MAX_LAG_MS of its arrival; a stall does not make the speed sprint, it simply runs the backlog down;
//  - the end of the turn drains what is left within DRAIN_CAP_MS (drain), so the final text is exact and the wait is short.
//
// Plain functions over injected time and frame callbacks, so the tests drive it with a fake clock.

/** the hard bound on the lag behind the network (ms): every chunk is shown by this long after it arrived (the speed is raised for it, bounded by the chunk size over this) */
export const MAX_LAG_MS = 3000
/** the rate assumed until the feed has been measured (chars/ms): ~120 chars/s */
export const DEFAULT_RATE = 0.12
export const MIN_RATE = 0.02
export const MAX_RATE = 1
/** the span of one rate sample (ms) */
export const RATE_WINDOW_MS = 250
/** the weight of the newest sample in the rate estimate */
export const RATE_EWMA = 0.3
/** the backlog (in ms of typing at the current rate) that is kept as a lead buffer: inside it the speed is exactly the rate */
export const LEAD_MS = 500
/** past the lead, the speed grows by one rate for every this many ms of extra backlog */
export const RAMP_MS = 1500
export const MAX_BOOST = 3
/** inside the lead the speed is this much of the rate, so the backlog settles near the lead instead of running dry between bursts */
export const SLACK = 0.9
/** the speed changes by at most one rate per this many ms (never a jump) */
export const SLEW_MS = 400
/** the end of the turn shows what is left within this long (ms) */
export const DRAIN_CAP_MS = 1500
export const FRAME_MS = 1000 / 60
/** more than this behind at a frame means a replay or a paste, not a live feed: shown at once (live chunks measured: up to ~400 chars) */
export const INSTANT_BACKLOG = 2500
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
  /** the text grew (tokens were appended to what getText returns); `budgetMs` is the most this chunk may lag (0: history, shown at the next frame) */
  push: (budgetMs?: number) => void
  /** the end of the turn: reveal what is left within `capMs` (at a rate that is never slower than the current one); resolves when it is all shown, or at once on flush, freeze, a hidden tab or no motion */
  drain: (capMs?: number) => Promise<void>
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

export function createPacer(o: PacerOptions): Pacer {
  let shown = 0
  let seen = 0 // length of the text at the last push
  let handle: number | null = null
  let frozen = false
  let last: number | null = null // the time of the previous frame of the current run (null: idle)
  let owed = 0 // chars the clock says are due but a grapheme boundary has not allowed yet
  let rate = DEFAULT_RATE // chars per ms, measured
  let speed = 0 // chars per ms, now
  let winStart: number | null = null
  let winChars = 0
  let rateKnown = false
  let hardAt: number | null = null // push(budgetMs): everything is shown by then
  let queue: { end: number; by: number }[] = [] // every chunk must be fully shown by its `by` (arrival + MAX_LAG_MS)
  let drainBy: number | null = null
  let drainWaiters: (() => void)[] = []

  const settleDrain = () => {
    drainBy = null
    const w = drainWaiters
    drainWaiters = []
    for (const r of w) r()
  }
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
    owed = 0
    hardAt = null
    queue = []
    const total = o.getText().length
    if (total !== shown) paint(total)
    settleDrain()
  }
  const schedule = () => {
    if (frozen) return
    if (!unsub && o.onVisibility) unsub = o.onVisibility(() => void (o.hidden?.() && !frozen && showAll()))
    if (handle == null) handle = o.raf(step)
  }

  function step() {
    const t = o.now() // the pacer's own clock
    handle = null
    if (frozen) return settleDrain()
    if (o.hidden?.()) return showAll() // the frame ran in a tab that went to the background after the push
    const text = o.getText()
    const total = text.length
    if (!o.paced || total - shown > INSTANT_BACKLOG || (hardAt != null && t >= hardAt)) return showAll()
    const dt = last == null ? FRAME_MS : Math.min(Math.max(t - last, 1), 100)
    const idle = last == null
    last = t
    const backlog = total - shown
    // the target speed: the rate inside the lead buffer, gradually more beyond it, enough to keep the hard bound on the lag
    const ahead = backlog / rate - LEAD_MS
    let target = rate * Math.min(MAX_BOOST, SLACK + Math.max(0, ahead) / RAMP_MS)
    queue = queue.filter((c) => c.end > shown)
    let due = 0
    for (const c of queue) due = Math.max(due, (c.end - shown) / Math.max(c.by - t, FRAME_MS))
    target = Math.max(target, due)
    if (drainBy != null) target = Math.max(target, backlog / Math.max(drainBy - t, FRAME_MS))
    if (idle || speed === 0) speed = Math.min(target, rate)
    const maxStep = (rate * dt) / SLEW_MS
    speed += Math.max(-maxStep, Math.min(maxStep, target - speed))
    // the end-of-turn cap is a promise: it is met even when the slew would be slower
    speed = Math.max(speed, due)
    if (drainBy != null) speed = Math.max(speed, backlog / Math.max(drainBy - t, FRAME_MS))
    owed = Math.min(owed + speed * dt, backlog)
    const want = shown + Math.floor(owed + 1e-9)
    const next = snapToGrapheme(text, shown, want)
    if (next > shown) {
      owed = Math.max(0, owed - (next - shown))
      paint(next)
    }
    if (shown < total) handle = o.raf(step)
    else {
      cancelFrame()
      settleDrain()
    }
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
      if (o.hidden?.() && !frozen) return void (total !== shown && paint(total)) // the estimate is left alone
      if (!o.paced) return void schedule()
      if (budgetMs != null) {
        hardAt = Math.max(hardAt ?? 0, now + budgetMs)
        return void schedule()
      }
      queue.push({ end: total, by: now + MAX_LAG_MS })
      // the output rate: chars per ms over a window of the feed, smoothed
      if (winStart == null) {
        winStart = now // the chunk that opens the window only marks its start: its chars were the previous window's
        winChars = 0
      } else {
        winChars += chars
        const span = now - winStart
        if (span >= RATE_WINDOW_MS) {
          const sample = Math.min(MAX_RATE, Math.max(MIN_RATE, winChars / span))
          rate = rateKnown ? rate * (1 - RATE_EWMA) + sample * RATE_EWMA : sample
          rateKnown = true
          winStart = now
          winChars = 0
        }
      }
      schedule()
    },
    drain(capMs = DRAIN_CAP_MS) {
      const total = o.getText().length
      if (frozen || !o.paced || o.hidden?.() || total <= shown) return Promise.resolve()
      drainBy = o.now() + capMs
      schedule()
      return new Promise<void>((r) => drainWaiters.push(r))
    },
    flush() {
      cancelFrame()
      owed = 0
      hardAt = null
      queue = []
      settleDrain()
      // after Stop nothing of the buffered answer is revealed any more: the end of the turn shows what the server kept
      if (frozen) return
      const total = o.getText().length
      seen = total
      if (total !== shown) paint(total)
    },
    freeze() {
      frozen = true
      cancelFrame()
      owed = 0
      settleDrain()
    },
    frozen: () => frozen,
    shown: () => shown,
  }
}
