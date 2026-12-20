// A30-2: the Genie One provenance parser (pure). Fixtures are the two sanitized probe responses (host, ids and data fake; the shapes kept).
//   node --test server/domains/genie/genieProvenance.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseGenieAssets } from './genieProvenance.ts'

const HOST = 'example.cloud.databricks.com'
const CONV = 'a'.repeat(32)
const OLD_THREAD = '1234567890abcdef1234567890abcdef'
const ROOM = '0123456789abcdef0123456789abcdef'
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const U3 = '33333333-3333-4333-8333-333333333333'
const DEEP = `https://${HOST}/one/chat/threads/${CONV}?o=1`

// probe 1: answered directly, two SQL statements over system.billing.usage, a past thread, the query-result embed and the deep link
const PROBE1_TEXT = [
  'Os DBUs por produto:',
  `Fonte: [system.billing.usage](https://${HOST}/explore/data/system/billing/usage?o=1)`,
  `Já respondido em [conversa anterior](https://${HOST}/one/chat/threads/${OLD_THREAD}?o=1).`,
  `[Query Result](https://${HOST}/one/chat/threads/${CONV}?o=1#embed-query_abc)`,
  `[Explore in Databricks](${DEEP})`,
].join('\n')
const PROBE1_ITEMS = [
  { item_id: 'q1', sql: 'SELECT sku_name, SUM(usage_quantity) FROM `system`.`billing`.`usage` GROUP BY 1' },
  { item_id: 'q2', sql: 'SELECT usage_date FROM system.billing.usage LIMIT 5' },
]
// probe 2: routed to a Genie Agent; query_items empty; three knowledge snippets
const PROBE2_TEXT = [
  `Segundo o [Assistente de Investigação de Fraude](https://${HOST}/genie/rooms/${ROOM}?o=1), a perda foi de 2%.`,
  `[Knowledge snippet](#snippet-${U1}) [Knowledge snippet](#snippet-${U2}) [Knowledge snippet](#snippet-${U3})`,
  `[Knowledge snippet](#snippet-${U1})`,
].join('\n')

const base = { workspaceHost: HOST, conversationId: CONV }

test('probe 1: tables deduped across 2 query items and 1 link, 1 past thread, 0 agents, deep link kept, embed ignored', () => {
  const r = parseGenieAssets({ ...base, text: PROBE1_TEXT, queryItems: PROBE1_ITEMS, deepLink: DEEP })
  assert.deepEqual(r.tables, ['system.billing.usage'])
  assert.deepEqual(r.threads.map((t) => t.threadId), [OLD_THREAD])
  assert.equal(r.threads[0]!.linkText, 'conversa anterior')
  assert.deepEqual(r.agents, [])
  assert.equal(r.snippets, 0)
  assert.equal(r.deepLink, DEEP)
  assert.equal(r.unclassified, 0)
})

test('probe 2: 1 agent, 3 distinct snippets, 0 tables', () => {
  const r = parseGenieAssets({ ...base, text: PROBE2_TEXT, queryItems: [], deepLink: DEEP })
  assert.deepEqual(r.agents, [{ spaceId: ROOM, linkText: 'Assistente de Investigação de Fraude' }])
  assert.equal(r.snippets, 3)
  assert.deepEqual(r.tables, [])
})

test('every query item feeds the tables, not only the last', () => {
  const r = parseGenieAssets({ ...base, text: '', queryItems: [{ sql: 'SELECT * FROM a.b.one' }, { sql: 'SELECT * FROM c.d.two' }, { sql: null }, {}] })
  assert.deepEqual(r.tables, ['a.b.one', 'c.d.two'])
})

test('hostile links are dropped: other host, http, bad id, dot-dot path, 4-part name, javascript:', () => {
  const text = [
    `[x](https://evil.example.com/genie/rooms/${ROOM})`,
    `[x](http://${HOST}/genie/rooms/${ROOM})`,
    `[x](https://${HOST}/genie/rooms/NOT-HEX-ID)`,
    `[x](https://${HOST}/genie/rooms/${ROOM.toUpperCase()}extra)`,
    `[x](https://${HOST}/explore/data/c/s/..)`,
    `[x](https://${HOST}/explore/data/c/s/t/extra)`,
    `[x](https://${HOST}/explore/data/c/s/t%2F..%2Fx)`,
    `[x](https://${HOST}/one/chat/threads/short)`,
    '[x](javascript:alert(1))',
    '[x](data:text/html;base64,AAAA)',
  ].join('\n')
  const r = parseGenieAssets({ ...base, text, queryItems: [] })
  assert.deepEqual(r.agents, [])
  assert.deepEqual(r.tables, [])
  assert.deepEqual(r.threads, [])
})

