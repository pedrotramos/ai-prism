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
}
export interface Pacer {
  /** the text grew (tokens were appended to what getText returns); `budgetMs` overrides the lag this chunk may have (0: history, shown at the next frame) */
  push: (budgetMs?: number) => void
  /** show everything now (a sequence point: a tool call, the blocks, the end of the turn) */
  flush: () => void
  /** Stop: keep what is on screen, reveal nothing more until flush */
  freeze: () => void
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
  // no segmenter: at least never split a surrogate pair
  const c = text.charCodeAt(want - 1)
  return c >= 0xd800 && c <= 0xdbff ? Math.max(from, want - 1) : want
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
  const cancelFrame = () => {
    if (handle != null) o.caf(handle)
    handle = null
    last = null
  }
  const schedule = () => {
    if (handle == null && !frozen) handle = o.raf(step)
  }

  function step() {
    const t = o.now() // the pacer's own clock: the deadlines are on it
    handle = null
    if (frozen) return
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
      frozen = false
      queue = []
      owed = 0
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
    shown: () => shown,
  }
}
