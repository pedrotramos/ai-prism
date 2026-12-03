// Full Genie result export (item 34, T1): the read-only SQL gate, the refs captured from a Genie One answer, the table link, and the four
// routes against a mock workspace (Statement Execution API) and a mock cloud storage (the presigned links).
// Identity is mocked (x-test-email / x-forwarded-access-token); no database, no real workspace.
//
//   node --test server/genieExport.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import v8 from 'node:v8'
import vm from 'node:vm'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { isReadOnlySql, buildGenieOneRefs, columnsMatch, linkFullResults } from './genieExport.ts'
import registerGenieExportRoutes from './routes/genieExport.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- request bodies of the mock servers

// ---- the read-only gate --------------------------------------------------------------------------------------------------------
test('read-only gate: one SELECT/WITH statement passes, comments and quoted semicolons do not count', () => {
  for (const sql of ['SELECT 1', 'select * from t', 'WITH a AS (SELECT 1) SELECT * FROM a', '  /* c */ -- x\nSELECT 1', 'SELECT 1;', 'SELECT 1; ', "SELECT ';' AS x", 'SELECT 1 -- ; DROP TABLE x', 'SELECT 1 /* ; DROP */', 'SELECT `a;b` FROM t']) {
    assert.equal(isReadOnlySql(sql), true, sql)
  }
})

test('read-only gate: anything that is not a single SELECT/WITH is refused', () => {
  for (const sql of ['', '   ', 'DROP TABLE x', 'INSERT INTO t SELECT 1', 'SELECT 1; DROP TABLE x', 'SELECT 1;SELECT 2', 'EXPLAIN SELECT 1', 'MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE', 'CREATE TABLE t AS SELECT 1', '-- SELECT\nDELETE FROM t', 'USE CATALOG x', "/* SELECT */ UPDATE t SET a = 1", 'WITH c AS (SELECT 1) DELETE FROM target', null, undefined, 42]) {
    assert.equal(isReadOnlySql(sql as never), false, String(sql))
  }
})

test('read-only gate (fail closed): DML/DDL keywords anywhere, in any case, behind a CTE, a comment or a newline, are refused', () => {
  for (const sql of [
    'WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c', 'WITH c AS (SELECT 1) UPDATE t SET a = 1', 'with c as (select 1) delete from t',
    'WITH c AS (SELECT 1) MERGE INTO t USING c ON 1=1 WHEN MATCHED THEN DELETE', 'WITH c AS (SELECT 1)\nDeLeTe FROM t', 'SELECT 1 /* x */ ; DELETE FROM t',
    'WITH c AS (SELECT 1) /* hide */ DELETE /* hide */ FROM t', 'SELECT * FROM (SELECT 1) TRUNCATE TABLE t', 'SELECT 1 UNION ALL SELECT 2 ; DROP TABLE t',
    "SELECT 'unterminated", 'SELECT 1 /* never closed', 'SELECT `never closed', 'WITH c AS (SELECT 1) CREATE TABLE t AS SELECT 1', 'SELECT 1 GRANT SELECT ON t TO u',
  ]) assert.equal(isReadOnlySql(sql), false, sql)
})

test('read-only gate: a keyword inside a string, a backtick name, a comment, or as part of a longer word is not a statement', () => {
  for (const sql of [
    "SELECT * FROM t WHERE action = 'delete'", "SELECT 'insert into x; drop table y' AS s", 'SELECT `update`, `delete` FROM t', 'SELECT update_date, deleted_at, created_by, settings FROM t',
    'SELECT 1 -- delete from t', 'SELECT 1 /* drop table t */', "WITH c AS (SELECT 'x' AS merge_key) SELECT * FROM c",
  ]) assert.equal(isReadOnlySql(sql), true, sql)
})

test('read-only gate rejects a second statement after a CR-terminated line comment', () => {
  assert.equal(isReadOnlySql('SELECT 1 -- comment\r; DELETE FROM t'), false)
})

