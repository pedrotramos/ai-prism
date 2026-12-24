// smooth-stream: the pacer that reveals a streamed answer steadily, driven by a fake clock and a fake frame loop.
//   node --test client/src/lib/streamPacer.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createPacer, snapFallback, FRAME_MS, MAX_LAG_MS, DRAIN_CAP_MS, LEAD_MS } from './streamPacer.ts'

// a fake browser: a clock, a frame queue (one frame every FRAME_MS) and a text the test appends to
function rig(paced = true) {
  let t = 0
  let id = 0
  const q = new Map<number, (t: number) => void>()
  let text = ''
  const paints: { at: number; shown: number }[] = []
  const pacer = createPacer({
    getText: () => text,
    paint: (shown) => paints.push({ at: t, shown }),
    now: () => t,
    raf: (cb) => (q.set(++id, cb), id),
    caf: (h) => void q.delete(h),
    paced,
  })
  const frame = () => {
    t += FRAME_MS
    const cbs = [...q.values()]
    q.clear()
    for (const cb of cbs) cb(t)
  }
  return {
    pacer,
    paints,
    now: () => t,
    pending: () => q.size,
    text: () => text,
    feed: (s: string) => {
      text += s
      pacer.push()
    },
    feedHistory: (s: string) => {
      text += s
      pacer.push(0)
    },
    run: (ms: number) => {
      const end = t + ms
      while (t < end - 1e-6) frame()
    },
    frame,
  }
}

const chars = (n: number, ch = 'a') => (ch.repeat(Math.ceil(n / ch.length))).slice(0, n)
const words = (n: number) => {
  let s = ''
  for (let i = 0; s.length < n; i++) s += `word${i} `
  return s.slice(0, n)
}

test('bursty input (400 chars, a 600 ms gap, 400 more) is revealed steadily: no frame jumps, no stall', () => {
  const r = rig()
  r.feed(words(400))
  r.run(600)
  r.feed(words(400))
  r.run(4000)
  const sizes = r.paints.map((p, i) => p.shown - (r.paints[i - 1]?.shown ?? 0))
  assert.equal(r.paints.at(-1)!.shown, 800, 'everything is revealed')
  assert.ok(Math.max(...sizes) <= 20, `no frame reveals more than 20 chars (max ${Math.max(...sizes)})`)
  // from the first to the last paint, almost every frame grows the text
  const frames = Math.round((r.paints.at(-1)!.at - r.paints[0]!.at) / FRAME_MS) + 1
  assert.ok(r.paints.length / frames >= 0.9, `the text grows on ${r.paints.length} of ${frames} frames`)
})

test('the lag is bounded: every chunk is fully shown MAX_LAG_MS (+ a frame) after it arrived', () => {
  const r = rig()
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  for (let i = 0; i < 40; i++) {
    const n = 1 + Math.floor(rnd() * 600)
    r.feed(words(n))
    const arrivedAt = r.now()
    const total = r.text().length
    r.run(MAX_LAG_MS + 2 * FRAME_MS)
    const done = r.paints.find((p) => p.shown >= total)
    assert.ok(done && done.at - arrivedAt <= MAX_LAG_MS + 2 * FRAME_MS, `chunk ${i} (${n} chars) shown after ${done ? (done.at - arrivedAt).toFixed(0) : 'never'} ms`)
    r.run(Math.floor(rnd() * 300))
  }
})

test('a small first chunk paints at the very first frame (time to first token is not worse)', () => {
  const r = rig()
  r.feed('Hello')
  r.frame()
  assert.ok(r.paints.length === 1 && r.paints[0]!.shown > 0, 'something is visible after one frame')
  const r2 = rig()
  r2.feed(words(400))
  r2.frame()
  assert.ok(r2.paints[0]!.shown > 0, 'a big first chunk starts to show at the first frame')
})

test('flush shows everything at once and stops the frame loop', () => {
  const r = rig()
  r.feed(words(900))
  r.run(40)
  r.pacer.flush()
  assert.equal(r.paints.at(-1)!.shown, 900)
  assert.equal(r.pending(), 0)
  const n = r.paints.length
  r.run(300)
  assert.equal(r.paints.length, n, 'no paint after the flush')
})

