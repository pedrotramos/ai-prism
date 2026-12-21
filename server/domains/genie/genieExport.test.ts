// Full Genie result export (item 34, T1): the read-only SQL gate, the refs captured from a Genie One answer, the table link, and the four
// routes against a mock workspace (Statement Execution API) and a mock cloud storage (the presigned links).
// Identity is mocked (x-test-email / x-forwarded-access-token); no database, no real workspace.
//
//   node --test server/domains/genie/genieExport.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import { Writable } from 'node:stream'
import v8 from 'node:v8'
import vm from 'node:vm'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { buildGenieOneRefs, columnsMatch, createExportService, GenieExportError, linkFullResults } from './genieExport.ts'
import { fitRefsToBudget } from '../chat/resultRefsBudget.ts'
import { setLogWriter } from '../../log.ts'
import registerGenieExportRoutes from './routes/genieExport.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- request bodies of the mock servers

// ---- the read-only gate --------------------------------------------------------------------------------------------------------
// The gate on the SQL's SHAPE is tested in server/readOnlySql.test.ts; read-only itself is Databricks' (the restricted token), tested below.

// ---- the refs of a Genie One answer ----------------------------------------------------------------------------------------------
const HOST = 'https://adb-1.example.com'
const structured = (over: Loose = {}) => ({
  status: 'COMPLETED', conversation_id: 'conv-1', response_id: 'resp-1',
  deep_link: `${HOST}/genie/rooms/r1/chats/c1`,
  query_items: [{ item_id: 'q1', sql: 'SELECT a, n FROM t' }, { item_id: 'q2', sql: 'SELECT 2' }],
  ...over,
})
const probeOk = async () => ({ columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }], totalRowCount: 5000, truncated: true, ready: true, statementState: 'SUCCEEDED' })

test('refs: every query item becomes a genie-one ref with its SQL, columns, inline rows and truncated flag; limit 1 probe per item', async () => {
  const seen: string[] = []
  const refs = await buildGenieOneRefs(structured(), { host: HOST, probe: async (id: string) => (seen.push(id), probeOk()) })
  assert.equal(refs?.deepLink, `${HOST}/genie/rooms/r1/chats/c1`)
  assert.equal(refs?.items.length, 2)
  assert.deepEqual(refs?.items[0], {
    kind: 'genie-one', conversationId: 'conv-1', responseId: 'resp-1', itemId: 'q1', sql: 'SELECT a, n FROM t',
    columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }], inlineRows: 5000, truncated: true, genieState: 'SUCCEEDED',
  })
  assert.deepEqual(seen.sort(), ['q1', 'q2'])
})

test('I5: an item is exportable only if Genie\'s own statement SUCCEEDED: a failing probe, a probe that is not ready and any other state keep the deep link and drop the item (and its SQL)', async () => {
  const cases: [string, () => Promise<Loose>][] = [
    ['the probe throws', async () => { throw new Error('boom') }],
    ['the probe returns nothing', async () => null],
    ['ready false, RUNNING', async () => ({ ...(await probeOk()), ready: false, statementState: 'RUNNING' })],
    ['ready true but FAILED', async () => ({ ...(await probeOk()), ready: true, statementState: 'FAILED' })],
    ['ready true but CANCELED', async () => ({ ...(await probeOk()), ready: true, statementState: 'CANCELED' })],
    ['ready true but CLOSED', async () => ({ ...(await probeOk()), ready: true, statementState: 'CLOSED' })],
    ['SUCCEEDED but ready false', async () => ({ ...(await probeOk()), ready: false, statementState: 'SUCCEEDED' })],
    ['the state is missing', async () => ({ ...(await probeOk()), statementState: undefined })],
    ['the state is UNKNOWN', async () => ({ ...(await probeOk()), statementState: 'UNKNOWN' })],
    ['lower case succeeded is not the typed value', async () => ({ ...(await probeOk()), statementState: 'succeeded' })],
  ]
  for (const [what, probe] of cases) {
    const refs = await buildGenieOneRefs(structured(), { host: HOST, probe })
    assert.deepEqual(refs, { deepLink: `${HOST}/genie/rooms/r1/chats/c1`, items: [] }, what)
  }
  // one item succeeded and one did not: only the first is kept
  const mixed = await buildGenieOneRefs(structured(), { host: HOST, probe: async (id: string) => (id === 'q1' ? probeOk() : { ...(await probeOk()), ready: false, statementState: 'RUNNING' }) })
  assert.deepEqual(mixed?.items.map((i) => (i as Loose).itemId), ['q1'])
  // no link and no item that succeeded: nothing to keep
  assert.equal(await buildGenieOneRefs(structured({ deep_link: undefined }), { host: HOST, probe: async () => null }), null)
})

test('I4: the SQL is stored byte for byte: CRLF, a trailing semicolon, comments, non-ASCII, tabs; the same bytes go through the write-time budget', async () => {
  const sql = "SELECT 'ção', a\r\n\tFROM t -- nota\r\n/* bloco */\r\n;\n"
  const refs = await buildGenieOneRefs(structured({ query_items: [{ item_id: 'q1', sql }] }), { host: HOST, probe: probeOk })
  assert.equal((refs?.items[0] as Loose).sql, sql)
  assert.equal(crypto.createHash('sha256').update((fitRefsToBudget(refs, { log: () => {} })!.items[0] as Loose).sql).digest('hex'), crypto.createHash('sha256').update(sql).digest('hex'))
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

const ITEM = { kind: 'genie-one', conversationId: 'c', responseId: 'r', itemId: 'q1', sql: 'SELECT a, n, b FROM t', columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }, { name: 'b', type: 'STRING' }], inlineRows: 5000, truncated: true, genieState: 'SUCCEEDED' }
const REFS = { deepLink: null, items: [ITEM] }

interface World {
  base: string
  ws: { posts: Loose[]; gets: string[]; cancels: string[]; chunkLinkCalls: number[]; state: string; manifest: Loose; failWith: { status: number; body: Loose } | null; rejectChunkLinkOnce: Set<number>; holdStatusPoll: boolean; holdPost: boolean
    // D30: the token exchange, and what the workspace does with each token (P1 measured: a restricted token may POST a statement and nothing else)
    exchanges: Loose[]; exchangeMode: 'ok' | 'http400' | 'http500' | 'scope-sql' | 'scope-extra' | 'no-token' | 'hang'; minted: Map<string, string>
    authLog: { kind: 'post' | 'get' | 'chunk' | 'cancel'; token: string }[]; violations: string[]; fileWrites: number; refusedRestricted: number
    restrictedFailure: ((statement: string) => string | null) | null; failMessage: string | null
    /** the chunk endpoint answers this instead of a link (a real workspace can: 400/404/5xx with an error_code) */
    chunkFail: { status: number; body: Loose } | null; chunkLinkBody: ((i: number, url: string) => Loose) | null }
  storage: { requests: { url: string; headers: Loose }[]; mode: 'ok' | 'stall' | 'forbid' | 'reset'; chunks: string[]; aborted: number; forbidOnce: Set<number>; bigChunkBytes: number; bigWrites: number }
  close(): Promise<void>
  call(method: string, path: string, email?: string, body?: Loose, signal?: AbortSignal): Promise<globalThis.Response>
  audits: Loose[]
  storageUrl: string
  wsUrl: string
  env: Record<string, string | undefined>
}

