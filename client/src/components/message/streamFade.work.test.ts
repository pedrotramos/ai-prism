// smooth-stream: a 5k-token answer from a fast model (200 tok/s in 40-token bursts) costs a bounded amount of WORK per frame (counted, not timed):
// one paint per frame at most, only the live paragraph parsed, a handful of fade spans, and the earlier text never re-wrapped.
//   node --test client/src/components/message/streamFade.work.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPacer, FRAME_MS } from '../../lib/streamPacer.ts'
import { splitStableMarkdown } from './streamChunks.ts'
import { commitFade, fadePlugin, newFadeState } from './streamFade.ts'

test('5k tokens, 40-token bursts: work per frame is bounded by the live paragraph', () => {
  const para = (i: number) => Array.from({ length: 90 }, (_, j) => `w${i}x${j}`).join(' ') // ~90 tokens, ~600 chars
  const full = Array.from({ length: 56 }, (_, i) => para(i)).join('\n\n') // ~5k tokens
  const burst = 40 * 5 // chars per 40-token burst (~5 chars a token incl. space), one every 200 ms
  let t = 0
  let id = 0
  const q = new Map<number, () => void>()
  let text = ''
  let paints = 0
  let tailChars = 0 // chars the markdown parse is handed, summed over paints (frozen pieces are memoised: not re-parsed)
  let textNodes = 0
  let maxSpans = 0
  let respanned = 0 // a span whose text is not exactly the text it had last frame (an old span being rewritten)
  const seen = new Map<number, string>() // start offset -> text of a span
  let st = newFadeState()
  let piece = 0 // the key of the live MarkdownPiece: a new block is a new component with a fresh state
  const pacer = createPacer({
    getText: () => text,
    paint: (n) => {
      paints++
      const { frozen, tail } = splitStableMarkdown(text.slice(0, n))
      if (frozen.length !== piece) (piece = frozen.length), (st = newFadeState()), seen.clear()
      tailChars += tail.length
      const p = { type: 'element', tagName: 'p', properties: {}, children: [{ type: 'text', value: tail }] }
      fadePlugin(st)()({ type: 'root', children: [p] } as any)
      textNodes += p.children.length
      maxSpans = Math.max(maxSpans, p.children.length)
      let off = 0
      for (const c of p.children as any[]) {
        const v = c.type === 'text' ? c.value : c.children[0].value
        if (c.type !== 'text') {
          const prev = seen.get(off)
          if (prev != null && !v.startsWith(prev) && !prev.startsWith(v)) respanned++
          seen.set(off, v)
        }
        off += v.length
      }
      commitFade(st, t)
    },
    now: () => t,
    raf: (cb) => (q.set(++id, () => cb(t)), id),
    caf: (h) => void q.delete(h),
    paced: true,
  })
  const frame = () => {
    t += FRAME_MS
    const cbs = [...q.values()]
    q.clear()
    cbs.forEach((cb) => cb())
  }
  let fed = 0
  let nextBurst = 0
  let frames = 0
  while (fed < full.length || q.size) {
    if (fed < full.length && t >= nextBurst) {
      text += full.slice(fed, fed + burst)
      fed += burst
      nextBurst += 200
      pacer.push()
    }
    frame()
    frames++
    assert.ok(frames < 100000)
  }
  assert.equal(text.length, full.length)
  assert.ok(paints <= frames, `${paints} paints in ${frames} frames`)
  const maxPara = 700
  assert.ok(tailChars <= paints * maxPara, `tail chars parsed ${tailChars} for ${paints} paints`)
  assert.ok(maxSpans <= 30, `max spans in the live block: ${maxSpans}`)
  assert.equal(respanned, 0, 'an earlier span was rewritten')
})