// The gate is an allowlist that fails closed (server/readOnlySql.ts): ONE tokenizer for comments, strings, quoted names and unknown quote forms;
// exactly one statement that starts with SELECT or WITH; no write/DDL/utility keyword; anything ambiguous is refused. One row per input, so a
// failure lists every mismatch at once. `true` rows guard against over-rejecting what Genie really writes.
const GATE_TABLE: [sql: string, expected: boolean, why: string][] = [
  // QA r2: line terminators the old scanner did not see
  ['SELECT 1 -- comment\r; DELETE FROM t', false, 'QA r2: CR ends a line comment'],
  ['SELECT 1 -- comment\r\n; DELETE FROM t', false, 'CRLF'],
  ['SELECT 1 -- comment\u2028; DELETE FROM t', false, 'U+2028'],
  ['SELECT 1 -- comment\u2029; DELETE FROM t', false, 'U+2029'],
  ['SELECT 1 -- comment\u0085; DELETE FROM t', false, 'U+0085 NEL'],
  // QA r2: a comment opener inside dollar quoting; no dollar quote is a string for the gate, any `$` outside a string is refused
  ['SELECT $$ /* $$; DELETE FROM t; /* */', false, 'QA r2: comment opener inside dollar quoting'],
  ['SELECT $tag$ x $tag$', false, 'tagged dollar quote: unknown quote form'],
  ['SELECT $1', false, '$ alone'],
  // control characters other than tab and newline
  ['SELECT 1\u0000', false, 'NUL'],
  ['SELECT\u000b1', false, 'VT'],
  ['SELECT\f1', false, 'FF'],
  ['SELECT 1\u0007', false, 'BEL'],
  ['SELECT 1\u001b[0m', false, 'ESC'],
  ['SELECT 1\u007f', false, 'DEL'],
  ["SELECT 'a\u0000b' AS s", false, 'NUL even inside a string'],
  // anything outside a quoted token must be plain ASCII
  ['SELECT ção FROM t', false, 'non-ASCII bare word'],
  ['SELECT 1', false, 'NBSP as a separator'],
  ['SELECT​1', false, 'zero-width space'],
  ['SELECT 1 \\', false, 'backslash outside a string'],
  ['SELECT 1 # comment', false, 'hash comment form'],
  ['SELECT {1}', false, 'brace'],
  ['SELECT @x', false, 'at sign'],
  // comments
  ['SELECT 1 /* a /* b */ ; DELETE FROM t /* c */', false, 'nested block comment: ambiguous'],
  ['SELECT 1 /* never closed', false, 'unterminated block comment'],
  ["SELECT 'never closed", false, 'unterminated string'],
  ['SELECT `never closed', false, 'unterminated quoted name'],
  // backslash before the quote: the engine and the gate could disagree on where the string ends
  ["SELECT '\\'; DELETE FROM t; --'", false, 'backslash-quote'],
  ['SELECT "\\"; DELETE FROM t; --"', false, 'backslash-double-quote'],
  ["SELECT '\\\\\\'; DELETE FROM t; --'", false, 'odd run of backslashes before the quote'],
  // one statement
  ['SELECT 1; SELECT 2', false, 'two statements'],
  ['SELECT 1;;', false, 'two semicolons'],
  ['SELECT 1; ;', false, 'two semicolons, spaced'],
  ['; SELECT 1', false, 'leading semicolon'],
  ['SELECT 1; DELETE FROM t', false, 'second statement'],
  ['SELECT 1 /* x */ ; DELETE FROM t', false, 'comment before the separator'],
  // first keyword
  ['', false, 'empty'],
  ['   \n\t ', false, 'blank'],
  ['-- only a comment', false, 'only a comment'],
  ['DROP TABLE x', false, 'DROP'],
  ['EXPLAIN SELECT 1', false, 'EXPLAIN'],
  ['SHOW TABLES', false, 'SHOW'],
  ['USE CATALOG x', false, 'USE'],
  ['COPY INTO t FROM s', false, 'COPY'],
  ['COPY t FROM s', false, 'COPY (other form)'],
  ['CALL proc()', false, 'CALL'],
  ['SELECT 1; CALL proc()', false, 'CALL as a second statement'],
  // write keywords behind a SELECT/WITH, at any depth
  ['SELECT * INTO t2 FROM t', false, 'SELECT ... INTO'],
  ['WITH c AS (SELECT 1) DELETE FROM target', false, 'CTE then DELETE'],
  ['with c as (select 1) delete from t', false, 'CTE then delete, lower case'],
  ['WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c', false, 'CTE then INSERT'],
  ['WITH c AS (SELECT 1) UPDATE t SET a = 1', false, 'CTE then UPDATE'],
  ['WITH c AS (SELECT 1) MERGE INTO t USING c ON 1=1 WHEN MATCHED THEN DELETE', false, 'CTE then MERGE'],
  ['WITH c AS (SELECT 1)\nDeLeTe FROM t', false, 'mixed case across a newline'],
  ['WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) DELETE FROM t', false, 'nested CTE then DELETE'],
  ['WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) INSERT INTO t SELECT * FROM a', false, 'nested CTE then INSERT'],
  ['WITH a AS (SELECT 1), b AS (SELECT 2) UPDATE t SET x = 1', false, 'two CTEs then UPDATE'],
  ['WITH c AS (SELECT 1) /* hide */ DELETE /* hide */ FROM t', false, 'comments around the keyword'],
  ['SELECT * FROM (SELECT 1) TRUNCATE TABLE t', false, 'TRUNCATE'],
  ["SELECT reflect('java.lang.Runtime', 'getRuntime')", false, 'reflect: runs code'],
  ['SELECT 1 GRANT SELECT ON t TO u', false, 'GRANT'],
  // what Genie really writes
  ['SELECT 1', true, 'plain'],
  ['select * from t', true, 'lower case'],
  ['WITH a AS (SELECT 1) SELECT * FROM a', true, 'CTE'],
  ['WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) SELECT * FROM a', true, 'nested CTE'],
  ['SELECT 1;', true, 'one trailing semicolon'],
  ['SELECT 1;\n', true, 'trailing semicolon and newline'],
  ['SELECT 1 ; -- trailing comment', true, 'semicolon then a comment'],
  ['SELECT 1; /* c */', true, 'semicolon then a block comment'],
  ['  /* c */ -- x\nSELECT 1', true, 'comments before'],
  ['SELECT 1 -- ; DELETE FROM t', true, 'a keyword in a line comment'],
  ['SELECT 1 -- ; DELETE\r\n, 2', true, 'a CRLF line comment ends cleanly'],
  ['SELECT 1 /* ; DELETE FROM t */', true, 'a keyword in a block comment'],
  ['SELECT 1 /*+ BROADCAST(t) */ FROM t', true, 'a hint'],
  ["SELECT ';' AS x", true, 'semicolon in a string'],
  ["SELECT 'a''b; DELETE' AS x", true, 'doubled quote and keyword in a string'],
  ["SELECT * FROM t WHERE action = 'delete'", true, 'keyword as a value'],
  ['SELECT `a;b`, `delete`, `update` FROM t', true, 'keywords as quoted names'],
  ['SELECT update_date, deleted_at, insert_ts, merge_key FROM t', true, 'keywords as part of longer words'],
  ['SELECT\t1\nFROM\tt', true, 'tab and newline'],
  ["SELECT '\\\\' AS bs", true, 'an even run of backslashes before the quote'],
  ["SELECT 'ção, açaí' AS s", true, 'non-ASCII inside a string'],
  ['SELECT `coluna ção` FROM t', true, 'non-ASCII inside a quoted name'],
  ['SELECT a::int, b:c, x[1], -y, a<>b, a!=b, a||b FROM t', true, 'operators and paths'],
]