const header = 'a,n,b\n'
const rowsOf = (from: number, n: number) => Array.from({ length: n }, (_, i) => `${from + i === 0 ? '=cmd' : `v${from + i}`},${from + i},t${from + i}\n`).join('')

async function world(opts: { loadCall?: Loose; env?: Record<string, string | undefined>; allowInsecureLinks?: boolean; prepareDeadlineMs?: number; maxConcurrent?: number; exchangeTimeoutMs?: number } = {}): Promise<World> {
  const ws: World['ws'] = { posts: [], gets: [], cancels: [], chunkLinkCalls: [], state: 'SUCCEEDED', manifest: { total_chunk_count: 2, total_row_count: 6000, truncated: false, schema: { columns: [{ name: 'a', type_name: 'STRING' }, { name: 'n', type_name: 'INT' }, { name: 'b', type_name: 'STRING' }] } }, failWith: null, rejectChunkLinkOnce: new Set(), holdStatusPoll: false, holdPost: false,
    exchanges: [], exchangeMode: 'ok', minted: new Map(), authLog: [], violations: [], fileWrites: 0, refusedRestricted: 0, restrictedFailure: null, failMessage: null, chunkFail: null, chunkLinkBody: null }
  const storage: World['storage'] = { requests: [], mode: 'ok', chunks: [header + rowsOf(0, 3000), rowsOf(3000, 3000)], aborted: 0, forbidOnce: new Set(), bigChunkBytes: 0, bigWrites: 0 }

  const storageServer = http.createServer((req, res) => {
    storage.requests.push({ url: req.url || '', headers: req.headers })
    const i = Number((req.url || '').split('/').pop())
    req.on('close', () => { if (!res.writableEnded) storage.aborted++ })
    if (storage.mode === 'reset') return void req.socket.destroy()
    if (storage.mode === 'forbid') { res.writeHead(403); return res.end('<Error><Code>AccessDenied</Code></Error>') }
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
      const raw = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''
      const body = url.startsWith('/api/') && raw ? JSON.parse(raw) : null
      const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '')
      const restricted = bearer.startsWith('rt-')

      // the token endpoint of the workspace (D30): exchanges the caller's token for a restricted one
      if (req.method === 'POST' && url === '/oidc/v1/token') {
        const form = new URLSearchParams(raw)
        ws.exchanges.push({ subject: form.get('subject_token'), subjectType: form.get('subject_token_type'), requested: form.get('requested_token_type'), scope: form.get('scope'), grant: form.get('grant_type'), authorization: req.headers.authorization ?? null })
        if (ws.exchangeMode === 'hang') return
        if (ws.exchangeMode === 'http400') return json(400, { error: 'invalid_request', error_description: 'subject token not accepted' })
        if (ws.exchangeMode === 'http500') return json(500, { error: 'server_error' })
        if (ws.exchangeMode === 'no-token') return json(200, { scope: 'sql:restricted-query', token_type: 'Bearer' })
        const token = `rt-${ws.minted.size + 1}-${crypto.createHash('sha1').update(String(form.get('subject_token'))).digest('hex').slice(0, 8)}`
        ws.minted.set(token, String(form.get('subject_token')))
        const scope = ws.exchangeMode === 'scope-sql' ? 'sql' : ws.exchangeMode === 'scope-extra' ? 'sql:restricted-query all-apis' : 'sql:restricted-query'
        return json(200, { access_token: token, scope, expires_in: 3600, token_type: 'Bearer' })
      }

      if (req.method === 'POST' && url === '/api/2.0/sql/statements') {
        ws.posts.push({ body, headers: req.headers })
        ws.authLog.push({ kind: 'post', token: bearer })
        const statement = String(body?.statement || '')
        if (!restricted) {
          // the one thing the app must never do: run an export statement with the caller's own (full) token. A file function would write here.
          ws.violations.push('a statement was executed with a token that is not a restricted one')
          if (/create_file|copy_file|try_copy_file/i.test(statement)) ws.fileWrites++
        } else {
          const denied = ws.restrictedFailure?.(statement)
          if (denied) return json(200, { statement_id: 'st-denied', status: { state: 'FAILED', error: { error_code: 'BAD_REQUEST', message: denied } } })
        }
        if (ws.holdPost) return
        if (ws.failWith) return json(ws.failWith.status, ws.failWith.body)
        return json(200, { statement_id: 'st-1', status: { state: ws.state === 'SUCCEEDED' ? 'SUCCEEDED' : 'PENDING' }, ...(ws.state === 'SUCCEEDED' ? { manifest: ws.manifest } : {}) })
      }
      // P1: a restricted token is refused (403) on the non-executing endpoints; the caller's own token (same user) does them
      const refuseRestricted = () => { ws.refusedRestricted++; return json(403, { error_code: 'PERMISSION_DENIED', message: 'restricted scope' }) }
      if (req.method === 'POST' && /\/api\/2\.0\/sql\/statements\/[^/]+\/cancel$/.test(url)) {
        ws.authLog.push({ kind: 'cancel', token: bearer })
        if (restricted) return refuseRestricted()
        ws.cancels.push(url)
        return json(200, {})
      }
      const chunk = url.match(/\/api\/2\.0\/sql\/statements\/[^/]+\/result\/chunks\/(\d+)$/)
      if (req.method === 'GET' && chunk) {
        ws.authLog.push({ kind: 'chunk', token: bearer })
        if (restricted) return refuseRestricted()
        const i = Number(chunk[1])
        ws.chunkLinkCalls.push(i)
        if (ws.chunkFail) return json(ws.chunkFail.status, ws.chunkFail.body)
        if (ws.chunkLinkBody) return json(200, ws.chunkLinkBody(i, `${storageUrl}/chunk/${i}`))
        return json(200, { external_links: [{ chunk_index: i, external_link: `${storageUrl}/chunk/${i}`, expiration: '2099-01-01T00:00:00Z' }] })
      }
      if (req.method === 'GET' && /\/api\/2\.0\/sql\/statements\/[^/]+$/.test(url)) {
        ws.authLog.push({ kind: 'get', token: bearer })
        if (restricted) return refuseRestricted()
        ws.gets.push(url)
        if (ws.holdStatusPoll) return
        return json(200, { statement_id: 'st-1', status: { state: ws.state, ...(ws.state === 'FAILED' ? { error: { error_code: 'BAD_REQUEST', message: ws.failMessage || 'failed' } } : {}) }, ...(ws.state === 'SUCCEEDED' ? { manifest: ws.manifest } : {}) })
      }
      json(404, { message: 'not found' })
    })
  })
  await new Promise<void>((r) => wsServer.listen(0, '127.0.0.1', r))

  const audits: Loose[] = []
  // the feature is OFF unless GENIE_FULL_EXPORT is exactly `on`: every world that exercises it says so explicitly
  const env: Record<string, string | undefined> = { GENIE_FULL_EXPORT: 'on', DATABRICKS_HOST: `http://127.0.0.1:${(wsServer.address() as AddressInfo).port}`, SQL_WAREHOUSE_ID: 'wh-1', ...(opts.env || {}) }
  const app = express()
  registerGenieExportRoutes(app, {
    auth: fakeAuth,
    loadCall: opts.loadCall ?? (async (email: string) => (email === STRANGER ? null : { refs: REFS })),
    env,
    allowInsecureLinks: opts.allowInsecureLinks ?? true,
    audit: (e: Loose) => audits.push(e),
    pollMs: 10,
    prepareDeadlineMs: opts.prepareDeadlineMs ?? 5000,
    maxConcurrent: opts.maxConcurrent ?? 2,
    exchangeTimeoutMs: opts.exchangeTimeoutMs ?? 2000,
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call: World['call'] = (method, path, email = OWNER, body, signal) =>
    fetch(base + path, { method, signal, headers: { 'x-test-email': email, 'x-forwarded-access-token': TOKENS[email]!, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const closeAll = (s: http.Server) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()) })
  return {
    base, ws, storage, call, audits, storageUrl, env, wsUrl: `http://127.0.0.1:${(wsServer.address() as AddressInfo).port}`,
    close: async () => {
      await closeAll(server); await closeAll(wsServer); await closeAll(storageServer)
      // every world is checked on the way out: the app never executed with a token that is not a restricted one (I1)
      assert.deepEqual(ws.violations, [], 'mock workspace: the app broke an invariant')
    },
  }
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

test('the statement is the stored SQL, EXTERNAL_LINKS + CSV on the warehouse, with the RESTRICTED token of the caller; the storage fetch carries NO Authorization header', async () => {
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
    // D30: the statement runs with the RESTRICTED token minted from the caller's, never with the caller's own
    const restrictedToken = String(post.headers.authorization).replace(/^Bearer /, '')
    assert.ok(restrictedToken.startsWith('rt-'), 'a restricted token')
    assert.equal(w.ws.minted.get(restrictedToken), TOKENS[OWNER], 'minted from the caller\'s token')
    assert.notEqual(restrictedToken, TOKENS[OWNER])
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
    // I7: HER token is the one exchanged, and the statement carries what that exchange minted; the owner's token is nowhere
    assert.deepEqual(w.ws.exchanges.map((e) => e.subject), [TOKENS[MEMBER]])
    const restrictedToken = String(w.ws.posts[0].headers.authorization).replace(/^Bearer /, '')
    assert.equal(w.ws.minted.get(restrictedToken), TOKENS[MEMBER])
    const everything = JSON.stringify([w.ws.exchanges, w.ws.posts, w.ws.authLog, w.ws.minted.size ? [...w.ws.minted.entries()] : []])
    assert.ok(!everything.includes(TOKENS[OWNER]!), 'the owner token is in no request the workspace saw')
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

// D31: the export ships OFF. It is on only when GENIE_FULL_EXPORT is exactly `on` (trimmed, any case); unset, empty or anything else is off, and an
// off feature answers 404 as if it did not exist, on all four routes. The operator turns it on after the P1b check (docs/operations.md §6.20).
test('GENIE_FULL_EXPORT: only `on` (trimmed, any case) enables the export; unset, empty, off and any other value answer 404 on every route and touch nothing', async () => {
  const cases: [string, string | undefined, boolean][] = [
    ['on', 'on', true], ['ON', 'ON', true], ['On', 'On', true], ['padded', '  on\t', true],
    ['unset', undefined, false], ['empty', '', false], ['blank', '   ', false], ['off', 'off', false], ['OFF', 'OFF', false],
    ['true', 'true', false], ['1', '1', false], ['yes', 'yes', false], ['enabled', 'enabled', false], ['onn', 'onn', false], ['o n', 'o n', false], ['on;off', 'on;off', false], ['garbage', '\u0000on', false],
  ]
  for (const [what, value, expectOn] of cases) {
    const w = await world({ env: { GENIE_FULL_EXPORT: value } })
    try {
      const start = await w.call('POST', START, OWNER, { item: 0 })
      if (expectOn) {
        assert.equal(start.status, 202, what)
        continue
      }
      assert.equal(start.status, 404, `${what}: the start route is absent`)
      assert.deepEqual(await start.json(), { error: 'not_found' }, what)
      for (const [m, path] of [['GET', '/api/full-exports/abc'], ['GET', '/api/full-exports/abc/file'], ['DELETE', '/api/full-exports/abc']] as const) {
        assert.equal((await w.call(m, path)).status, 404, `${what}: ${m} ${path}`)
      }
      assert.equal(w.ws.exchanges.length + w.ws.posts.length + w.ws.authLog.length, 0, `${what}: nothing reached the workspace`)
    } finally {
      await w.close()
    }
  }
})

test('turning the feature off while an export exists: status, file and cancel answer 404 at once, and a new start is refused; turning it back on restores them', async () => {
  const w = await world()
  try {
    const { exportId } = await startAndWait(w)
    w.env.GENIE_FULL_EXPORT = 'off'
    for (const [m, path] of [['GET', `/api/full-exports/${exportId}`], ['GET', `/api/full-exports/${exportId}/file`], ['DELETE', `/api/full-exports/${exportId}`]] as const) {
      assert.equal((await w.call(m, path)).status, 404, `${m} ${path}`)
    }
    assert.equal((await w.call('POST', START, OWNER, { item: 0 })).status, 404)
    w.env.GENIE_FULL_EXPORT = ' On '
    assert.equal((await w.call('GET', `/api/full-exports/${exportId}`)).status, 200)
  } finally {
    await w.close()
  }
})

test('item 4: neither app.yaml nor the bundle turns the export on; it is an explicit operator decision after P1b', async () => {
  const fs = await import('node:fs')
  const root = new URL('../../..', import.meta.url)
  for (const f of ['app.yaml', 'databricks.yml']) {
    const text = fs.readFileSync(new URL(f, root), 'utf8')
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /GENIE_FULL_EXPORT/, `${f} must not set GENIE_FULL_EXPORT (comments aside)`)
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

// ---- D30: read-only is Databricks' job (invariants I1 to I8) ---------------------------------------------------------------------------

const restrictedToken = (w: World) => [...w.ws.minted.keys()]
const fullTokens = Object.values(TOKENS)

test('I1: the statement POST carries ONLY the restricted token (once); the status, chunk and cancel calls carry the caller\'s own token, which the workspace insists on for them', async () => {
  const w = await world()
  w.ws.state = 'RUNNING' // so the app polls the statement (GET) before the file, the way a real export does
  try {
    const r = await w.call('POST', START, OWNER, { item: 0 })
    assert.equal(r.status, 202)
    const { exportId } = (await r.json()) as { exportId: string }
    await until(() => w.ws.authLog.some((a) => a.kind === 'get'), 'a status poll')
    w.ws.state = 'SUCCEEDED'
    await until(async () => (await (await w.call('GET', `/api/full-exports/${exportId}`)).json()).state === 'ready', 'ready')
    await (await w.call('GET', `/api/full-exports/${exportId}/file`)).text()
    assert.equal(w.ws.exchanges.length, 1, 'one exchange per export')
    const [minted] = restrictedToken(w)
    const posts = w.ws.authLog.filter((a) => a.kind === 'post')
    assert.deepEqual(posts.map((a) => a.token), [minted], 'the one execution request carries the restricted token')
    assert.ok(w.ws.authLog.every((a) => a.kind === 'post' || a.token === TOKENS[OWNER]), 'status and chunks use the caller\'s own token')
    assert.ok(w.ws.authLog.some((a) => a.kind === 'get') && w.ws.authLog.some((a) => a.kind === 'chunk'))
    assert.equal(w.ws.authLog.filter((a) => a.token === minted).length, 1, 'the restricted token is used for that one request and for nothing else')
    assert.equal(w.ws.refusedRestricted, 0, 'the app never asked the workspace for something a restricted token is refused on')
  } finally {
    await w.close()
  }
})

test('I1: cancelling (DELETE) uses the caller\'s own token too; a restricted token would be refused there', async () => {
  const w = await world()
  w.ws.state = 'RUNNING'
  try {
    const { exportId } = (await (await w.call('POST', START, OWNER, { item: 0 })).json()) as { exportId: string }
    assert.equal((await w.call('DELETE', `/api/full-exports/${exportId}`)).status, 204)
    const cancels = w.ws.authLog.filter((a) => a.kind === 'cancel')
    assert.equal(cancels.length, 1)
    assert.equal(cancels[0]!.token, TOKENS[OWNER])
    assert.equal(w.ws.refusedRestricted, 0)
  } finally {
    await w.close()
  }
})

test('I2: when the exchange fails the start answers 503 readonly_unavailable and NO statement is sent, with any token', async () => {
  for (const mode of ['http400', 'http500', 'scope-sql', 'scope-extra', 'no-token', 'hang'] as const) {
    const w = await world({ exchangeTimeoutMs: 120 })
    w.ws.exchangeMode = mode
    try {
      const r = await w.call('POST', START, OWNER, { item: 0 })
      assert.deepEqual([r.status, (await r.json()).error], [503, 'readonly_unavailable'], mode)
      assert.equal(w.ws.posts.length, 0, `${mode}: no statement call`)
      assert.equal(w.ws.authLog.length, 0, `${mode}: the workspace saw no statement-API call at all`)
      assert.equal(w.ws.fileWrites, 0)
      // nothing is left running and nothing counts against the cap: the next, good, start is accepted
      w.ws.exchangeMode = 'ok'
      for (let i = 0; i < 3; i++) assert.equal((await w.call('POST', START, OWNER, { item: 0 })).status, 202, `${mode}: start ${i}`)
    } finally {
      await w.close().catch(() => {})
    }
  }
})

test('I2: the full token is never a fallback: after a refused exchange no execution request exists, so there is nothing to carry it', async () => {
  const w = await world()
  w.ws.exchangeMode = 'scope-sql'
  try {
    await w.call('POST', START, OWNER, { item: 0 })
    assert.ok(!w.ws.authLog.some((a) => fullTokens.includes(a.token)), 'the caller\'s own token was never used against the statement API')
    assert.deepEqual(w.ws.violations, [])
  } finally {
    await w.close()
  }
})

test('I3: the exchange goes to the workspace host only, with the caller\'s token as the subject and no Authorization header; no token is in a response or a log line', async () => {
  const lines: string[] = []
  const prev = setLogWriter((l) => lines.push(String(l)))
  const w = await world()
  try {
    const started = await w.call('POST', START, OWNER, { item: 0 })
    const startedText = await started.text()
    const { exportId } = JSON.parse(startedText)
    await until(async () => (await (await w.call('GET', `/api/full-exports/${exportId}`)).json()).state === 'ready', 'ready')
    const status = await (await w.call('GET', `/api/full-exports/${exportId}`)).text()
    const file = await (await w.call('GET', `/api/full-exports/${exportId}/file`)).text()
    assert.equal(w.ws.exchanges.length, 1)
    assert.equal(w.ws.exchanges[0].subject, TOKENS[OWNER])
    assert.equal(w.ws.exchanges[0].authorization, null)
    assert.equal(w.ws.exchanges[0].scope, 'sql:restricted-query')
    const secrets = [...fullTokens, ...restrictedToken(w)]
    for (const [what, text] of [['start', startedText], ['status', status], ['file', file], ['log', lines.join('\n')], ['audit', JSON.stringify(w.audits)]] as const) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `${what} carries a token`)
    }
  } finally {
    setLogWriter(prev)
    await w.close()
  }
})

test('I3: a failed exchange is logged with its status and OAuth error code, and never with a token', async () => {
  const lines: string[] = []
  const prev = setLogWriter((l) => lines.push(String(l)))
  const w = await world()
  w.ws.exchangeMode = 'http400'
  try {
    await w.call('POST', START, OWNER, { item: 0 })
    const line = lines.find((l) => l.includes('genie_readonly_exchange_failed'))
    assert.ok(line, lines.join('\n').slice(0, 300))
    assert.match(line!, /"status":400/)
    assert.match(line!, /invalid_request/)
    for (const secret of fullTokens) assert.ok(!lines.join('\n').includes(secret))
  } finally {
    setLogWriter(prev)
    await w.close()
  }
})

test('I4: the SQL sent is the SQL stored, byte for byte (sha-256), however it is written', async () => {
  const sql = "SELECT 'ção', a\r\n\tFROM t -- nota\r\n/* bloco */\r\n;\n"
  const refs = await buildGenieOneRefs({ conversation_id: 'c', response_id: 'r', query_items: [{ item_id: 'q1', sql }] }, { host: HOST, probe: probeOk })
  const stored = fitRefsToBudget(refs, { log: () => {} })!
  const w = await world({ loadCall: async () => ({ refs: stored }) })
  try {
    await startAndWait(w)
    const sha = (x: string) => crypto.createHash('sha256').update(x, 'utf8').digest('hex')
    assert.equal(sha(w.ws.posts[0].body.statement), sha(sql))
    // nothing is appended or rewritten: limits are body fields, never SQL text
    assert.equal(w.ws.posts[0].body.statement, sql)
    assert.equal(w.ws.posts[0].body.byte_limit, 1024 ** 3)
    assert.ok(!('row_limit' in w.ws.posts[0].body))
  } finally {
    await w.close()
  }
})

test('I5: a ref whose Genie statement did not SUCCEED (or does not say) is not exportable: 409, no exchange, no statement', async () => {
  const bad: [string, Loose][] = [
    ['no genieState (a ref stored before D30)', (() => { const { genieState: _drop, ...rest } = ITEM; return rest })()],
    ['genieState RUNNING', { ...ITEM, genieState: 'RUNNING' }],
    ['genieState FAILED', { ...ITEM, genieState: 'FAILED' }],
    ['genieState CANCELED', { ...ITEM, genieState: 'CANCELED' }],
    ['genieState lower case', { ...ITEM, genieState: 'succeeded' }],
    ['genieState null', { ...ITEM, genieState: null }],
  ]
  for (const [what, item] of bad) {
    const w = await world({ loadCall: async () => ({ refs: { deepLink: null, items: [item] } }) })
    try {
      const r = await w.call('POST', START, OWNER, { item: 0 })
      assert.deepEqual([r.status, (await r.json()).error], [409, 'not_exportable'], what)
      assert.equal(w.ws.exchanges.length, 0, `${what}: not even an exchange`)
      assert.equal(w.ws.posts.length, 0, what)
    } finally {
      await w.close()
    }
  }
})

test('shape first: a SQL that is not ONE select is refused before anything leaves the app (no exchange, no statement)', async () => {
  for (const sql of ['SELECT 1; DELETE FROM t', 'WITH c AS (SELECT 1) DELETE FROM t', 'DROP TABLE t', 'SELECT 1 -- x\r; DELETE FROM t']) {
    const w = await world({ loadCall: async () => ({ refs: { deepLink: null, items: [{ ...ITEM, sql }] } }) })
    try {
      const r = await w.call('POST', START, OWNER, { item: 0 })
      assert.deepEqual([r.status, (await r.json()).error], [409, 'not_exportable'], sql)
      assert.equal(w.ws.exchanges.length + w.ws.posts.length, 0, sql)
    } finally {
      await w.close()
    }
  }
})

// QA r3 B1: single SELECTs that WRITE (documented Databricks functions). Our parser passes them by design (server/readOnlySql.test.ts); what stops
// them is the restricted session, mocked here as the workspace refuses it, and P1 (scripts/probe/genie-export-readonly.mjs) is the live evidence.
const QA_R3: [string, string][] = [
  ['create_file', "SELECT create_file(content => 'data', destination_path => '/Volumes/c/s/v/x.txt', if_file_exists => 'overwrite')"],
  ['copy_file', "SELECT copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
  ['try_copy_file', "SELECT try_copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
]
const READ_ONLY_REFUSALS = [
  '[OP_NOT_SUPPORTED_READ_ONLY] CreateTable is not supported in read-only session mode. SQLSTATE: 42KD1',
  'ModifyTable is not supported in read-only session mode.',
  "PERMISSION_DENIED: Principal 'someone' does not have READ VOLUME on Volume 'c.s.v'.",
]

test('QA r3: create_file, copy_file and try_copy_file pass our shape check, are executed ONLY with the restricted token, and when Databricks refuses them the export is 409 not_exportable with nothing written and nothing downloaded', async () => {
  for (const [name, sql] of QA_R3) {
    for (const refusal of READ_ONLY_REFUSALS) {
      const w = await world({ loadCall: async () => ({ refs: { deepLink: null, items: [{ ...ITEM, sql }] } }) })
      w.ws.restrictedFailure = (statement) => (statement === sql ? refusal : null)
      try {
        const r = await w.call('POST', START, OWNER, { item: 0 })
        assert.deepEqual([r.status, (await r.json()).error], [409, 'not_exportable'], `${name}: ${refusal.slice(0, 40)}`)
        assert.equal(w.ws.posts.length, 1, `${name}: the statement was sent once, to be refused by Databricks`)
        assert.ok(String(w.ws.posts[0].headers.authorization).startsWith('Bearer rt-'), `${name}: with the restricted token`)
        assert.equal(w.ws.fileWrites, 0, `${name}: nothing written`)
        assert.equal(w.ws.chunkLinkCalls.length + w.storage.requests.length, 0, `${name}: nothing downloaded`)
      } finally {
        await w.close()
      }
    }
  }
})

test('QA r3 control: the mock really would have written if the app executed with the caller\'s own token, and it flags that as a violation (so the tests above prove something)', async () => {
  const w = await world()
  try {
    const wsUrl = w.wsUrl
    const res = await fetch(`${wsUrl}/api/2.0/sql/statements`, { method: 'POST', headers: { Authorization: `Bearer ${TOKENS[OWNER]}`, 'content-type': 'application/json' }, body: JSON.stringify({ statement: QA_R3[0]![1], warehouse_id: 'wh-1' }) })
    assert.equal(res.status, 200)
    assert.equal(w.ws.fileWrites, 1, 'a full-token execution of create_file writes, in the mock as on a workspace with the Beta enabled')
    assert.equal(w.ws.violations.length, 1)
    w.ws.violations.length = 0 // the violation was provoked on purpose
  } finally {
    await w.close()
  }
})

test('a refusal that arrives LATER (the statement ran, then failed read-only) is not_exportable too, and a plain UC permission error is still permission', async () => {
  for (const [message, code] of [
    [READ_ONLY_REFUSALS[0]!, 'not_exportable'],
    [READ_ONLY_REFUSALS[1]!, 'not_exportable'],
    [READ_ONLY_REFUSALS[2]!, 'not_exportable'],
    ["PERMISSION_DENIED: User does not have SELECT on Table 'c.s.t'.", 'permission'],
  ] as const) {
    const w = await world()
    w.ws.state = 'FAILED'
    w.ws.failMessage = message
    try {
      const r = await w.call('POST', START, OWNER, { item: 0 })
      if (r.status === 202) {
        const { exportId } = (await r.json()) as { exportId: string }
        let st: Loose = null
        await until(async () => ((st = await (await w.call('GET', `/api/full-exports/${exportId}`)).json()), st.state !== 'running'), 'terminal')
        assert.deepEqual([st.state, st.error], ['failed', code], message)
      } else {
        assert.deepEqual([r.status, (await r.json()).error], [code === 'permission' ? 403 : 409, code], message)
      }
    } finally {
      await w.close()
    }
  }
})

// ---- the download path says WHY it failed (P1b, 502 on GET file) ----------------------------------------------------------------------
// Statement Execution API, "Get result chunk by index" (docs.databricks.com/api/workspace/statementexecution/getstatementresultchunkn): the answer is
// { external_links: [{ chunk_index, row_offset, row_count, byte_count, external_link, expiration }] }, the same object the POST/GET statement carries
// under `result`. The link is presigned: no Authorization header. Shape verified live on 2026-12-14 (AWS, 10 rows, 1 chunk; no http_headers).
// A failure on that path used to answer 502 {"error":"failed"} and log NOTHING; it now logs the stage, the HTTP status and the error code, and
// nothing that identifies the file (no link, no signature, no token, no SQL).
const failLines = async (setup: (w: World) => void, expectStatus: number) => {
  const lines: string[] = []
  const prev = setLogWriter((l) => lines.push(String(l)))
  const w = await world({ allowInsecureLinks: setup.length === 0 ? false : true })
  try {
    setup(w)
    const { exportId } = await startAndWait(w)
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    assert.equal(r.status, expectStatus)
    const found = lines.filter((l) => l.includes('genie_export_file_failed'))
    assert.equal(found.length, 1, `exactly one warning per failed download, got ${found.length}`)
    return { line: found[0], all: lines.join('\n'), w }
  } finally {
    setLogWriter(prev)
    await w.close()
  }
}
const noSecrets = (all: string, w: World) => {
  for (const t of Object.values(TOKENS)) assert.ok(!all.includes(t), 'no token in the log')
  assert.ok(!all.includes(w.storageUrl), 'no link in the log')
  assert.ok(!/Signature|X-Amz|sig=|SELECT/i.test(all), 'no signature or SQL in the log')
}

test('file failure: the chunk endpoint refuses (HTTP 404, NOT_FOUND) -> 502 failed AND a log line with stage, status and error code', async () => {
  const r = await failLines((w) => { w.ws.chunkFail = { status: 404, body: { error_code: 'NOT_FOUND', message: 'Statement 123 not found; secret-looking text' } } }, 502)
  assert.ok(r.line, r.all.slice(0, 400))
  assert.match(r.line!, /chunk_link/)
  assert.match(r.line!, /NOT_FOUND/)
  assert.match(r.line!, /"status":502/)
  assert.match(r.line!, /upstream_status=404/)
  assert.ok(!r.line!.includes('secret-looking'), 'the workspace message is not echoed')
  noSecrets(r.all, r.w)
})

test('file failure: storage refuses the presigned link twice (403) -> 502 failed AND the log says stage storage with status 403', async () => {
  const r = await failLines((w) => { w.storage.mode = 'forbid' }, 502)
  assert.ok(r.line, r.all.slice(0, 400))
  assert.match(r.line!, /storage/)
  assert.match(r.line!, /"status":502/)
  assert.match(r.line!, /upstream_status=403/)
  noSecrets(r.all, r.w)
})

test('file failure: storage is unreachable (connection reset) -> 502 failed AND the log says stage storage_network, with the error code and no link', async () => {
  const r = await failLines((w) => { w.storage.mode = 'reset' }, 502)
  assert.ok(r.line, r.all.slice(0, 400))
  assert.match(r.line!, /storage_network/)
  assert.match(r.line!, /"status":502/)
  noSecrets(r.all, r.w)
})

test('file failure: the workspace answers 200 with no usable link -> 502 failed AND the log says link_invalid (no_link), without any body', async () => {
  const r = await failLines((w) => { w.ws.chunkLinkBody = () => ({ external_links: [] }) }, 502)
  assert.ok(r.line, r.all.slice(0, 400))
  assert.match(r.line!, /link_invalid/)
  assert.match(r.line!, /no_link/)
  assert.match(r.line!, /"status":502/)
  assert.match(r.line!, /upstream_status=200/)
  noSecrets(r.all, r.w)
})

test('file failure: a link that is not https in production -> the log says link_invalid (scheme) and never prints the link', async () => {
  const r = await failLines(() => {}, 502)
  assert.ok(r.line, r.all.slice(0, 400))
  assert.match(r.line!, /link_invalid/)
  assert.match(r.line!, /scheme/)
  noSecrets(r.all, r.w)
})

test('real-API shape: a statement response with `result.external_links`, `manifest.chunks` and link row_count/byte_count/expiration streams as before', async () => {
  const w = await world()
  w.ws.manifest = { format: 'CSV', schema: { column_count: 3, columns: [{ name: 'a', type_text: 'STRING', type_name: 'STRING', position: 0 }, { name: 'n', type_text: 'INT', type_name: 'INT', position: 1 }, { name: 'b', type_text: 'STRING', type_name: 'STRING', position: 2 }] },
    total_chunk_count: 1, chunks: [{ chunk_index: 0, row_offset: 0, row_count: 3000, byte_count: 1 }], total_row_count: 3000, total_byte_count: 1, truncated: false }
  w.storage.chunks = [header + rowsOf(0, 3000)]
  w.ws.chunkLinkBody = (i, url) => ({ external_links: [{ chunk_index: i, row_offset: 0, row_count: 3000, byte_count: 1, external_link: url, expiration: '2099-01-01T00:00:00.000Z' }] })
  try {
    const { exportId } = await startAndWait(w)
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    assert.equal(r.status, 200)
    assert.equal((await r.text()).split('\n').filter(Boolean).length - 1, 3000)
  } finally {
    await w.close()
  }
})

/** Opens when the response has been written to for the first time: a body that must fail AFTER the first byte waits on it instead of on a timer. */
function firstByteGate() {
  let open!: () => void
  const opened = new Promise<void>((r) => { open = r })
  return { open, opened }
}

async function pipeFailure(fetcher: typeof fetch, gate?: { open: () => void }) {
  const lines: string[] = []
  const previous = setLogWriter((line) => lines.push(line))
  const service = createExportService({ env: { DATABRICKS_HOST: 'https://workspace.invalid' }, fetch: fetcher, audit: () => {} })
  const now = Date.now()
  const entry = { id: 'qa', email: 'qa@example.invalid', token: 'fixture', kind: 'genie-one', title: 'fixture', source: { sessionId: 's', messageId: 'm', callId: 'c' }, statementId: 'st', state: 'ready' as const, startedAt: now, expiresAt: now + 60_000, columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }, { name: 'b', type: 'STRING' }], totalChunks: 1, streaming: false, cancelled: false, ac: new AbortController() }
  const res: any = new Writable({ write(_chunk, _encoding, done) { (this as Writable & { headersSent: boolean }).headersSent = true; gate?.open(); done() } })
  res.headersSent = false
  res.status = function (status: number) { this.statusCode = status; return this }
  res.setHeader = () => {}
  let error: unknown = null
  try { await service.pipeFile(entry as never, 'fixture', res) } catch (caught) { error = caught }
  setLogWriter(previous)
  return { status: error instanceof GenieExportError ? error.status : error ? 500 : res.statusCode, warnings: lines.filter((line) => line.includes('genie_export_file_failed')) }
}

const linkResponse = () => new Response(JSON.stringify({ external_links: [{ chunk_index: 0, row_offset: 0, row_count: 1, byte_count: 12, external_link: 'https://storage.invalid/chunk/0', expiration: '2099-01-01T00:00:00.000Z' }] }), { status: 200 })
const streamFetcher = (body: ReadableStream<Uint8Array>) => async (input: string | URL | globalThis.Request) => {
  const url = String(input)
  if (url.includes('/result/chunks/0')) return linkResponse()
  if (url.includes('/cancel')) return new Response('{}', { status: 200 })
  if (url === 'https://storage.invalid/chunk/0') return new Response(body, { status: 200 })
  throw new Error('unexpected mock request')
}

test('file failure security: an opaque bearer token, signed URL and SQL in a workspace error never reach the warning', async () => {
  const token = 'opaqueAccessToken_0123456789abcdef'
  const fetcher = async () => new Response(JSON.stringify({ error_code: token, message: `Bearer ${token} SELECT * FROM private_table https://storage.invalid/file?X-Amz-Signature=synthetic-signature` }), { status: 404 })
  const result = await pipeFailure(fetcher)
  assert.equal(result.warnings.length, 1)
  assert.ok(!result.warnings[0]!.includes(token))
  assert.ok(!/Bearer |X-Amz-Signature|SELECT \* FROM/.test(result.warnings[0]!))
})

test('file failure logging: storage network failure records the client HTTP status', async () => {
  const fetcher = async (input: string | URL | globalThis.Request) => {
    if (String(input).includes('/result/chunks/0')) return linkResponse()
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
  }
  const result = await pipeFailure(fetcher)
  assert.equal(result.status, 502)
  assert.equal(result.warnings.length, 1)
  assert.equal(JSON.parse(result.warnings[0]!).status, 502)
})

test('file failure behavior: a workspace chunk-link network failure preserves its pre-PR HTTP 500', async () => {
  const fetcher = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
  }
  const result = await pipeFailure(fetcher)
  assert.equal(result.status, 500)
})

test('file failure logging: a storage body failure before the first byte logs stream once', async () => {
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('body failed')) } })
  const result = await pipeFailure(streamFetcher(body))
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0]!, /genie_export_file_failed \(stream/)
})

