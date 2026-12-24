import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isMissingConversation, routeLeavesChat, shouldRecordConfirmedStyle, withNewSession, withSessionPrompt } from './useSessions.ts'

const sessions = [{ id: '24' }, { id: '25' }]

test('an id that is not in the list and has no messages is missing', () => {
  assert.equal(isMissingConversation({ id: '999999', sessions, messages: [] }), true)
})

test('an id in the list is not missing even when it has no messages yet', () => {
  assert.equal(isMissingConversation({ id: '25', sessions, messages: [] }), false)
})

test('an id outside the (paged) list that has messages is not missing', () => {
  assert.equal(isMissingConversation({ id: '3', sessions, messages: [{ id: '1', role: 'user' }] }), false)
})

test('ids compare as strings (the hash gives "25", an API may give 25)', () => {
  assert.equal(isMissingConversation({ id: '25', sessions: [{ id: 25 }], messages: [] }), false)
})

test('a load that failed with a not-found error is missing; any other failure is not', () => {
  assert.equal(isMissingConversation({ id: 'abc', sessions, messages: [], error: new Error('invalid input syntax for type bigint: "abc"') }), true)
  assert.equal(isMissingConversation({ id: '999', sessions, messages: [], error: new Error('HTTP 503') }), false)
})

test('a server error whose text merely says "not found" is a load error, not a missing chat', () => {
  assert.equal(isMissingConversation({ id: '5', sessions, messages: [], error: new Error('Genie space not found') }), false)
  assert.equal(isMissingConversation({ id: '5', sessions, messages: [], error: new Error('HTTP 404') }), true)
})

// W2-4 item 8: a style the server accepted must survive leaving and reopening the chat. The loader reads the
// prompt from the sessions snapshot, so a confirmed save has to land in that snapshot (a failed one must not).
test('withSessionPrompt puts a confirmed style into the snapshot row of that chat only', () => {
  const list = [
    { id: '24', title: 'a', system_prompt: null },
    { id: 25, title: 'b', system_prompt: 'old' },
  ]
  const next = withSessionPrompt(list, '25', 'Executive')
  assert.equal(next[1]!.system_prompt, 'Executive') // ids compare as strings (number in the row, string from the URL)
  assert.equal(next[0], list[0]) // untouched rows keep their identity
  assert.notEqual(next, list)
  assert.equal(list[1]!.system_prompt, 'old') // the input is not mutated
})

test('withSessionPrompt leaves the list as it is when the chat is not in it', () => {
  const list = [{ id: '24', system_prompt: 'x' }]
  assert.equal(withSessionPrompt(list, '999', 'y'), list)
  assert.equal(withSessionPrompt(list, null, 'y'), list)
})

test('shouldRecordConfirmedStyle: an older save that lands after a newer accepted one does not overwrite it', () => {
  assert.equal(shouldRecordConfirmedStyle(0, 1), true)
  assert.equal(shouldRecordConfirmedStyle(2, 3), true)
  assert.equal(shouldRecordConfirmedStyle(3, 2), false)
  assert.equal(shouldRecordConfirmedStyle(3, 3), false)
})

test('routeLeavesChat: another conversation or a new chat leaves the chat; the same one and other views do not', () => {
  assert.equal(routeLeavesChat({ view: 'chat', sessionId: '24' }, '25'), true)
  assert.equal(routeLeavesChat({ view: 'chat', sessionId: null }, '25'), true)
  assert.equal(routeLeavesChat({ view: 'chat', sessionId: 25 }, '25'), false) // ids compare as text
  assert.equal(routeLeavesChat({ view: 'history' }, '25'), false)
  assert.equal(routeLeavesChat({ view: 'projects', projectId: '3' }, '25'), false)
})

test('withNewSession puts the new chat first, once, and never reorders or duplicates on a repeat', () => {
  type Row = { id: string | number; title?: string; model?: string }
  const a: Row[] = withNewSession<Row>([{ id: '1', title: 'Old' }], { id: '2', title: 'Compare a receita…', model: 'm' })
  assert.deepEqual(a.map((s) => s.id), ['2', '1'])
  assert.equal(a[0]?.title, 'Compare a receita…')
  const b = withNewSession<Row>(a, { id: 2, title: 'again' })
  assert.deepEqual(b.map((s) => s.id), ['2', '1'])
  assert.equal(b[0]?.title, 'Compare a receita…', 'an entry already there is left untouched')
})

test('withNewSession stamps a row without dates as created now, so the sidebar files it under Today (feedback 4)', () => {
  type Row = { id: string | number; title?: string; created_at?: string; updated_at?: string }
  const now = new Date(2026, 11, 24, 9, 30)
  const [row] = withNewSession<Row>([], { id: '3', title: 'Qual o preço de BTC agora?' }, now)
  assert.equal(row?.created_at, now.toISOString())
  assert.equal(row?.updated_at, now.toISOString())
  const [kept] = withNewSession<Row>([], { id: '4', created_at: '2026-12-01T00:00:00.000Z' }, now)
  assert.equal(kept?.created_at, '2026-12-01T00:00:00.000Z')
})
