import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { isChunkLoadError, installStaleChunkNotice, markStaleChunk, isStaleChunk, subscribeStaleChunk, resetStaleChunkForTests } from './staleChunk.ts'

beforeEach(resetStaleChunkForTests)

test('detects the browser wordings of a failed lazy chunk, and nothing else', () => {
  assert.equal(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/starterKit-A.js')), true)
  assert.equal(isChunkLoadError(new TypeError('error loading dynamically imported module')), true)
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true)
  assert.equal(isChunkLoadError(new Error('kit incompleto: a.css')), false)
  assert.equal(isChunkLoadError(undefined), false)
})

test('many failing chunks raise ONE notice', () => {
  let n = 0
  subscribeStaleChunk(() => n++)
  markStaleChunk()
  markStaleChunk()
  markStaleChunk()
  assert.equal(n, 1)
  assert.equal(isStaleChunk(), true)
})

test('vite:preloadError and chunk rejections raise the notice; other rejections do not; nothing ever reloads', () => {
  const h: Record<string, (e: unknown) => void> = {}
  installStaleChunkNotice({ addEventListener: ((t: string, f: (e: unknown) => void) => void (h[t] = f)) as never })
  h.unhandledrejection!({ reason: new Error('boom') })
  assert.equal(isStaleChunk(), false)
  h.unhandledrejection!({ reason: new TypeError('Failed to fetch dynamically imported module: /assets/a.js') })
  assert.equal(isStaleChunk(), true)
  resetStaleChunkForTests()
  h['vite:preloadError']!({})
  assert.equal(isStaleChunk(), true)
})