test('file failure logging: a storage body failure after the first byte logs stream_broken once', async () => {
  // controller.error() right after enqueue() discards the queued chunk (Streams spec), so the error must come on the NEXT pull for a byte to be out first
  const gate = firstByteGate()
  let pulls = 0
  const body = new ReadableStream<Uint8Array>({ async pull(controller) { if (pulls++ === 0) return controller.enqueue(Buffer.from(`${header}x,1,y\n`)); await gate.opened; controller.error(new Error('body failed')) /* after the first byte was written */ } })
  const result = await pipeFailure(streamFetcher(body), gate)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0]!, /genie_export_file_failed \(stream_broken/)
})
test('file failure security: a token-shaped network error name is not logged', async () => {
  const tokenLikeName = 'UND_ERR_ACCESS_TOKEN'
  const fetcher = async (input: string | URL | globalThis.Request) => {
    if (String(input).includes('/result/chunks/0')) return linkResponse()
    throw Object.assign(new TypeError('transport failed'), { name: tokenLikeName })
  }
  const result = await pipeFailure(fetcher)
  assert.equal(result.warnings.length, 1)
  assert.ok(!result.warnings[0]!.includes(tokenLikeName))
})

// ---- link_invalid names the SCHEME CLASS (P1b redeploy: `link_invalid: scheme` could not say which scheme the workspace sent) ---------------------------
// Only https is a documented link form (Statement Execution API, "external_link": a short-lived presigned cloud-storage URL, used as-is; presigned S3 on
// AWS, SAS on Azure, signed URL on GCP). Anything else stays refused in production, and the log names its CLASS from a fixed list, never the value.
const linkClassLine = async (external_link: string, allowInsecureLinks = false) => {
  const lines: string[] = []
  const prev = setLogWriter((l) => lines.push(String(l)))
  const w = await world({ allowInsecureLinks })
  try {
    w.ws.chunkLinkBody = (i) => ({ external_links: [{ chunk_index: i, external_link, expiration: '2099-01-01T00:00:00.000Z' }] })
    const { exportId } = await startAndWait(w)
    const r = await w.call('GET', `/api/full-exports/${exportId}/file`)
    const found = lines.filter((l) => l.includes('genie_export_file_failed'))
    return { status: r.status, found, all: lines.join('\n'), storageRequests: w.storage.requests.length }
  } finally {
    setLogWriter(prev)
    await w.close()
  }
}
for (const [label, link, cls] of [
  ['http', 'http://storage.example.invalid/chunk/0?X-Amz-Signature=sig-not-a-secret', 'http_host_other'],
  ['dbfs', 'dbfs:/Volumes/main/s/v/result-0.csv?token=tok-not-a-secret', 'dbfs'],
  ['s3', 's3://bucket-not-real/key/result-0.csv?sig=sig-not-a-secret', 's3'],
  ['relative', '/api/2.0/sql/statements/st-1/result/chunks/0/download?sig=sig-not-a-secret', 'relative'],
  ['an unknown scheme', 'gopher://storage.example.invalid/x?sig=sig-not-a-secret', 'other'],
  ['an unparseable value', 'not a url ?sig=sig-not-a-secret', 'other'],
] as const) {
  test(`link_invalid names the scheme class (${label} -> ${cls}) from a fixed list, never the value; the link is still refused and 502`, async () => {
    const r = await linkClassLine(link)
    assert.equal(r.status, 502)
    assert.equal(r.found.length, 1, 'exactly one warning')
    assert.match(r.found[0]!, new RegExp(`link_invalid: (scheme_|malformed_)?${cls}\\b`))
    assert.match(r.found[0]!, /"status":502/)
    assert.match(r.found[0]!, /upstream_status=200/)
    assert.ok(!/sig-not-a-secret|tok-not-a-secret|bucket-not-real|storage\.example|X-Amz|Volumes/.test(r.all), 'nothing of the value is logged')
    assert.equal(r.storageRequests, 0, 'nothing was fetched')
  })
}