test('read-only gate (allowlist, fails closed): the table of what is refused and what passes', () => {
  const wrong = GATE_TABLE.filter(([sql, expected]) => isReadOnlySql(sql) !== expected).map(([sql, expected, why]) => `${expected ? 'REFUSED a good one' : 'ACCEPTED a bad one'}: ${why}: ${JSON.stringify(sql).slice(0, 100)}`)
  assert.deepEqual(wrong, [])
  for (const v of [null, undefined, 42, {}, [], true]) assert.equal(isReadOnlySql(v as never), false)
})

// ---- the refs of a Genie One answer ----------------------------------------------------------------------------------------------
const HOST = 'https://adb-1.example.com'
const structured = (over: Loose = {}) => ({
  status: 'COMPLETED', conversation_id: 'conv-1', response_id: 'resp-1',
  deep_link: `${HOST}/genie/rooms/r1/chats/c1`,
  query_items: [{ item_id: 'q1', sql: 'SELECT a, n FROM t' }, { item_id: 'q2', sql: 'SELECT 2' }],
  ...over,
})
const probeOk = async () => ({ columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }], totalRowCount: 5000, truncated: true })

test('refs: every query item becomes a genie-one ref with its SQL, columns, inline rows and truncated flag; limit 1 probe per item', async () => {
  const seen: string[] = []
  const refs = await buildGenieOneRefs(structured(), { host: HOST, probe: async (id: string) => (seen.push(id), probeOk()) })
  assert.equal(refs?.deepLink, `${HOST}/genie/rooms/r1/chats/c1`)
  assert.equal(refs?.items.length, 2)
  assert.deepEqual(refs?.items[0], {
    kind: 'genie-one', conversationId: 'conv-1', responseId: 'resp-1', itemId: 'q1', sql: 'SELECT a, n FROM t',
    columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }], inlineRows: 5000, truncated: true,
  })
  assert.deepEqual(seen.sort(), ['q1', 'q2'])
})

test('refs: a failing probe never fails the turn; the item stays, flagged truncated, with no columns', async () => {
  const refs = await buildGenieOneRefs(structured(), { host: HOST, probe: async () => { throw new Error('boom') } })
  assert.equal(refs?.items.length, 2)
  assert.equal(refs?.items[0]?.truncated, true)
  assert.deepEqual(refs?.items[0]?.columns, [])
})

test('refs: at most 4 items, an oversized SQL is dropped, a read-only violation is kept out', async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ item_id: `q${i}`, sql: `SELECT ${i}` }))
  assert.equal((await buildGenieOneRefs(structured({ query_items: many }), { host: HOST, probe: probeOk }))?.items.length, 4)
  const mixed = [{ item_id: 'big', sql: `SELECT '${'x'.repeat(20001)}'` }, { item_id: 'bad', sql: 'DROP TABLE t' }, { item_id: 'ok', sql: 'SELECT 1' }]
  const refs = await buildGenieOneRefs(structured({ query_items: mixed }), { host: HOST, probe: probeOk })
  assert.deepEqual(refs?.items.map((i) => (i as Loose).itemId), ['ok'])
})

test('refs: an agent-routed answer (no query items) keeps only the deep link; a foreign-host link is dropped; nothing to keep is null', async () => {
  const routed = await buildGenieOneRefs(structured({ query_items: [] }), { host: HOST, probe: probeOk })
  assert.deepEqual(routed, { deepLink: `${HOST}/genie/rooms/r1/chats/c1`, items: [] })
  const foreign = await buildGenieOneRefs(structured({ deep_link: 'https://evil.example.net/x', query_items: [] }), { host: HOST, probe: probeOk })
  assert.equal(foreign, null)
  assert.equal(await buildGenieOneRefs(null, { host: HOST, probe: probeOk }), null)
  const insecure = await buildGenieOneRefs(structured({ deep_link: 'javascript:alert(1)', query_items: [] }), { host: HOST, probe: probeOk })
  assert.equal(insecure, null)
})

// ---- the table link --------------------------------------------------------------------------------------------------------------
test('columnsMatch: same set of names, case-insensitive and trimmed; a different set or an empty one never matches', () => {
  const cols = [{ name: 'Region' }, { name: 'Total ' }]
  assert.equal(columnsMatch(['region', ' total'], cols), true)
  assert.equal(columnsMatch(['Total', 'Region'], cols), true)
  assert.equal(columnsMatch(['Region'], cols), false)
  assert.equal(columnsMatch(['Region', 'Other'], cols), false)
  assert.equal(columnsMatch([], []), false)
})