test('a SQL two-part or four-part name never becomes a table (a.b.c.d is not truncated to a.b.c); the current conversation is never a thread', () => {
  const r = parseGenieAssets({
    ...base,
    text: `[this](https://${HOST}/one/chat/threads/${CONV}?o=1)`,
    queryItems: [{ sql: 'SELECT * FROM b.c' }, { sql: 'SELECT * FROM a.b.c.d' }, { sql: 'SELECT * FROM `a`.`b`.`c`.`d` x' }],
  })
  assert.deepEqual(r.tables, [])
  assert.deepEqual(r.threads, [])
})

test('a foreign-host deep link is dropped; a workspace link that matches no pattern is only counted', () => {
  const r = parseGenieAssets({ ...base, text: `[d](https://${HOST}/dashboardsv3/abc) [o](https://other.example.com/x)`, queryItems: [], deepLink: 'https://evil.example.com/one/chat/threads/x' })
  assert.equal(r.deepLink, null)
  assert.equal(r.unclassified, 1)
})

test('caps: 200 links scanned, at most 3 agents, 8 tables, 2 threads', () => {
  const hex = (i: number) => i.toString(16).padStart(32, '0')
  const agents = Array.from({ length: 6 }, (_, i) => `[a${i}](https://${HOST}/genie/rooms/${hex(i + 1)})`).join('\n')
  const tables = Array.from({ length: 12 }, (_, i) => `[t${i}](https://${HOST}/explore/data/c/s/t${i})`).join('\n')
  const threads = Array.from({ length: 5 }, (_, i) => `[h${i}](https://${HOST}/one/chat/threads/${hex(i + 100)})`).join('\n')
  const r = parseGenieAssets({ ...base, text: `${agents}\n${tables}\n${threads}`, queryItems: [] })
  assert.equal(r.agents.length, 3)
  assert.equal(r.tables.length, 8)
  assert.equal(r.threads.length, 2)
  // links past the 200th are never scanned
  const filler = Array.from({ length: 200 }, (_, i) => `[f](https://other.example.com/${i})`).join('\n')
  const late = parseGenieAssets({ ...base, text: `${filler}\n[a](https://${HOST}/genie/rooms/${ROOM})`, queryItems: [] })
  assert.deepEqual(late.agents, [])
})

test('backticked and percent-encoded names decode; a bad part drops the name', () => {
  const r = parseGenieAssets({ ...base, text: `[t](https://${HOST}/explore/data/my%2Dcat/sch/t%24x) [b](https://${HOST}/explore/data/c/s/a%20b)`, queryItems: [] })
  assert.deepEqual(r.tables, ['my-cat.sch.t$x'])
})

test('fallback: with no query_items every ```sql fence of the text is read, not only the last', () => {
  const text = 'a\n```sql\nSELECT * FROM a.b.one\n```\nb\n```sql\nSELECT * FROM c.d.two\n```'
  assert.deepEqual(parseGenieAssets({ ...base, text, queryItems: [] }).tables, ['a.b.one', 'c.d.two'])
  assert.deepEqual(parseGenieAssets({ ...base, text, queryItems: undefined as never }).tables, ['a.b.one', 'c.d.two'])
})

test('linkSources=false (GENIE_ONE_LINK_SOURCES=off): links are not parsed, SQL tables still are', () => {
  const r = parseGenieAssets({ ...base, text: PROBE2_TEXT + PROBE1_TEXT, queryItems: PROBE1_ITEMS, deepLink: DEEP, linkSources: false })
  assert.deepEqual(r.tables, ['system.billing.usage'])
  assert.deepEqual(r.agents, [])
  assert.deepEqual(r.threads, [])
  assert.equal(r.snippets, 0)
})

test('HTML anchors and autolinks are ignored', () => {
  const r = parseGenieAssets({ ...base, text: `<a href="https://${HOST}/genie/rooms/${ROOM}">x</a> https://${HOST}/genie/rooms/${ROOM}`, queryItems: [] })
  assert.deepEqual(r.agents, [])
})