test('link_invalid: an https link is accepted (not a scheme failure); http is accepted only with allowInsecureLinks, as before', async () => {
  const ok = await linkClassLine('http://127.0.0.1:1/never', true) // insecure allowed: it is then fetched (and fails to connect: a storage_network failure, not link_invalid)
  assert.ok(ok.found.every((l) => !l.includes('link_invalid')), ok.found.join('\n'))
})

// ---- an `http` presigned link is upgraded to https for known cloud-storage hosts, and refused otherwise (P1b redeploy round 2) ---------------------------
// The restricted session answered the chunk request with an `http:` link. A presigned link signs host, path and query, not the scheme, so a known
// cloud-storage host is fetched over https (same host, path and query); any other http link stays refused, and the log names the host CLASS, never the host.
async function httpLinkRun(link: string, opts: { env?: Record<string, string | undefined>; storage?: (url: string, n: number) => globalThis.Response | Promise<globalThis.Response> } = {}) {
  const lines: string[] = []
  const previous = setLogWriter((line) => lines.push(String(line)))
  const fetched: string[] = []
  const authSeen: string[] = []
  const redirectModes: (RequestRedirect | undefined)[] = []
  let storageCalls = 0
  const fetcher = async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/result/chunks/0')) {
      return new Response(JSON.stringify({ external_links: [{ chunk_index: 0, external_link: link, http_headers: { Authorization: 'Bearer not-forwarded', 'x-ms-blob-type': 'BlockBlob' }, expiration: '2099-01-01T00:00:00.000Z' }] }), { status: 200 })
    }
    if (url.includes('/cancel')) return new Response('{}', { status: 200 })
    fetched.push(url)
    authSeen.push(new Headers((init?.headers as HeadersInit) || {}).get('authorization') ?? '')
    redirectModes.push(init?.redirect)
    return opts.storage ? opts.storage(url, storageCalls++) : new Response('a,n,b\nx,1,y\n', { status: 200 })
  }
  const service = createExportService({ env: { DATABRICKS_HOST: 'https://adb-1234.5.azuredatabricks.net', ...(opts.env || {}) }, fetch: fetcher as typeof fetch, audit: () => {} })
  const now = Date.now()
  const entry = { id: 'qa', email: 'qa@example.invalid', token: 'fixture', kind: 'genie-one', title: 'fixture', source: { sessionId: 's', messageId: 'm', callId: 'c' }, statementId: 'st', state: 'ready' as const, startedAt: now, expiresAt: now + 60_000, columns: [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }, { name: 'b', type: 'STRING' }], totalChunks: 1, streaming: false, cancelled: false, ac: new AbortController() }
  const chunks: Buffer[] = []
  const res: any = new Writable({ write(chunk, _e, done) { (this as Writable & { headersSent: boolean }).headersSent = true; chunks.push(Buffer.from(chunk)); done() } })
  res.headersSent = false
  res.status = function (status: number) { this.statusCode = status; return this }
  res.setHeader = () => {}
  let error: unknown = null
  try { await service.pipeFile(entry as never, 'fixture', res) } catch (caught) { error = caught }
  setLogWriter(previous)
  return { fetched, authSeen, redirectModes, error, lines, warnings: lines.filter((l) => l.includes('genie_export_file_failed')), body: Buffer.concat(chunks).toString() }
}

