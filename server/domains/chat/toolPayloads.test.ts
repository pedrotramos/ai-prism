// SH1 (D84): the author-only rule for tool payloads, and its COST: the admin policy is read at most once per thread, and not at all
// for a thread of one's own (operation counts, not wall time).
//
//   node --test server/domains/chat/toolPayloads.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { authorOfMessage, payloadHiddenFor } from './toolPayloads.ts'

function client(policy: unknown) {
  const calls: string[] = []
  return {
    calls,
    async query(sql: string) {
      calls.push(sql)
      return { rows: policy === undefined ? [] : [{ value: policy }] }
    },
  }
}
const authors = (o: Record<string, string>) => new Map<unknown, string>(Object.entries(o))

test('a thread of one\'s own costs no statement', async () => {
  const c = client(undefined)
  const hidden = await payloadHiddenFor(c, 'Ana@Corp.test', ['1', '2'], authors({ 1: 'ana@corp.test', 2: 'ana@corp.test' }))
  assert.equal(c.calls.length, 0)
  assert.equal(hidden('1'), false)
})

test('someone else\'s payload is hidden; the policy is read ONCE however many messages and tool calls there are', async () => {
  const c = client(undefined) // default policy: author_only
  const ids = Array.from({ length: 50 }, (_, i) => String(i))
  const hidden = await payloadHiddenFor(c, 'ana@corp.test', ids, authors(Object.fromEntries(ids.map((i) => [i, Number(i) % 2 ? 'bea@corp.test' : 'ana@corp.test']))))
  assert.equal(c.calls.length, 1)
  assert.equal(hidden('1'), true)
  assert.equal(hidden('2'), false)
  assert.equal(c.calls.length, 1, 'asking per message reads nothing more')
})

test('sharedToolPayloads = all shows everything', async () => {
  const c = client({ sharedToolPayloads: 'all' })
  const hidden = await payloadHiddenFor(c, 'ana@corp.test', ['1'], authors({ 1: 'bea@corp.test' }))
  assert.equal(hidden('1'), false)
})

test('a hand-edited policy value is the default (author_only), never "show all"', async () => {
  const c = client({ sharedToolPayloads: 'EVERYONE' })
  assert.equal((await payloadHiddenFor(c, 'ana@corp.test', ['1'], authors({ 1: 'bea@corp.test' })))('1'), true)
})

test('a message with no author belongs to the chat\'s creator; a message with neither is nobody\'s', async () => {
  assert.equal(authorOfMessage({ sent_by: null, session_owner: 'Ana@Corp.Test' }), 'ana@corp.test')
  assert.equal(authorOfMessage({ sent_by: 'bea@corp.test', session_owner: 'ana@corp.test' }), 'bea@corp.test')
  assert.equal(authorOfMessage({}), '')
  const c = client(undefined)
  const hidden = await payloadHiddenFor(c, 'ana@corp.test', ['1'], authors({ 1: authorOfMessage({}) }))
  assert.equal(hidden('1'), true, 'an unknown author is hidden from everyone')
})
