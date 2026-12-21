// The stored size of chat_tool_calls.result_refs (migration 0035): the application budget and the database CHECK agree, so an accepted
// ref can never fail the answer's commit. Over the budget the ref is trimmed at WRITE time (the last items go first) and the reason is
// logged without any SQL; nothing here ever throws.
//
//   node --test server/domains/chat/resultRefsBudget.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import fs from 'node:fs'
import { fitRefsToBudget, REFS_DB_MAX_BYTES, REFS_MAX_BYTES, REFS_MAX_COLUMNS, REFS_MAX_ITEMS, REFS_MAX_LINK_CHARS, REFS_MAX_NAME_CHARS, REFS_MAX_SQL_CHARS, REFS_MAX_TYPE_CHARS, refsBytes } from './resultRefsBudget.ts'
import { insertOwnedToolCalls } from '../../ownerScopedWrites.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- fakes

const item = (i: number, sqlChars = 100) => ({
  kind: 'genie-one', conversationId: `c${i}`, responseId: `r${i}`, itemId: `q${i}`, sql: `SELECT '${'\\'.repeat(sqlChars - 10)}' `,
  columns: [{ name: 'a', type: 'STRING' }], inlineRows: 5000, truncated: true, genieState: 'SUCCEEDED',
})

test('a ref inside the budget is returned untouched, with no log', () => {
  const logs: Loose[] = []
  const refs = { deepLink: null, items: [item(0), item(1)] }
  const out = fitRefsToBudget(refs, { log: (m: string, f: Loose) => logs.push([m, f]) })
  assert.deepEqual(out, refs)
  assert.equal(logs.length, 0)
})