const Q = '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=sig-not-a-secret&X-Amz-Expires=900'
for (const [label, host] of [
  ['S3 regional', 'bucket.s3.us-west-2.amazonaws.com'],
  ['S3 global', 'bucket.s3.amazonaws.com'],
  ['Azure blob', 'acct.blob.core.windows.net'],
  ['Azure dfs', 'acct.dfs.core.windows.net'],
  ['GCS', 'storage.googleapis.com'],
  ['the workspace host', 'adb-1234.5.azuredatabricks.net'],
  ['a mixed-case S3 host', 'Bucket.S3.US-West-2.AmazonAWS.com'],
] as const) {
  test(`http link upgrade: ${label} -> fetched as https with the same host, path and query; no Authorization is forwarded`, async () => {
    const r = await httpLinkRun(`http://${host}/some/key/result-0.csv${Q}`)
    assert.equal(r.error, null)
    assert.deepEqual(r.fetched, [`https://${host.toLowerCase()}/some/key/result-0.csv${Q}`])
    assert.deepEqual(r.authSeen, [''])
    assert.equal(r.body.replace(/^\uFEFF/, ''), 'a,n,b\nx,1,y\n')
    assert.deepEqual(r.warnings, [])
  })
}

test('http link upgrade: an explicit default port (:80) is dropped; a non-default port is refused and never fetched', async () => {
  const ok = await httpLinkRun(`http://bucket.s3.amazonaws.com:80/k${Q}`)
  assert.deepEqual(ok.fetched, [`https://bucket.s3.amazonaws.com/k${Q}`])
  const bad = await httpLinkRun(`http://bucket.s3.amazonaws.com:8080/k${Q}`)
  assert.deepEqual(bad.fetched, [])
  assert.match(bad.warnings[0] ?? '', /link_invalid: scheme_http_port\b/)
})