test('linkFullResults: a table block whose columns equal a ref of the turn gets fullResult; the ones that do not stay as they are', () => {
  const calls = [{ callId: 'tc1', items: [{ columns: [{ name: 'a' }, { name: 'n' }], inlineRows: 5000, truncated: true }] }]
  const blocks = [{ type: 'table', columns: ['A', 'N'], rows: [['x', '1']] }, { type: 'table', columns: ['z'], rows: [] }, { type: 'chart' }] as Loose[]
  const out = linkFullResults(blocks, calls)
  assert.deepEqual(out[0].fullResult, { callId: 'tc1', item: 0, inlineRows: 5000, truncated: true })
  assert.equal('fullResult' in out[1], false)
  assert.equal('fullResult' in out[2], false)
})

// ---- the routes ------------------------------------------------------------------------------------------------------------------
const OWNER = 'owner@example.com'
const MEMBER = 'member@example.com'
const STRANGER = 'stranger@example.com'
const TOKENS: Record<string, string> = { [OWNER]: 'tok-owner-not-a-secret', [MEMBER]: 'tok-member-not-a-secret', [STRANGER]: 'tok-stranger-not-a-secret' }

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email']
  const token = req.headers['x-forwarded-access-token']
  if (!email || !token) return res.status(401).json({ error: 'no identity' })
  Object.assign(req, { email, token })
  next()
}

const ITEM = { kind: 'genie-one', conversationId: 'c', responseId: 'r', itemId: 'q1', sql: 'SELECT a, n, b FROM t', columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }, { name: 'b', type: 'STRING' }], inlineRows: 5000, truncated: true }
const REFS = { deepLink: null, items: [ITEM] }

interface World {
  base: string
  ws: { posts: Loose[]; gets: string[]; cancels: string[]; chunkLinkCalls: number[]; state: string; manifest: Loose; failWith: { status: number; body: Loose } | null; rejectChunkLinkOnce: Set<number>; holdStatusPoll: boolean; holdPost: boolean }
  storage: { requests: { url: string; headers: Loose }[]; mode: 'ok' | 'stall'; chunks: string[]; aborted: number; forbidOnce: Set<number>; bigChunkBytes: number; bigWrites: number }
  close(): Promise<void>
  call(method: string, path: string, email?: string, body?: Loose, signal?: AbortSignal): Promise<globalThis.Response>
  audits: Loose[]
  storageUrl: string
}

const header = 'a,n,b\n'
const rowsOf = (from: number, n: number) => Array.from({ length: n }, (_, i) => `${from + i === 0 ? '=cmd' : `v${from + i}`},${from + i},t${from + i}\n`).join('')