test('freeze keeps what is shown: nothing more is revealed, and the loop is idle', () => {
  const r = rig()
  r.feed(words(800))
  r.run(80)
  const was = r.pacer.shown()
  assert.ok(was > 0 && was < 800)
  r.pacer.freeze()
  r.feed(words(200))
  r.run(1000)
  assert.equal(r.pacer.shown(), was)
  assert.equal(r.pending(), 0)
  const n = r.paints.length
  r.pacer.flush() // a sequence point after Stop (a notice, the end of the turn) never reveals the buffered answer
  assert.equal(r.paints.length, n)
  assert.equal(r.pacer.shown(), was)
})

test('graphemes stay whole: no paint lands inside a surrogate pair, a ZWJ emoji, a flag or a combining mark', () => {
  const unit = 'ok 👨‍👩‍👧‍👦 🇧🇷 é ação 😀 '
  const r = rig()
  r.feed(unit.repeat(40))
  r.run(8000)
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const bounds = new Set<number>([0])
  for (const s of seg.segment(r.text())) bounds.add(s.index + s.segment.length)
  for (const p of r.paints) assert.ok(bounds.has(p.shown), `paint at ${p.shown} splits a grapheme`)
  assert.equal(r.paints.at(-1)!.shown, r.text().length)
})

test('grapheme boundaries stay whole when Intl.Segmenter is unavailable', () => {
  const moduleUrl = new URL('./streamPacer.ts', import.meta.url).href
  const script = `delete Intl.Segmenter; const { snapToGrapheme } = await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify([snapToGrapheme('e\\u0301', 0, 1), snapToGrapheme('👨‍👩‍👧‍👦', 0, 2), snapToGrapheme('😀', 0, 1)]))`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [0, 0, 0])
})

test('a replay (history, signalled with push(0)) shows at the next frame, no re-typing', () => {
  const r = rig()
  r.text()
  r.feedHistory(words(8500))
  r.frame()
  assert.equal(r.paints.length, 1)
  assert.equal(r.paints[0]!.shown, r.text().length)
})

test('prefers-reduced-motion: each chunk is shown whole at the next frame', () => {
  const r = rig(false)
  r.feed(words(400))
  r.frame()
  assert.deepEqual(r.paints.map((p) => p.shown), [400])
  r.feed(words(50))
  r.frame()
  assert.deepEqual(r.paints.map((p) => p.shown), [400, 450])
})

test('work is counted, not timed: one paint per frame at most, and no frame is requested once everything is shown', () => {
  const r = rig()
  for (let i = 0; i < 100; i++) {
    r.feed(words(30))
    r.run(25)
  }
  r.run(MAX_LAG_MS + 100)
  assert.equal(r.paints.at(-1)!.shown, r.text().length)
  const frames = new Set(r.paints.map((p) => Math.round(p.at / FRAME_MS)))
  assert.equal(frames.size, r.paints.length, 'at most one paint per frame')
  assert.equal(r.pending(), 0, 'the loop is idle when nothing is left to show')
})

test('steady small chunks (a token every few ms) never fall behind by more than a couple of frames', () => {
  const r = rig()
  for (let i = 0; i < 200; i++) {
    r.feed('tok ')
    r.run(15)
    assert.ok(r.text().length - r.pacer.shown() <= 150, `behind by ${r.text().length - r.pacer.shown()} chars at chunk ${i}`)
  }
})

test('the fallback without Intl.Segmenter cuts on grapheme boundaries too (every cut of a mixed text is one the real segmenter also allows)', () => {
  const text = 'ok e\u0301 👨‍👩‍👧‍👦 🇧🇷🇺🇸 👍🏽 ❤️ ação 😀 a\u0308\u0323 🏴󠁧󠁢󠁥󠁮󠁧󠁿 x'.repeat(5)
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const ok = new Set<number>([0])
  for (const g of seg.segment(text)) ok.add(g.index + g.segment.length)
  for (let want = 0; want <= text.length; want++) {
    const cut = snapFallback(text, 0, want)
    assert.ok(cut <= want, 'never reveals more than asked')
    assert.ok(ok.has(cut), `cut ${cut} (wanted ${want}) is inside a grapheme`)
  }
})

test('a hidden tab shows the text at once (no frames run there) and the pace estimate is not polluted', () => {
  let t = 0
  let text = ''
  const paints: number[] = []
  let hidden = true
  const pacer = createPacer({ getText: () => text, paint: (n) => paints.push(n), now: () => t, raf: () => 1, caf: () => {}, paced: true, hidden: () => hidden })
  text = 'abcdef'
  pacer.push()
  assert.deepEqual(paints, [6])
  hidden = false
  text += 'gh'
  t = 50
  pacer.push()
  assert.deepEqual(paints, [6]) // visible again: paced, shown by the next frame
})