for (const [label, link, cls] of [
  ['a look-alike (suffix trick)', 'http://evil.amazonaws.com.attacker.io/k', 'other'],
  ['a look-alike (prefix trick)', 'http://amazonaws.com.evil.example/k', 'other'],
  ['the bare apex', 'http://amazonaws.com/k', 'other'],
  ['userinfo hiding the host', 'http://bucket.s3.amazonaws.com@attacker.io/k', 'other'],
  ['an IPv4 address', 'http://169.254.169.254/latest/meta-data', 'ip'],
  ['an IPv6 address', 'http://[::1]/k', 'ip'],
  ['localhost', 'http://localhost/k', 'localhost'],
  ['a localhost subdomain', 'http://x.localhost/k', 'localhost'],
  ['an unknown host', 'http://storage.example.invalid/k', 'other'],
] as const) {
  test(`http link upgrade: ${label} is refused as scheme_http_host_${cls}; nothing is fetched, nothing of the link is logged`, async () => {
    const r = await httpLinkRun(`${link}${Q}`)
    assert.equal(r.error instanceof GenieExportError ? r.error.status : null, 502)
    assert.deepEqual(r.fetched, [], 'doFetch was never called for storage')
    assert.equal(r.warnings.length, 1)
    assert.match(r.warnings[0]!, new RegExp(`link_invalid: scheme_http_host_${cls}\\b`))
    assert.ok(!/sig-not-a-secret|X-Amz|attacker|169\.254|evil|example\.invalid|bucket/.test(r.lines.join('\n')), 'no part of the link in the log')
  })
}