async function world(opts: { loadCall?: Loose; env?: Record<string, string | undefined>; allowInsecureLinks?: boolean; prepareDeadlineMs?: number; maxConcurrent?: number } = {}): Promise<World> {
  const ws: World['ws'] = { posts: [], gets: [], cancels: [], chunkLinkCalls: [], state: 'SUCCEEDED', manifest: { total_chunk_count: 2, total_row_count: 6000, truncated: false, schema: { columns: [{ name: 'a', type_name: 'STRING' }, { name: 'n', type_name: 'INT' }, { name: 'b', type_name: 'STRING' }] } }, failWith: null, rejectChunkLinkOnce: new Set(), holdStatusPoll: false, holdPost: false }
  const storage: World['storage'] = { requests: [], mode: 'ok', chunks: [header + rowsOf(0, 3000), rowsOf(3000, 3000)], aborted: 0, forbidOnce: new Set(), bigChunkBytes: 0, bigWrites: 0 }

  const storageServer = http.createServer((req, res) => {
    storage.requests.push({ url: req.url || '', headers: req.headers })
    const i = Number((req.url || '').split('/').pop())
    req.on('close', () => { if (!res.writableEnded) storage.aborted++ })
    if (storage.forbidOnce.has(i)) { storage.forbidOnce.delete(i); res.writeHead(403); return res.end('expired') }
    res.writeHead(200, { 'content-type': 'text/csv' })
    if (storage.bigChunkBytes > 0) {
      // generated on the fly, honouring back-pressure: the mock never holds the file either
      const row = Buffer.from('some text,1,another ordinary text value to give the row a little weight\n')
      const block = Buffer.concat(Array.from({ length: 1024 }, () => row))
      let sent = 0
      if (i === 0) res.write(header)
      const pump = () => {
        while (sent < storage.bigChunkBytes) {
          sent += block.length
          storage.bigWrites++
          if (!res.write(block)) return void res.once('drain', pump)
        }
        res.end()
      }
      return pump()
    }
    if (storage.mode === 'stall') { res.write(storage.chunks[i]!.slice(0, 100)); return } // never ends
    res.end(storage.chunks[i])
  })
  await new Promise<void>((r) => storageServer.listen(0, '127.0.0.1', r))
  const storageUrl = `http://127.0.0.1:${(storageServer.address() as AddressInfo).port}`

  const wsServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = req.url || ''
      const json = (status: number, body: Loose) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      if (req.method === 'POST' && url === '/api/2.0/sql/statements') {
        ws.posts.push({ body, headers: req.headers })
        if (ws.holdPost) return
        if (ws.failWith) return json(ws.failWith.status, ws.failWith.body)
        return json(200, { statement_id: 'st-1', status: { state: ws.state === 'SUCCEEDED' ? 'SUCCEEDED' : 'PENDING' }, ...(ws.state === 'SUCCEEDED' ? { manifest: ws.manifest } : {}) })
      }
      if (req.method === 'POST' && /\/api\/2\.0\/sql\/statements\/[^/]+\/cancel$/.test(url)) { ws.cancels.push(url); return json(200, {}) }
      const chunk = url.match(/\/api\/2\.0\/sql\/statements\/[^/]+\/result\/chunks\/(\d+)$/)
      if (req.method === 'GET' && chunk) {
        const i = Number(chunk[1])
        ws.chunkLinkCalls.push(i)
        return json(200, { external_links: [{ chunk_index: i, external_link: `${storageUrl}/chunk/${i}`, expiration: '2099-01-01T00:00:00Z' }] })
      }
      if (req.method === 'GET' && /\/api\/2\.0\/sql\/statements\/[^/]+$/.test(url)) {
        ws.gets.push(url)
        if (ws.holdStatusPoll) return
        return json(200, { statement_id: 'st-1', status: { state: ws.state }, ...(ws.state === 'SUCCEEDED' ? { manifest: ws.manifest } : {}) })
      }
      json(404, { message: 'not found' })
    })
  })
  await new Promise<void>((r) => wsServer.listen(0, '127.0.0.1', r))

  const audits: Loose[] = []
  const app = express()
  registerGenieExportRoutes(app, {
    auth: fakeAuth,
    loadCall: opts.loadCall ?? (async (email: string) => (email === STRANGER ? null : { refs: REFS })),
    env: { DATABRICKS_HOST: `http://127.0.0.1:${(wsServer.address() as AddressInfo).port}`, SQL_WAREHOUSE_ID: 'wh-1', ...(opts.env || {}) },
    allowInsecureLinks: opts.allowInsecureLinks ?? true,
    audit: (e: Loose) => audits.push(e),
    pollMs: 10,
    prepareDeadlineMs: opts.prepareDeadlineMs ?? 5000,
    maxConcurrent: opts.maxConcurrent ?? 2,
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call: World['call'] = (method, path, email = OWNER, body, signal) =>
    fetch(base + path, { method, signal, headers: { 'x-test-email': email, 'x-forwarded-access-token': TOKENS[email]!, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const closeAll = (s: http.Server) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()) })
  return { base, ws, storage, call, audits, storageUrl, close: async () => { await closeAll(server); await closeAll(wsServer); await closeAll(storageServer) } }
}

const START = '/api/sessions/7/messages/9/tool-calls/call-1/full-export'
const until = async (fn: () => boolean | Promise<boolean>, what: string, ms = 3000) => {
  const t0 = Date.now()
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}
async function startAndWait(w: World, email = OWNER) {
  const r = await w.call('POST', START, email, { item: 0 })
  assert.equal(r.status, 202, await r.clone().text())
  const { exportId } = (await r.json()) as { exportId: string }
  let st: Loose = null
  await until(async () => ((st = await (await w.call('GET', `/api/full-exports/${exportId}`, email)).json()), st.state !== 'running'), 'export ready')
  return { exportId, st }
}

test('start → ready → file: the whole result streams, header once, BOM once, string formulas guarded, more than 5,000 rows', async () => {
  const w = await world()
  try {
    const { exportId, st } = await startAndWait(w)
    assert.equal(st.state, 'ready')
    assert.equal(st.rows, 6000)
    assert.equal(st.truncated, false)
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type') || '', /^text\/csv; charset=utf-8/)
    assert.match(r.headers.get('content-disposition') || '', /^attachment; filename="[^"\r\n/\\]+\.csv"/)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const raw = Buffer.from(await r.arrayBuffer()) // .text() would strip the BOM: look at the bytes
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'starts with the BOM')
    const text = raw.toString('utf8')
    assert.equal(text.split('\ufeff').length - 1, 1, 'one BOM')
    assert.equal(text.split('a,n,b\n').length - 1, 1, 'header once')
    const lines = text.replace('\ufeff', '').split('\n').filter(Boolean)
    assert.equal(lines.length - 1, 6000)
    assert.equal(lines[1], "'=cmd,0,t0", 'the formula in a STRING column is neutralised')
    assert.equal(lines[2], 'v1,1,t1')
    assert.deepEqual(w.ws.chunkLinkCalls, [0, 1], 'chunks read in order, each link fetched just in time')
    await until(() => w.audits.length === 1, 'the audit event') // written right after the last byte
    assert.equal(w.audits[0].event, 'genie_full_export')
    assert.equal(w.audits[0].rows, 6000)
    assert.ok(!JSON.stringify(w.audits[0]).includes('SELECT'), 'the audit never carries the SQL')
    assert.ok(!JSON.stringify(w.audits[0]).includes(w.storageUrl), 'nor a link')
  } finally {
    await w.close()
  }
})

test('the statement is the stored SQL, EXTERNAL_LINKS + CSV on the warehouse, with the CALLER token; the storage fetch carries NO Authorization header', async () => {
  const w = await world()
  try {
    const { exportId } = await startAndWait(w)
    await (await w.call('GET', `/api/full-exports/${exportId}/file`)).text()
    const post = w.ws.posts[0]
    assert.equal(post.body.statement, ITEM.sql)
    assert.equal(post.body.disposition, 'EXTERNAL_LINKS')
    assert.equal(post.body.format, 'CSV')
    assert.equal(post.body.warehouse_id, 'wh-1')
    assert.equal(post.body.on_wait_timeout, 'CONTINUE')
    assert.equal(post.body.byte_limit, 1024 ** 3)
    assert.equal(post.headers.authorization, `Bearer ${TOKENS[OWNER]}`)
    assert.ok(w.storage.requests.length >= 2)
    for (const r of w.storage.requests) assert.equal(r.headers.authorization, undefined, `storage request ${r.url} must not carry Authorization`)
  } finally {
    await w.close()
  }
})