test('QA r2: a fourth SQL part that starts with a digit, $ or -, plain or backticked, is not truncated into a false three-part table', () => {
  for (const sql of ['SELECT * FROM a.b.c.1st', 'SELECT * FROM a.b.c.$x', 'SELECT * FROM a.b.c.-y', 'SELECT * FROM a.b.c.`1st`', 'SELECT * FROM a.b.c.d.e', 'SELECT * FROM a.b.c . 1st x']) {
    assert.deepEqual(parseGenieAssets({ ...base, text: '', queryItems: [{ sql }] }).tables, [], sql)
  }
  assert.deepEqual(parseGenieAssets({ ...base, text: '', queryItems: [{ sql: 'SELECT * FROM a.b.c x WHERE x.n = 1' }] }).tables, ['a.b.c'], 'an alias or a number after a three-part name still works')
})

test('QA r3: a trailing dot after a three-part name is malformed, not truncated into a table citation', () => {
  for (const sql of ['SELECT * FROM a.b.c.', 'SELECT * FROM a.b.c. WHERE 1=1', 'SELECT * FROM a.b.c .']) {
    assert.deepEqual(parseGenieAssets({ ...base, text: '', queryItems: [{ sql }] }).tables, [], sql)
  }
  assert.deepEqual(parseGenieAssets({ ...base, text: '', queryItems: [{ sql: 'SELECT a.b.c.x FROM a.b.c' }] }).tables, ['a.b.c'], 'a column path in the select list does not hide the table')
})

// QA r1-r4 plus the tokenizer cases: [sql, expected three-part tables]
const SQL_CASES: Array<[string, string[]]> = [
  // r1: more or fewer than three parts
  ['SELECT * FROM a.b.c.d', []],
  ['SELECT * FROM `a`.`b`.`c`.`d` x', []],
  ['SELECT * FROM a.b.c.d.e', []],
  ['SELECT * FROM b.c', []],
  ['SELECT * FROM c', []],
  // r2: a fourth part that starts with a digit, $ or -
  ['SELECT * FROM a.b.c.1st', []],
  ['SELECT * FROM a.b.c.$x', []],
  ['SELECT * FROM a.b.c.-y', []],
  ['SELECT * FROM a.b.c.`1st`', []],
  ['SELECT * FROM a.b.c . 1st x', []],
  // r3: a dangling dot; a column path in the select list does not hide the table
  ['SELECT * FROM a.b.c.', []],
  ['SELECT * FROM a.b.c. WHERE 1=1', []],
  ['SELECT * FROM a.b.c .', []],
  ['SELECT a.b.c.x FROM a.b.c', ['a.b.c']],
  // r4: a backticked part is ONE identifier even with dots, spaces or an escaped backtick in it
  ['SELECT * FROM `a.b`.c', []],
  ['SELECT * FROM a.`b.c`', []],
  ['SELECT * FROM `a.b.c`', []],
  ['SELECT * FROM `a`.`b.c`.d', []],
  ['SELECT * FROM `a`.`b`.`my table`', []],
  ['SELECT * FROM `a`.`b``x`.c', []],
  ['SELECT * FROM `a--b`.c.d', ['a--b.c.d']], // -- inside backticks is a hyphenated part, not a comment
  // quoted and unquoted parts mixed, whitespace and newlines around the dots, comments between parts
  ['SELECT * FROM `a`.`b`.`c`', ['a.b.c']],
  ['SELECT * FROM `a`.b.`c`', ['a.b.c']],
  ['SELECT * FROM a . b . c', ['a.b.c']],
  ['SELECT * FROM a\n.b\n.c', ['a.b.c']],
  ['SELECT * FROM a./*x*/b.c', ['a.b.c']],
  // keywords in any case
  ['select * from A.B.C', ['A.B.C']],
  ['SeLeCt * FrOm a.b.c JoIn d.e.f ON 1=1', ['a.b.c', 'd.e.f']],
  ['SELECT * FROM a.b.c x, d.e.f y', ['a.b.c', 'd.e.f']],
  // names inside comments and string literals are ignored
  ['SELECT 1 -- FROM x.y.z', []],
  ['/* FROM x.y.z */ SELECT 1', []],
  ["SELECT 'FROM x.y.z' AS s FROM a.b.c", ['a.b.c']],
  ["SELECT 'it''s FROM x.y.z' AS s", []],
  // a CTE name is not a table
  ['WITH r AS (SELECT * FROM a.b.c) SELECT * FROM r', ['a.b.c']],
]
test('table extraction: every case QA raised in r1-r4 plus the tokenizer cases', () => {
  for (const [sql, expected] of SQL_CASES) {
    assert.deepEqual(parseGenieAssets({ ...base, text: '', queryItems: [{ sql }] }).tables, expected, sql)
  }
})