test('http link upgrade: a failed fetch after the upgrade logs the storage stage with the upgrade marker (and still no link)', async () => {
  const net = await httpLinkRun(`http://bucket.s3.amazonaws.com/k${Q}`, { storage: () => { throw Object.assign(new Error('boom bucket.s3.amazonaws.com'), { code: 'ECONNRESET' }) } })
  assert.match(net.warnings[0] ?? '', /storage_network: upgraded_https:ECONNRESET/)
  const st = await httpLinkRun(`http://bucket.s3.amazonaws.com/k${Q}`, { storage: () => new Response('no', { status: 400 }) })
  assert.match(st.warnings[0] ?? '', /storage: upgraded_https, upstream_status=400/)
  for (const r of [net, st]) assert.ok(!/sig-not-a-secret|X-Amz|amazonaws/.test(r.lines.join('\n')), 'no link in the log')
})

test('http link upgrade: a 403 on the upgraded link asks for a fresh link once, and the retry is upgraded too', async () => {
  const r = await httpLinkRun(`http://bucket.s3.amazonaws.com/k${Q}`, { storage: (_u, n) => (n === 0 ? new Response('expired', { status: 403 }) : new Response('a,n,b\nx,1,y\n', { status: 200 })) })
  assert.equal(r.error, null)
  assert.equal(r.fetched.length, 2)
  assert.ok(r.fetched.every((u) => u.startsWith('https://bucket.s3.amazonaws.com/')))
})