test('a same-workspace deep link cannot exceed the application and database storage budgets', () => {
  const deepLink = `https://adb-1.example.com/${'x'.repeat(1_100_000)}`
  const out = fitRefsToBudget({ deepLink, items: [] })
  assert.ok(out === null || refsBytes(out) <= REFS_MAX_BYTES, `kept ${refsBytes(out)} bytes`)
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

// An item whose fields are all inside their caps but whose JSON is still huge: every column name is 256 control characters, each 6 bytes in JSON
const heavy = (i: number) => ({ ...item(i), columns: Array.from({ length: REFS_MAX_COLUMNS }, () => ({ name: '\u0001'.repeat(REFS_MAX_NAME_CHARS), type: 'STRING' })) })

test('one item that alone is over the budget is dropped; the deep link stays, or nothing', () => {
  assert.ok(refsBytes({ deepLink: null, items: [heavy(0)] }) > REFS_MAX_BYTES)
  assert.deepEqual(fitRefsToBudget({ deepLink: 'https://adb-1.example.com/x', items: [heavy(0)] }, { log: () => {} }), { deepLink: 'https://adb-1.example.com/x', items: [] })
  assert.equal(fitRefsToBudget({ deepLink: null, items: [heavy(0)] }, { log: () => {} }), null)
})

// ---- round 3 (QA r2, blocker 2): EVERY field that counts toward the stored size is capped or dropped at write time -----------------------

const worstLink = `https://adb-1.example.com/${'x'.repeat(1_100_000)}`

test('a deep link over its cap is dropped (the items stay); a normal one is kept as it is', () => {
  const kept = fitRefsToBudget({ deepLink: worstLink, items: [item(0)] }, { log: () => {} })
  assert.equal(kept?.deepLink, null)
  assert.equal(kept?.items.length, 1)
  const ok = `https://adb-1.example.com/one/chat/threads/abc?o=123&utm_source=genie_chat_mcp`
  assert.ok(ok.length < REFS_MAX_LINK_CHARS)
  assert.equal(fitRefsToBudget({ deepLink: ok, items: [item(0)] })?.deepLink, ok)
  assert.equal(fitRefsToBudget({ deepLink: worstLink, items: [] }, { log: () => {} }), null, 'nothing left to keep')
})

test('item fields: more than the item cap are cut; an id, or a SQL, over its cap drops THAT item; unknown keys never reach the row', () => {
  const log = () => {}
  const many = fitRefsToBudget({ deepLink: null, items: Array.from({ length: REFS_MAX_ITEMS + 3 }, (_, i) => item(i)) }, { log })
  assert.equal(many?.items.length, REFS_MAX_ITEMS)
  const bigId = { ...item(1), itemId: 'q'.repeat(100_000) }
  const bigSql = { ...item(2), sql: `SELECT '${'a'.repeat(REFS_MAX_SQL_CHARS)}'` }
  const out = fitRefsToBudget({ deepLink: null, items: [item(0), bigId, bigSql, item(3)] }, { log })
  assert.deepEqual((out?.items as Loose[]).map((i) => i.itemId), ['q0', 'q3'])
  const extra = fitRefsToBudget({ deepLink: null, items: [{ ...item(0), junk: 'j'.repeat(2_000_000), nested: { a: 'b'.repeat(10_000) } }], more: 'x'.repeat(2_000_000) } as never, { log }) as Loose
  assert.ok(!('junk' in extra.items[0]) && !('nested' in extra.items[0]) && !('more' in extra), 'only the known keys are kept')
  assert.ok(refsBytes(extra) < 5_000)
})

test('columns: at most the column cap; a name and a type are cut at their caps; a column with no name is dropped', () => {
  const cols = [...Array.from({ length: REFS_MAX_COLUMNS + 50 }, (_, k) => ({ name: `c${k}`, type: 'STRING' })), { type: 'INT' }]
  const out = fitRefsToBudget({ deepLink: null, items: [{ ...item(0), columns: cols }] }, { log: () => {} }) as Loose
  assert.equal(out.items[0].columns.length, REFS_MAX_COLUMNS)
  const long = fitRefsToBudget({ deepLink: null, items: [{ ...item(0), columns: [{ name: 'n'.repeat(5000), type: 't'.repeat(5000) }] }] }, { log: () => {} }) as Loose
  assert.equal(long.items[0].columns[0].name.length, REFS_MAX_NAME_CHARS)
  assert.equal(long.items[0].columns[0].type.length, REFS_MAX_TYPE_CHARS)
  const noName = fitRefsToBudget({ deepLink: null, items: [{ ...item(0), columns: [{ type: 'INT' }, { name: 'ok', type: 'INT' }] }] }) as Loose
  assert.deepEqual(noName.items[0].columns, [{ name: 'ok', type: 'INT' }])
})

test('a string Postgres jsonb refuses (NUL, a lone surrogate) is cleaned before the INSERT, so the commit cannot fail on it', () => {
  const out = fitRefsToBudget({ deepLink: 'https://adb-1.example.com/a\u0000b', items: [{ ...item(0), conversationId: 'c\u0000x', columns: [{ name: 'a\ud800b', type: 'STRING' }] }] }, { log: () => {} }) as Loose
  const text = JSON.stringify(out)
  assert.ok(!text.includes('\\u0000') && !/\\ud[89ab][0-9a-f]{2}/i.test(text), text.slice(0, 200))
  assert.equal(out.items[0].conversationId, 'cx')
})

test('worst case: whatever is passed in, the stored refs fit the app budget AND, with the spaces jsonb adds, the 1 MiB CHECK', () => {
  const nasty = '\u0001'.repeat(REFS_MAX_NAME_CHARS)
  const cases: Loose[] = [
    { deepLink: worstLink, items: [] },
    { deepLink: worstLink, items: [0, 1, 2, 3, 4, 5].map(heavy) },
    { deepLink: `https://adb-1.example.com/${'"\\'.repeat(REFS_MAX_LINK_CHARS)}`, items: [0, 1, 2, 3].map((i) => ({ ...item(i, REFS_MAX_SQL_CHARS), columns: Array.from({ length: REFS_MAX_COLUMNS }, () => ({ name: nasty, type: nasty })) })) },
    { deepLink: null, items: [0, 1, 2, 3].map((i) => ({ ...item(i, REFS_MAX_SQL_CHARS), sql: '你'.repeat(REFS_MAX_SQL_CHARS), columns: Array.from({ length: REFS_MAX_COLUMNS }, (_, k) => ({ name: `你${k}`.repeat(100), type: 'DECIMAL(38,18)' })) })) },
  ]
  // an input that is BIG but survives (two items of ~200 KB): the bound is checked on a value that is really near the budget, not only on empty ones
  const wide = (i: number) => ({ ...item(i), sql: `SELECT '${'你'.repeat(REFS_MAX_SQL_CHARS - 10)}'`, columns: Array.from({ length: 170 }, () => ({ name: '你'.repeat(REFS_MAX_NAME_CHARS), type: 'STRING' })) })
  cases.push({ deepLink: 'https://adb-1.example.com/x', items: [0, 1, 2, 3].map(wide) })
  let biggest = 0
  for (const refs of cases) {
    const out = fitRefsToBudget(refs, { log: () => {} })
    if (out === null) continue
    biggest = Math.max(biggest, refsBytes(out))
    const json = JSON.stringify(out)
    const jsonbText = Buffer.byteLength(json) + (json.match(/[,:]/g) || []).length // jsonb text puts one space after every `:` and `,`; counting those inside strings too only overcounts
    assert.ok(Buffer.byteLength(json) <= REFS_MAX_BYTES, `JSON ${Buffer.byteLength(json)} bytes`)
    assert.ok(jsonbText <= REFS_DB_MAX_BYTES, `jsonb text ${jsonbText} bytes over the CHECK of ${REFS_DB_MAX_BYTES}`)
  }
  assert.ok(biggest > 300_000, `the near-budget case really survived (${biggest} bytes)`)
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
  const up = fs.readFileSync(new URL('../../migrations/0035_tool_call_result_refs.up.sql', import.meta.url), 'utf8')
  assert.match(up, new RegExp(`octet_length\\(result_refs::text\\) <= ${REFS_DB_MAX_BYTES}\\)`))
  // the text form adds one space per `:` or `,`; with 4 items, 1,000 columns each and a handful of keys that is far under what is left
  const spaces = 4 * (REFS_MAX_COLUMNS * 3 + 20)
  assert.ok(REFS_MAX_BYTES + spaces < REFS_DB_MAX_BYTES, 'headroom')
  assert.ok(REFS_MAX_BYTES * 2 <= REFS_DB_MAX_BYTES)
})

// ---- D30: provenance (I4) and Genie's own success (I5) survive the write-time budget ------------------------------------------------------

test('I5: an item without genieState SUCCEEDED is dropped at write time (its SQL is never stored); the deep link stays', () => {
  const { genieState: _drop, ...noState } = item(0)
  for (const bad of [noState, { ...item(0), genieState: 'RUNNING' }, { ...item(0), genieState: 'FAILED' }, { ...item(0), genieState: 'succeeded' }, { ...item(0), genieState: null }]) {
    assert.deepEqual(fitRefsToBudget({ deepLink: 'https://adb-1.example.com/x', items: [bad] }, { log: () => {} }), { deepLink: 'https://adb-1.example.com/x', items: [] })
    assert.equal(fitRefsToBudget({ deepLink: null, items: [bad] }, { log: () => {} }), null)
  }
  assert.equal((fitRefsToBudget({ deepLink: null, items: [item(0)] }) as Loose).items[0].genieState, 'SUCCEEDED')
})

test('I4: the SQL is kept EXACTLY or the item is dropped, never altered: a NUL or a lone surrogate in it cannot be stored by jsonb, so that item is not exportable', () => {
  const exact = "SELECT 'ção'\r\n\t, a FROM t -- x\r\n;\n"
  assert.equal((fitRefsToBudget({ deepLink: null, items: [{ ...item(0), sql: exact }] }) as Loose).items[0].sql, exact)
  for (const sql of ["SELECT 'a\u0000b'", "SELECT 'a\ud800b'", "SELECT '\udc00'"]) {
    const out = fitRefsToBudget({ deepLink: null, items: [{ ...item(0), sql }, item(1)] }, { log: () => {} }) as Loose
    assert.deepEqual(out.items.map((i: Loose) => i.itemId), ['q1'], 'the altered-if-kept item is gone, the other stays')
  }
})
