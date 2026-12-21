// The live-build streamer (server/deckSlideStream.ts): turns the growing raw text of ONE slide call into
// append-only, sanitized `deck_slide_delta` chunks, at most 10 per second.
//
//   node --test server/deckSlideStream.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSlideStreamer } from './deckSlideStream.ts'
import { sanitizeDeckSlideHtml } from './domains/branding/sanitizeDsHtml.ts'

type Delta = { chunk: string; reset?: boolean }

function rig(minIntervalMs = 100) {
  let t = 1_000
  const deltas: Delta[] = []
  const times: number[] = []
  // the injected sleep advances the fake clock, so a flush that waits out the interval is visible in `times`
  const s = createSlideStreamer({ onDelta: (d) => (deltas.push(d), times.push(t)), now: () => t, minIntervalMs, sleep: async (ms) => void (t += ms) })
  const joined = () => deltas.reduce((acc, d) => (d.reset ? d.chunk : acc + d.chunk), '')
  return { s, deltas, times, joined, tick: (ms: number) => (t += ms) }
}

test('nothing is emitted before the <section> opens; fences and prose before it are dropped', () => {
  const r = rig()
  r.tick(500)
  r.s.push('```html\n')
  r.s.push('```html\nHere is the slide:\n')
  assert.deepEqual(r.deltas, [])
  r.tick(200)
  r.s.push('```html\nHere is the slide:\n<section class="slide"><h2>Receita cresceu 12%</h2>')
  assert.equal(r.joined(), '<section class="slide"><h2>Receita cresceu 12%</h2>')
})

test('coalesces: at most one delta per interval (10 per second), the tail goes out on flush', async () => {
  const r = rig(100)
  r.tick(150)
  let raw = '<section class="slide">'
  r.s.push(raw)
  const first = r.deltas.length
  assert.equal(first, 1)
  for (let i = 0; i < 20; i++) {
    r.tick(4) // 20 tokens inside 100 ms
    raw += `<p>${i}</p>`
    r.s.push(raw)
  }
  assert.equal(r.deltas.length, first, 'tokens inside the interval are held back')
  await r.s.flush()
  assert.equal(r.deltas.length, first + 1)
  assert.ok(r.joined().includes('<p>19</p>'))
  // sustained: 5 s of 10 ms ticks → ≤ 10 events per second
  const r2 = rig(100)
  let raw2 = '<section class="slide">'
  let n = 0
  for (let ms = 0; ms < 5_000; ms += 10) {
    r2.tick(10)
    raw2 += 'x'
    r2.s.push(raw2)
    n++
  }
  assert.ok(n === 500 && r2.deltas.length <= 50, `got ${r2.deltas.length} deltas in 5 s`)
})

test('append-only: every delta extends what was sent; the joined text is the sanitized prefix of the final slide', async () => {
  const r = rig(0)
  const full = '<section class="slide" style="display:flex"><h2 class="t">Título</h2><ul><li>um</li><li>dois</li></ul></section>'
  for (let i = 1; i <= full.length; i++) {
    r.tick(1)
    r.s.push(full.slice(0, i))
  }
  await r.s.flush()
  assert.ok(r.deltas.every((d) => !d.reset), 'a clean stream never resets')
  const finalClean = sanitizeDeckSlideHtml(full)
  assert.ok(finalClean.startsWith(r.joined()) || r.joined().startsWith(finalClean.replace(/<\/section>$/, '')), r.joined())
  assert.ok(r.joined().includes('<li>dois</li>'))
})

test('a trailing incomplete tag, entity or fence is held back until it completes', () => {
  const r = rig(0)
  r.tick(1)
  r.s.push('<section class="slide"><h2>A &am')
  assert.ok(!/&am/.test(r.joined()), r.joined())
  r.tick(1)
  r.s.push('<section class="slide"><h2>A &amp; B</h2><di')
  assert.ok(!r.joined().includes('<di'), r.joined())
  assert.ok(r.joined().includes('A &amp; B'))
  r.tick(1)
  r.s.push('<section class="slide"><h2>A &amp; B</h2><div>x</div></section>\n``')
  assert.ok(!r.joined().includes('`'))
})