test('a tab hidden AFTER the push: the pending frame shows everything at once (QA r1 repro)', () => {
  let now = 0
  const text = 'A queued answer waiting for the next animation frame.'
  let shown = 0
  let hidden = false
  let next = 0
  const frames = new Map<number, (t: number) => void>()
  const pacer = createPacer({
    getText: () => text,
    paint: (n) => { shown = n },
    now: () => now,
    raf: (cb) => (frames.set(++next, cb), next),
    caf: (h) => void frames.delete(h),
    paced: true,
    hidden: () => hidden,
  })
  pacer.push()
  assert.equal(shown, 0)
  hidden = true
  now = FRAME_MS
  const cb = frames.values().next().value!
  frames.clear()
  cb(now)
  assert.equal(shown, text.length)
})

test('visibilitychange to hidden flushes the queued text without waiting for a frame, and unsubscribes when done', () => {
  let shown = 0
  const text = 'abcdefghij'.repeat(5)
  let hidden = false
  const subs = new Set<() => void>()
  const pacer = createPacer({
    getText: () => text,
    paint: (n) => { shown = n },
    now: () => 0,
    raf: () => 1,
    caf: () => {},
    paced: true,
    hidden: () => hidden,
    onVisibility: (cb) => (subs.add(cb), () => void subs.delete(cb)),
  })
  pacer.push()
  assert.equal(subs.size, 1)
  hidden = true
  subs.forEach((f) => f())
  assert.equal(shown, text.length)
  assert.equal(subs.size, 0)
})

// the per-frame growth of a run, from the paints (frames with no paint count as 0), between two times
const growth = (r: ReturnType<typeof rig>, from: number, to: number) => {
  const out: number[] = []
  let prev = r.paints.filter((p) => p.at <= from).at(-1)?.shown ?? 0
  for (let t = from + FRAME_MS; t <= to + 1e-6; t += FRAME_MS) {
    const upto = r.paints.filter((p) => p.at <= t + 1e-6).at(-1)?.shown ?? 0
    out.push(upto - prev)
    prev = upto
  }
  return out
}

test('constant speed under a bursty feed: the same feed in bursts or in drips grows by the same amount per frame (within two chars)', () => {
  const bursty = rig()
  const drip = rig()
  // the same rate (~150 chars/s): 45 chars every 300 ms against 2.5 chars every frame
  for (let i = 0; i < 24; i++) {
    bursty.feed(words(45))
    bursty.run(300)
  }
  for (let i = 0; i < 432; i++) {
    drip.feed('ab'.repeat(3).slice(0, i % 2 ? 3 : 2)) // 2.5 chars per frame
    drip.run(FRAME_MS)
  }
  for (const r of [bursty, drip]) {
    const g = growth(r, 2000, 5000)
    assert.ok(Math.max(...g) - Math.min(...g) <= 2, `per-frame growth ${Math.min(...g)}..${Math.max(...g)} (counted in a steady stretch)`)
    assert.ok(Math.min(...g) >= 1, 'it never stands still while there is a backlog')
  }
})

test('the speed adapts to the measured rate: a fast feed types faster than a slow one', () => {
  const speedOf = (charsPerBurst: number) => {
    const r = rig()
    for (let i = 0; i < 20; i++) {
      r.feed(words(charsPerBurst))
      r.run(250)
    }
    const g = growth(r, 3500, 5000)
    return g.reduce((a, b) => a + b, 0) / g.length
  }
  const slow = speedOf(15) // ~60 chars/s
  const fast = speedOf(75) // ~300 chars/s
  assert.ok(fast > slow * 2.5, `fast ${fast.toFixed(2)} vs slow ${slow.toFixed(2)} chars per frame`)
})

test('a stall does not make the typing sprint: after a long gap the backlog runs down at no more than MAX_BOOST x the rate', () => {
  const r = rig()
  for (let i = 0; i < 10; i++) {
    r.feed(words(30))
    r.run(250)
  }
  r.run(3000) // the model stalls, the screen catches up and idles
  const at = r.now()
  r.feed(words(600)) // then a big burst
  r.run(3000)
  const g = growth(r, at, at + 3000)
  const rate = 30 / 250 // chars per ms
  assert.ok(Math.max(...g) <= rate * 3.2 * FRAME_MS + 1, `max growth ${Math.max(...g)} chars in a frame`)
  assert.equal(r.paints.at(-1)!.shown, r.text().length)
})

