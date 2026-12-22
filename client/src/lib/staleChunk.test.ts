import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isChunkLoadError, reloadOnceForStaleChunk, installStaleChunkRecovery, RELOAD_FLAG, HEALTHY_MS } from './staleChunk.ts'

const mem = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }
}

test('detects the browser wordings of a failed lazy chunk, and nothing else', () => {
  assert.equal(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/starterKit-A.js')), true)
  assert.equal(isChunkLoadError(new TypeError('error loading dynamically imported module')), true)
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true)
  assert.equal(isChunkLoadError(new Error('kit incompleto: a.css')), false)
  assert.equal(isChunkLoadError(undefined), false)
})

test('reloads once; the second stale chunk in the same tab never reloads again (no loop)', () => {
  const store = mem()
  let reloads = 0
  assert.equal(reloadOnceForStaleChunk(store, () => reloads++), true)
  assert.equal(reloadOnceForStaleChunk(store, () => reloads++), false)
  assert.equal(reloadOnceForStaleChunk(store, () => reloads++), false)
  assert.equal(reloads, 1)
})

test('unusable storage never reloads (it could not guard the loop)', () => {
  let reloads = 0
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => {}, removeItem: () => {} }
  assert.equal(reloadOnceForStaleChunk(broken, () => reloads++), false)
  assert.equal(reloadOnceForStaleChunk(undefined, () => reloads++), false)
  assert.equal(reloads, 0)
})

test('vite:preloadError reloads once; the flag clears only after the page stayed healthy', () => {
  const store = mem()
  let handler: () => void = () => {}
  const timers: Array<[() => void, number]> = []
  let reloads = 0
  installStaleChunkRecovery({ addEventListener: ((t: string, h: () => void) => { if (t === 'vite:preloadError') handler = h }) as never }, store, () => reloads++, (f, ms) => timers.push([f, ms]))
  handler()
  handler()
  assert.equal(reloads, 1)
  assert.ok(store.getItem(RELOAD_FLAG))
  assert.equal(timers[0]![1], HEALTHY_MS)
  timers[0]![0]() // healthy for HEALTHY_MS
  assert.equal(store.getItem(RELOAD_FLAG), null)
  handler() // a later deploy may recover again
  assert.equal(reloads, 2)
})