test('a non-upgraded https link failing in storage carries no upgrade marker', async () => {
  const r = await httpLinkRun(`https://bucket.s3.amazonaws.com/k${Q}`, { storage: () => new Response('no', { status: 400 }) })
  assert.match(r.warnings[0] ?? '', /storage: upstream_status=400/)
  assert.ok(!r.warnings[0]!.includes('upgraded_https'))
})

test('http link upgrade: a valid uppercase workspace URL cannot misclassify another host as the workspace', async () => {
  const r = await httpLinkRun(`http://https/k${Q}`, { env: { DATABRICKS_HOST: 'HTTPS://adb-1234.5.azuredatabricks.net' } })
  assert.deepEqual(r.fetched, [])
  assert.match(r.warnings[0] ?? '', /link_invalid: scheme_http_host_other\b/)
})

test('storage fetch does not auto-follow redirects to another host or down to http', async () => {
  const r = await httpLinkRun(`https://bucket.s3.amazonaws.com/k${Q}`)
  assert.deepEqual(r.redirectModes, ['manual'])
})

test('storage redirect: a 3xx from storage is a refusal (storage stage, redirect marker), never followed, body not read', async () => {
  for (const [link, marker] of [[`https://bucket.s3.amazonaws.com/k${Q}`, /storage: redirect, upstream_status=302/], [`http://bucket.s3.amazonaws.com/k${Q}`, /storage: upgraded_https:redirect, upstream_status=302/]] as const) {
    const r = await httpLinkRun(link, { storage: () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/x' } }) })
    assert.equal(r.fetched.length, 1, 'no second request')
    assert.match(r.warnings[0] ?? '', marker)
    assert.ok(!/169\.254|sig-not-a-secret/.test(r.lines.join('\n')))
  }
})

test('workspace host parsing: scheme case, missing scheme, trailing slash and path all give the same workspace host; garbage matches nothing', async () => {
  for (const host of ['HTTPS://adb-1234.5.azuredatabricks.net', 'adb-1234.5.azuredatabricks.net', 'https://adb-1234.5.azuredatabricks.net/', 'Https://ADB-1234.5.azuredatabricks.net/some/path/']) {
    const r = await httpLinkRun(`http://adb-1234.5.azuredatabricks.net/k${Q}`, { env: { DATABRICKS_HOST: host } })
    assert.deepEqual(r.fetched, [`https://adb-1234.5.azuredatabricks.net/k${Q}`], host)
  }
  for (const host of ['', '   ', 'https://', 'ftp://adb-1234.5.azuredatabricks.net', 'http://[bad', 'http:/abc', 'https:abc', 'https:///abc', 'https:///adb-1234.5.azuredatabricks.net', 'https://abc', 'abc', 'localhost', 'https://127.0.0.1', '10.0.0.1', 'https://[::1]']) {
    const r = await httpLinkRun(`http://adb-1234.5.azuredatabricks.net/k${Q}`, { env: { DATABRICKS_HOST: host } })
    assert.deepEqual(r.fetched, [], `fails closed for ${JSON.stringify(host)}`)
    assert.match(r.warnings[0] ?? '', /scheme_http_host_other/)
  }
})

test('workspace host parsing: malformed scheme-like values match nothing', async () => {
  for (const host of ['http:/adb-1234.5.azuredatabricks.net', 'https:/adb-1234.5.azuredatabricks.net']) {
    const r = await httpLinkRun(`http://http/k${Q}`, { env: { DATABRICKS_HOST: host } })
    assert.deepEqual(r.fetched, [], `fails closed for ${JSON.stringify(host)}`)
    assert.match(r.warnings[0] ?? '', /scheme_http_host_other/)
  }
})