test('a project member exports with HER OWN token, never the owner’s (D24)', async () => {
  const w = await world()
  try {
    await startAndWait(w, MEMBER)
    assert.equal(w.ws.posts[0].headers.authorization, `Bearer ${TOKENS[MEMBER]}`)
    assert.ok(!JSON.stringify(w.ws.posts).includes(TOKENS[OWNER]!))
  } finally {
    await w.close()
  }
})

test('no response of any route ever carries a storage link', async () => {
  const w = await world()
  try {
    const r = await w.call('POST', START, OWNER, { item: 0 })
    const started = await r.text()
    const { exportId } = JSON.parse(started)
    await until(async () => (await (await w.call('GET', `/api/full-exports/${exportId}`)).json()).state === 'ready', 'ready')
    const status = await (await w.call('GET', `/api/full-exports/${exportId}`)).text()
    for (const t of [started, status]) assert.ok(!t.includes(w.storageUrl) && !t.includes('external_link') && !t.includes('/chunk/'), t)
  } finally {
    await w.close()
  }
})

test('IDOR: a caller with no access gets 404 (no call, no ref, wrong item); another user cannot read, download or cancel an export id', async () => {
  const w = await world()
  try {
    assert.equal((await w.call('POST', START, STRANGER, { item: 0 })).status, 404)
    assert.equal((await w.call('POST', START, OWNER, { item: 5 })).status, 404, 'an item the call does not have')
    assert.equal((await w.call('POST', START, OWNER, { item: 'x' })).status, 400)
    assert.equal(w.ws.posts.length, 0, 'the workspace was never called')
    const { exportId } = await startAndWait(w)
    for (const [m, p] of [['GET', `/api/full-exports/${exportId}`], ['GET', `/api/full-exports/${exportId}/file`], ['DELETE', `/api/full-exports/${exportId}`]] as const) {
      assert.equal((await w.call(m, p, STRANGER)).status, 404, `${m} ${p}`)
    }
    assert.equal((await w.call('GET', '/api/full-exports/does-not-exist')).status, 404)
    assert.equal((await w.call('GET', `/api/full-exports/${exportId}`)).status, 200, 'the owner still can')
  } finally {
    await w.close()
  }
})

