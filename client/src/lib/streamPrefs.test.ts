// smooth-stream preference: the paced reveal + fade-in of a streamed answer (Settings → Preferences), on by default.
//   node --test client/src/lib/streamPrefs.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { STREAM_MOTION_KEY, readStreamMotion, writeStreamMotion, streamMotionOn } from './streamPrefs.ts'

function store(initial?: string) {
  const m = new Map<string, string>(initial == null ? [] : [[STREAM_MOTION_KEY, initial]])
  ;(globalThis as any).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
  return m
}

test('on by default; only an explicit "off" turns it off', () => {
  store()
  assert.equal(readStreamMotion(), true)
  store('off')
  assert.equal(readStreamMotion(), false)
  store('garbage')
  assert.equal(readStreamMotion(), true)
})

test('write persists and the live value follows', () => {
  const m = store()
  writeStreamMotion(false)
  assert.equal(m.get(STREAM_MOTION_KEY), 'off')
  assert.equal(readStreamMotion(), false)
  writeStreamMotion(true)
  assert.equal(readStreamMotion(), true)
})

test('prefers-reduced-motion wins over the preference', () => {
  store()
  ;(globalThis as any).matchMedia = () => ({ matches: true })
  assert.equal(streamMotionOn(), false)
  ;(globalThis as any).matchMedia = () => ({ matches: false })
  assert.equal(streamMotionOn(), true)
  writeStreamMotion(false)
  assert.equal(streamMotionOn(), false)
  delete (globalThis as any).matchMedia
})
