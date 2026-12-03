// The stored size of chat_tool_calls.result_refs (migration 0035): the application budget and the database CHECK agree, so an accepted
// ref can never fail the answer's commit. Over the budget the ref is trimmed at WRITE time (the last items go first) and the reason is
// logged without any SQL; nothing here ever throws.
//
//   node --test server/resultRefsBudget.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import fs from 'node:fs'
import { fitRefsToBudget, REFS_DB_MAX_BYTES, REFS_MAX_BYTES, REFS_MAX_COLUMNS, refsBytes } from './resultRefsBudget.ts'
import { insertOwnedToolCalls } from './ownerScopedWrites.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- fakes

const item = (i: number, sqlChars = 100) => ({
  kind: 'genie-one', conversationId: `c${i}`, responseId: `r${i}`, itemId: `q${i}`, sql: `SELECT '${'\\'.repeat(sqlChars - 10)}' `,
  columns: [{ name: 'a', type: 'STRING' }], inlineRows: 5000, truncated: true,
})

test('a ref inside the budget is returned untouched, with no log', () => {
  const logs: Loose[] = []
  const refs = { deepLink: null, items: [item(0), item(1)] }
  const out = fitRefsToBudget(refs, { log: (m: string, f: Loose) => logs.push([m, f]) })
  assert.deepEqual(out, refs)
  assert.equal(logs.length, 0)
})

test('four maximum-length items fit the budget (the QA case: 4 x 20,000 chars of escaped backslashes)', () => {
  const refs = { deepLink: null, items: [0, 1, 2, 3].map((i) => item(i, 20_000)) }
  const out = fitRefsToBudget(refs)
  assert.equal(out?.items.length, 4)
  assert.ok(refsBytes(out) <= REFS_MAX_BYTES)
})

test('over the budget the LAST items are dropped, a reason is logged, and the log never carries SQL', () => {
  const logs: Loose[] = []
  const fat = (i: number) => ({ ...item(i, 20_000), columns: Array.from({ length: 1000 }, (_, k) => ({ name: `col_${k}_${'x'.repeat(240)}`, type: 'STRING' })) })
  const refs = { deepLink: 'https://adb-1.example.com/x', items: [0, 1, 2, 3].map(fat) }
  assert.ok(refsBytes(refs) > REFS_MAX_BYTES, 'the fixture is really over the budget')
  const out = fitRefsToBudget(refs, { log: (m: string, f: Loose) => logs.push([m, f]) })
  assert.ok(out && out.items.length < 4 && out.items.length >= 1)
  assert.equal(out?.items[0]?.itemId, 'q0', 'the first items stay')
  assert.ok(refsBytes(out) <= REFS_MAX_BYTES)
  assert.equal(logs.length, 1)
  assert.equal(logs[0][0], 'genie_refs_over_budget')
  assert.equal(logs[0][1].dropped, 4 - out!.items.length)
  assert.ok(!JSON.stringify(logs).includes('SELECT'), 'no SQL in the log')
})

test('one item that alone is over the budget leaves only the deep link, or nothing', () => {
  const huge = { ...item(0), columns: Array.from({ length: 3000 }, (_, k) => ({ name: `c${k}_${'y'.repeat(250)}`, type: 'STRING' })) }
  assert.ok(refsBytes({ deepLink: null, items: [huge] }) > REFS_MAX_BYTES)
  assert.deepEqual(fitRefsToBudget({ deepLink: 'https://adb-1.example.com/x', items: [huge] }), { deepLink: 'https://adb-1.example.com/x', items: [] })
  assert.equal(fitRefsToBudget({ deepLink: null, items: [huge] }), null)
})

test('insertOwnedToolCalls: an oversized ref is trimmed before the INSERT and never throws; the turn still commits', async () => {
  const calls: Loose[] = []
  const client = { async query(sql: string, params: unknown[]) { calls.push({ sql, params }); return { rows: [], rowCount: 1 } } }
  const fat = (i: number) => ({ ...item(i, 20_000), columns: Array.from({ length: 1000 }, (_, k) => ({ name: `col_${k}_${'x'.repeat(240)}`, type: 'STRING' })) })
  const n = await insertOwnedToolCalls(client, 'ana@example.com', 42, [{ id: 'c1', name: 'genie-one', status: 'ok', resultRefs: { deepLink: null, items: [0, 1, 2, 3].map(fat) } }])
  assert.equal(n, 1)
  const stored = calls[0].params[11] as string
  assert.ok(Buffer.byteLength(stored) <= REFS_MAX_BYTES, `stored ${Buffer.byteLength(stored)} bytes`)
})

test('insertOwnedToolCalls: a ref that is not an object of the expected shape is stored as NULL, not as junk', async () => {
  const calls: Loose[] = []
  const client = { async query(sql: string, params: unknown[]) { calls.push({ sql, params }); return { rows: [], rowCount: 1 } } }
  await insertOwnedToolCalls(client, 'ana@example.com', 42, [{ name: 'a', status: 'ok', resultRefs: 'oops' }, { name: 'b', status: 'ok', resultRefs: { items: 'no' } }])
  assert.equal(calls[0].params[11], null)
  assert.equal(calls[1].params[11], null)
})

test('the app budget and the database CHECK of 0035 agree: the migration text carries the same limit, with headroom for the jsonb text form', () => {
  const up = fs.readFileSync(new URL('./migrations/0035_tool_call_result_refs.up.sql', import.meta.url), 'utf8')
  assert.match(up, new RegExp(`octet_length\\(result_refs::text\\) <= ${REFS_DB_MAX_BYTES}\\)`))
  // the text form adds one space per `:` or `,`; with 4 items, 1,000 columns each and a handful of keys that is far under what is left
  const spaces = 4 * (REFS_MAX_COLUMNS * 3 + 20)
  assert.ok(REFS_MAX_BYTES + spaces < REFS_DB_MAX_BYTES, 'headroom')
  assert.ok(REFS_MAX_BYTES * 2 <= REFS_DB_MAX_BYTES)
})