test('a project member whose membership is revoked after start can no longer download the export', async () => {
  let admitted = true
  const w = await world({ loadCall: async () => admitted ? { refs: REFS } : null })
  try {
    const { exportId } = await startAndWait(w, MEMBER)
    admitted = false
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`, MEMBER)
    assert.equal(r.status, 404, 'a former project member must not receive the stored result')
  } finally {
    await w.close()
  }
})

test('revoked membership: the status route answers 404 too, and the running statement is cancelled', async () => {
  let admitted = true
  const w = await world({ loadCall: async () => (admitted ? { refs: REFS } : null) })
  w.ws.state = 'RUNNING'
  try {
    const { exportId } = (await (await w.call('POST', START, MEMBER, { item: 0 })).json()) as { exportId: string }
    assert.equal((await w.call('GET', `/api/full-exports/${exportId}`, MEMBER)).status, 200)
    admitted = false
    assert.equal((await w.call('GET', `/api/full-exports/${exportId}`, MEMBER)).status, 404)
    await until(() => w.ws.cancels.length === 1, 'the statement cancel')
    admitted = true
    assert.equal((await w.call('GET', `/api/full-exports/${exportId}`, MEMBER)).status, 404, 'the export is gone, not paused')
  } finally {
    await w.close()
  }
})

test('every status and file request re-checks the SAME source (session, message, call) the start used, with the caller token', async () => {
  const seen: unknown[][] = []
  const w = await world({ loadCall: async (...a: unknown[]) => (seen.push(a), { refs: REFS }) })
  try {
    const { exportId } = await startAndWait(w, MEMBER)
    await (await w.call('GET', `/api/full-exports/${exportId}/file`, MEMBER)).text()
    assert.ok(seen.length >= 3, `start + status + file, saw ${seen.length}`)
    for (const a of seen) assert.deepEqual([a[0], a[1], a[2], a[3], a[4]], [MEMBER, TOKENS[MEMBER], '7', '9', 'call-1'])
  } finally {
    await w.close()
  }
})

test('the export start fetch is bounded by the deadline too: a workspace that never answers gives 504 timeout and leaves nothing running', async () => {
  const w = await world({ prepareDeadlineMs: 80 })
  w.ws.holdPost = true
  try {
    const r = await w.call('POST', START, OWNER, { item: 0 })
    assert.deepEqual([r.status, (await r.json()).error], [504, 'timeout'])
    const again = await w.call('POST', START, OWNER, { item: 0 })
    assert.equal(again.status, 504, 'and it did not count against the running cap')
  } finally {
    await w.close()
  }
})

test('the turn test never defaults its Postgres port to 55432: the port comes from the environment or the file errors', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('./genieExport.turn.test.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /PGPORT\s*\|\|=\s*['"]55432['"]/)
  assert.match(src, /PGPORT/)
  assert.match(src, /throw new Error\([^)]*PGPORT/)
})

test('409 not_exportable: an agent-routed answer (no items) and a SQL that is not a single SELECT; the workspace is never called', async () => {
  const routed = await world({ loadCall: async () => ({ refs: { deepLink: 'https://x.example.com/g', items: [] } }) })
  try {
    const r = await routed.call('POST', START, OWNER, { item: 0 })
    assert.deepEqual([r.status, (await r.json()).error], [409, 'not_exportable'])
    assert.equal((await routed.call('POST', START, OWNER, {})).status, 400, 'a body without an item')
    assert.equal(routed.ws.posts.length, 0)
  } finally {
    await routed.close()
  }
  const bad = await world({ loadCall: async () => ({ refs: { deepLink: null, items: [{ ...ITEM, sql: 'DROP TABLE t' }] } }) })
  try {
    const r = await bad.call('POST', START, OWNER, { item: 0 })
    assert.deepEqual([r.status, (await r.json()).error], [409, 'not_exportable'])
    assert.equal(bad.ws.posts.length, 0)
  } finally {
    await bad.close()
  }
})

test('429 too_many: a third running export of the same user is refused; another user is not affected', async () => {
  const w = await world()
  w.ws.state = 'RUNNING'
  try {
    assert.equal((await w.call('POST', START, OWNER, { item: 0 })).status, 202)
    assert.equal((await w.call('POST', START, OWNER, { item: 0 })).status, 202)
    const third = await w.call('POST', START, OWNER, { item: 0 })
    assert.deepEqual([third.status, (await third.json()).error], [429, 'too_many'])
    assert.equal((await w.call('POST', START, MEMBER, { item: 0 })).status, 202)
  } finally {
    await w.close()
  }
})

test('503 no_warehouse: SQL_WAREHOUSE_ID unset', async () => {
  const w = await world({ env: { SQL_WAREHOUSE_ID: '' } })
  try {
    const r = await w.call('POST', START, OWNER, { item: 0 })
    assert.deepEqual([r.status, (await r.json()).error], [503, 'no_warehouse'])
    assert.equal(w.ws.posts.length, 0)
  } finally {
    await w.close()
  }
})

test('403 permission: the workspace refuses the statement (no CAN USE on the warehouse, or no SELECT on a table)', async () => {
  const w = await world()
  w.ws.failWith = { status: 403, body: { error_code: 'PERMISSION_DENIED', message: 'User does not have USE CATALOG on Catalog x' } }
  try {
    const r = await w.call('POST', START, OWNER, { item: 0 })
    assert.deepEqual([r.status, (await r.json()).error], [403, 'permission'])
  } finally {
    await w.close()
  }
})

test('GET file before the export is ready: 409 not_ready; nothing is fetched from storage', async () => {
  const w = await world()
  w.ws.state = 'RUNNING'
  try {
    const { exportId } = (await (await w.call('POST', START, OWNER, { item: 0 })).json()) as { exportId: string }
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    assert.deepEqual([r.status, (await r.json()).error], [409, 'not_ready'])
    assert.equal(w.storage.requests.length, 0)
  } finally {
    await w.close()
  }
})

test('the 10-minute deadline (injected small): the statement is cancelled and the export fails with timeout', async () => {
  const w = await world({ prepareDeadlineMs: 120 })
  w.ws.state = 'RUNNING'
  try {
    const { exportId } = (await (await w.call('POST', START, OWNER, { item: 0 })).json()) as { exportId: string }
    let st: Loose = null
    await until(async () => ((st = await (await w.call('GET', `/api/full-exports/${exportId}`)).json()), st.state === 'failed'), 'failed')
    assert.equal(st.error, 'timeout')
    assert.equal(w.ws.cancels.length, 1)
  } finally {
    await w.close()
  }
})

test('the preparation deadline still cancels if a workspace status fetch hangs', async () => {
  const w = await world({ prepareDeadlineMs: 80 })
  w.ws.state = 'RUNNING'
  w.ws.holdStatusPoll = true
  try {
    const { exportId } = (await (await w.call('POST', START, OWNER, { item: 0 })).json()) as { exportId: string }
    let st: Loose = null
    await until(async () => ((st = await (await w.call('GET', `/api/full-exports/${exportId}`)).json()), st.state === 'failed'), 'deadline cancellation', 400)
    assert.equal(st.error, 'timeout')
    assert.equal(w.ws.cancels.length, 1)
  } finally {
    await w.close()
  }
})

test('DELETE cancels the statement and answers 204; the export is then cancelled', async () => {
  const w = await world()
  w.ws.state = 'RUNNING'
  try {
    const { exportId } = (await (await w.call('POST', START, OWNER, { item: 0 })).json()) as { exportId: string }
    assert.equal((await w.call('DELETE', `/api/full-exports/${exportId}`)).status, 204)
    assert.equal(w.ws.cancels.length, 1)
    const st = await (await w.call('GET', `/api/full-exports/${exportId}`)).json()
    assert.deepEqual([st.state, st.error], ['failed', 'cancelled'])
  } finally {
    await w.close()
  }
})

test('the client disconnecting mid-download aborts the storage fetch and cancels the statement', async () => {
  const w = await world()
  w.storage.mode = 'stall'
  try {
    const { exportId } = await startAndWait(w)
    const ac = new AbortController()
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`, OWNER, undefined, ac.signal)
    const reader = r.body!.getReader()
    await reader.read() // the first bytes arrived
    ac.abort()
    await until(() => w.ws.cancels.length >= 1 && w.storage.aborted >= 1, 'cancel + abort')
  } finally {
    await w.close()
  }
})