test('a <style> block is applied only once it closes', () => {
  const r = rig(0)
  r.tick(1)
  r.s.push('<section class="slide"><style>.a{color:red}.b{col')
  assert.ok(!r.joined().includes('<style'), 'half a stylesheet is not sent')
  r.tick(1)
  r.s.push('<section class="slide"><style>.a{color:red}.b{color:blue}</style><h2>x</h2>')
  assert.ok(r.joined().includes('<style>.a{color:red}.b{color:blue}</style>'))
})

test('sanitized like the final slide: scripts, handlers, remote images and javascript: urls never leave the server', async () => {
  const r = rig(0)
  r.tick(1)
  r.s.push(
    '<section class="slide"><script>alert(1)</script><img src="https://evil.example/p.png" onerror="alert(2)">' +
      '<a href="javascript:alert(3)">go</a><div onclick="x()" style="background:url(https://evil.example/b.png)">ok</div>' +
      '<iframe src="https://evil.example"></iframe><h2>Título</h2>',
  )
  await r.s.flush()
  const out = r.joined()
  assert.ok(out.includes('Título'))
  assert.ok(!/<script|onerror|onclick|javascript:|<iframe|evil\.example/i.test(out), out)
})

test('a sanitizer rewrite that is not an extension resets the view instead of corrupting it', () => {
  const r = rig(0)
  r.tick(1)
  let calls = 0
  const deltas: Delta[] = []
  const s = createSlideStreamer({
    onDelta: (d) => deltas.push(d),
    now: () => 1,
    minIntervalMs: 0,
    // an adversarial sanitizer whose output for a longer input is not an extension of the shorter one
    sanitize: (h) => (calls++ === 0 ? h.replace('A', 'Z') : h),
  })
  s.push('<section class="slide">A')
  s.push('<section class="slide">AB<b>c</b>')
  assert.equal(deltas.at(-1)?.reset, true)
  assert.ok(deltas.at(-1)!.chunk.includes('AB'))
  void r
})

test('a slide past the cap stops streaming (the final deck_slide corrects it)', () => {
  const r = rig(0)
  r.tick(1)
  r.s.push('<section class="slide">' + 'a'.repeat(70_000))
  const n = r.deltas.length
  r.tick(1)
  r.s.push('<section class="slide">' + 'a'.repeat(80_000))
  assert.equal(r.deltas.length, n)
})

test('flush does not bypass the 100 ms per-slide event interval', () => {
  let t = 0
  const times: number[] = []
  const s = createSlideStreamer({ onDelta: () => times.push(t), now: () => t })
  for (let i = 0; i < 10; i++) {
    t += 100
    s.push(`<section>${i}`)
  }
  t += 1
  s.push('<section>final')
  void s.flush()
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i]! - times[i - 1]! >= 100, `deltas were ${times[i]! - times[i - 1]!} ms apart`)
  }
})

test('the rate limit holds on every path: pushes, the merged final flush and a reset are all >= the interval apart', async () => {
  const r = rig(100)
  let raw = '<section class="slide">'
  for (let i = 0; i < 40; i++) {
    r.tick(7)
    raw += `<p>${i}</p>`
    r.s.push(raw)
  }
  r.tick(1)
  r.s.push(raw + '<p>last</p>')
  await r.s.flush()
  assert.ok(r.joined().includes('<p>last</p>'), 'the tail is delivered, merged into one event')
  for (let i = 1; i < r.times.length; i++) assert.ok(r.times[i]! - r.times[i - 1]! >= 100, `deltas were ${r.times[i]! - r.times[i - 1]!} ms apart`)
})

test('a reset is an event like any other: it waits for the interval too', async () => {
  const sanitize = (() => {
    let n = 0
    return (h: string) => (n++ === 0 ? h.replace('A', 'Z') : h)
  })()
  let t = 0
  const times: number[] = []
  const deltas: Delta[] = []
  const s = createSlideStreamer({ onDelta: (d) => (deltas.push(d), times.push(t)), now: () => t, sanitize, sleep: async (ms) => void (t += ms) })
  t = 10
  s.push('<section class="slide">A')
  t = 20
  s.push('<section class="slide">AB<b>c</b>')
  await s.flush()
  assert.equal(deltas.at(-1)?.reset, true)
  assert.ok(times[1]! - times[0]! >= 100)
})

test('a slide that contains the cut marker still streams past it', () => {
  const r = rig(0)
  r.tick(1)
  r.s.push('<section class="slide"><p>~prism-cut-7f3a~ one</p><p>two</p>')
  assert.ok(r.joined().includes('two'), r.joined())
})