test('drain shows the rest within the cap, the text is exact, and the promise resolves', async () => {
  const r = rig()
  r.feed(words(1200))
  r.run(100)
  assert.ok(r.pacer.shown() < 1200)
  let done = false
  const p = r.pacer.drain().then(() => void (done = true))
  r.run(DRAIN_CAP_MS + 2 * FRAME_MS)
  await p
  assert.ok(done)
  assert.equal(r.pacer.shown(), 1200)
  assert.equal(r.paints.at(-1)!.shown, 1200)
  assert.ok(r.paints.at(-1)!.at - 100 <= DRAIN_CAP_MS + 2 * FRAME_MS, 'finished inside the cap')
  assert.equal(r.pending(), 0)
})

test('drain resolves at once for reduced motion, nothing to show, and after flush or freeze', async () => {
  const none = rig()
  await none.pacer.drain()
  const calm = rig(false)
  calm.feed('abc')
  await calm.pacer.drain()
  const f = rig()
  f.feed(words(500))
  f.run(40)
  const p = f.pacer.drain()
  f.pacer.freeze()
  await p
  const g = rig()
  g.feed(words(500))
  const q = g.pacer.drain()
  g.pacer.flush()
  await q
  assert.equal(g.pacer.shown(), 500)
})

test('the lead buffer: inside LEAD_MS of backlog the speed is the measured rate itself', () => {
  const r = rig()
  for (let i = 0; i < 20; i++) {
    r.feed(words(30)) // 120 chars/s
    r.run(250)
  }
  assert.ok(r.text().length - r.pacer.shown() <= (30 * LEAD_MS) / 250 + 30, 'the backlog stays near the lead')
  assert.ok(MAX_LAG_MS >= LEAD_MS)
})

// QA r1 (#465): neither a deadline nor the size of a live backlog may bypass the slew limiter. Speed moves only by ramping.
const warm = () => {
  const r = rig()
  for (let i = 0; i < 20; i++) {
    r.feed('a'.repeat(15)) // 60 chars/s
    r.run(250)
  }
  r.run(3000)
  return r
}

test('a 2,499-char live burst after a measured 60 chars/s feed starts within the bounded rate', () => {
  const r = warm()
  const before = r.pacer.shown()
  for (let i = 0; i < 2499; i++) r.feed('b')
  r.frame()
  assert.ok(r.pacer.shown() - before <= 0.06 * 3 * FRAME_MS + 1, `first-frame growth ${r.pacer.shown() - before}`)
})

test('a live burst above 2,500 chars is never shown at once: it ramps, per-frame growth changes by little, and it clears in about MAX_LAG_MS', () => {
  const r = rig()
  r.feed('x'.repeat(6000))
  const at = r.now()
  const sizes: number[] = []
  let prev = 0
  for (let i = 0; i < Math.ceil((MAX_LAG_MS * 2 + 1000) / FRAME_MS); i++) {
    r.frame()
    sizes.push(r.pacer.shown() - prev)
    prev = r.pacer.shown()
    if (prev >= 6000) break
  }
  assert.equal(r.pacer.shown(), 6000)
  assert.ok(sizes[0]! <= 0.12 * 3 * FRAME_MS, `first frame ${sizes[0]}`)
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i]! - sizes[i - 1]! <= 12, `frame ${i} jumps from ${sizes[i - 1]} to ${sizes[i]}`)
  assert.ok(r.now() - at <= MAX_LAG_MS * 2 + 1000, 'cleared in reasonable time')
})

test('a stall then a burst: the growth never steps up between two frames by more than the slew allows', () => {
  const r = warm()
  for (let i = 0; i < 400; i++) r.feed('c'.repeat(5))
  const sizes: number[] = []
  let prev = r.pacer.shown()
  for (let i = 0; i < 400; i++) {
    r.frame()
    sizes.push(r.pacer.shown() - prev)
    prev = r.pacer.shown()
  }
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i]! - sizes[i - 1]! <= 4, `frame ${i}: ${sizes[i - 1]} -> ${sizes[i]}`)
})
