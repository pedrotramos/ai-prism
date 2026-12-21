// The per-conversation web search switch of the tools menu: a recorded { kind: 'web-search', off: true } ref
// opts the conversation out; anything else (no ref, an on ref, other tools, junk) leaves the tool on.
// Run: node --test server/domains/web/webSearch/optOut.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { webSearchOptedOut } from './index.ts'

test('a web-search ref with off:true opts the conversation out', () => {
  assert.equal(webSearchOptedOut([{ kind: 'genie-one' }, { kind: 'web-search', off: true }]), true)
})

test('no ref, an on ref, other tools marked off and junk all leave it on', () => {
  assert.equal(webSearchOptedOut(undefined), false)
  assert.equal(webSearchOptedOut([]), false)
  assert.equal(webSearchOptedOut([{ kind: 'web-search' }]), false)
  assert.equal(webSearchOptedOut([{ kind: 'image-gen', off: true }, { kind: 'mcp-external', off: true }]), false)
  assert.equal(webSearchOptedOut([null, 7, 'web-search']), false)
  assert.equal(webSearchOptedOut({ kind: 'web-search', off: true }), false)
})