test('the manifest says truncated (over the byte limit): the status reports it and the file still ends cleanly', async () => {
  const w = await world()
  w.ws.manifest = { ...w.ws.manifest, truncated: true, total_row_count: 6000 }
  try {
    const { exportId, st } = await startAndWait(w)
    assert.equal(st.truncated, true)
    const text = await (await w.call('GET', `/api/full-exports/${exportId}/file`)).text()
    assert.ok(text.endsWith('\n'))
  } finally {
    await w.close()
  }
})

test('GENIE_EXPORT_MAX_BYTES can only LOWER the 1 GiB cap', async () => {
  const lower = await world({ env: { GENIE_EXPORT_MAX_BYTES: '1000000' } })
  try {
    await startAndWait(lower)
    assert.equal(lower.ws.posts[0].body.byte_limit, 1000000)
  } finally {
    await lower.close()
  }
  const higher = await world({ env: { GENIE_EXPORT_MAX_BYTES: String(5 * 1024 ** 3) } })
  try {
    await startAndWait(higher)
    assert.equal(higher.ws.posts[0].body.byte_limit, 1024 ** 3)
  } finally {
    await higher.close()
  }
})

test('a presigned link that expired (403 from storage) is fetched again once, just in time', async () => {
  const w = await world()
  w.storage.forbidOnce.add(1)
  try {
    const { exportId } = await startAndWait(w)
    const text = await (await w.call('GET', `/api/full-exports/${exportId}/file`)).text()
    assert.equal(text.split('\n').filter(Boolean).length - 1, 6000)
    assert.deepEqual(w.ws.chunkLinkCalls, [0, 1, 1])
  } finally {
    await w.close()
  }
})

test('a non-https link is refused in production mode (allowInsecureLinks off): 502 failed, the user token never leaves for it', async () => {
  const w = await world({ allowInsecureLinks: false })
  try {
    const { exportId } = await startAndWait(w)
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    assert.deepEqual([r.status, (await r.json()).error], [502, 'failed'])
    assert.equal(w.storage.requests.length, 0)
  } finally {
    await w.close()
  }
})

test('GENIE_FULL_EXPORT=off is the kill switch: 404 on the start route', async () => {
  const w = await world({ env: { GENIE_FULL_EXPORT: 'off' } })
  try {
    assert.equal((await w.call('POST', START, OWNER, { item: 0 })).status, 404)
    assert.equal(w.ws.posts.length, 0)
  } finally {
    await w.close()
  }
})

test('the export file name comes from the table, safe for a header (no quotes, slashes or newlines)', async () => {
  const w = await world({ loadCall: async () => ({ refs: { deepLink: null, items: [ITEM] }, title: 'Vendas "Sul"/2026\r\nX' }) })
  try {
    const { exportId } = await startAndWait(w)
    const cd = (await w.call('GET', `/api/full-exports/${exportId}/file`)).headers.get('content-disposition') || ''
    assert.match(cd, /^attachment; filename="[^"\r\n/\\]+\.csv"$/)
  } finally {
    await w.close()
  }
})

// garbage is not a buffer: collect before looking at RSS, so the figure is memory the app still HOLDS
v8.setFlagsFromString('--expose-gc')
const collect = () => { try { (vm.runInNewContext('gc') as () => void)() } catch { /* no gc: the figure includes garbage */ } }

test('memory: a 300 MB result streams through the route (mock storage, slow reader): the storage never runs far ahead of the client and RSS growth stays under 64 MB', async (t) => {
  const w = await world()
  w.storage.bigChunkBytes = 100 * 1024 * 1024
  w.ws.manifest = { ...w.ws.manifest, total_chunk_count: 3, total_row_count: 4_500_000 }
  try {
    const { exportId } = await startAndWait(w)
    collect()
    const before = process.memoryUsage().rss
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    assert.equal(r.status, 200)
    const reader = r.body!.getReader()
    const blockBytes = 1024 * Buffer.byteLength('some text,1,another ordinary text value to give the row a little weight\n')
    let total = 0
    let peakAhead = 0
    let peakRss = 0
    let n = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      // back-pressure end to end: what the storage has written minus what the client has read
      peakAhead = Math.max(peakAhead, w.storage.bigWrites * blockBytes - total)
      if (++n % 200 === 0) {
        collect()
        peakRss = Math.max(peakRss, process.memoryUsage().rss - before)
        await new Promise((res) => setImmediate(res)) // a reader that is not infinitely fast
      }
    }
    t.diagnostic(`300 MB route stream: received ${(total / 1048576).toFixed(0)} MB, storage peak ahead ${(peakAhead / 1048576).toFixed(1)} MB, live RSS growth peak ${(peakRss / 1048576).toFixed(1)} MB, ${w.storage.bigWrites} storage writes`)
    assert.ok(total >= 300 * 1024 * 1024, `received ${total} bytes`)
    assert.deepEqual(w.ws.chunkLinkCalls, [0, 1, 2])
    assert.ok(w.storage.bigWrites >= 3 * 1000, 'many writes, not one buffer')
    assert.ok(peakAhead < 32 * 1024 * 1024, `the storage ran ${(peakAhead / 1048576).toFixed(1)} MB ahead of the client: the app buffers`)
    assert.ok(peakRss < 64 * 1024 * 1024, `RSS held ${(peakRss / 1048576).toFixed(1)} MB above the start`)
  } finally {
    await w.close()
  }
})
