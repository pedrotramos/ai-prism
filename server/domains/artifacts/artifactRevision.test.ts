// SH4 (ui-polish-r3 P4): optimistic revision + AI-edit lease on spreadsheets and documents,
// and updated_by on the three editable tables (decks, spreadsheets, documents). The same
// contract as decks (0014 / deckRevision.test.ts): a save names the revision it was based
// on; a stale one is 409 <kind>_conflict with the current artifact; a second simultaneous AI
// edit is 409 <kind>_busy before any model spend; the lease is 120 s; updated_by = caller.
//
// Scratch database on the local test server, db.ts connected as the app role. No Postgres
// with pgvector -> skipped.   node --test server/domains/artifacts/artifactRevision.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const MIGRATIONS = path.join(HERE, '..', '..', 'migrations')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'
env.RATE_LIMIT_API_PER_MIN = '0'
env.RATE_LIMIT_TURNS_PER_MIN = '0'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SHEET_SPEC = { sheets: [{ name: 'S', blocks: [{ kind: 'table', columns: [{ header: 'A' }], rows: [['1']] }] }] }
const who = (n: string) => `sh4-${n}-${stamp}@test.invalid`
const A = who('a')
const B = who('b')

function opts(database: string | undefined, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as Error).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} } // debug: the migrate logger type requires it

const createdDbs: string[] = []
const tmpDirs: string[] = []
async function superuser(sql: string, params: unknown[] = [], database: string | undefined = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

async function scratch({ to }: { to?: number } = {}) {
  const name = `sh4_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('../../db/migrate.ts')
    const { applyAppGrants } = await import('../../db/grants.ts')
    let dir: string | undefined
    if (to) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh4-mig-'))
      for (const f of fs.readdirSync(MIGRATIONS)) if (Number.parseInt(f, 10) <= to) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
      tmpDirs.push(dir)
    }
    await migrateUp(c, { log: quiet, ...(dir ? { dir } : {}) })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet } as any) // any: the JS option bag is typed only from its destructure defaults
  } finally {
    await c.end().catch(() => {})
  }
  return name
}

interface TweakBarrier {
  seen: number
  released: Promise<unknown>
  releaseBoth: () => void
  onArrival?: (n: number) => void
  waitForArrival?: (n: number) => Promise<unknown>
}
let DB: string
let raw: pg.Client
let server: http.Server | undefined
let base: string
let gw: { url: string; close: () => Promise<void> } // any-shaped fake gateway (scripts/fake-gateway.mjs is untyped JS)
let proxy: http.Server
let tweakBarrier: TweakBarrier | null = null // { seen, released, releaseBoth }: parks tweak model calls until two arrived (or released)
let tweakFail = false // the next tweak model calls answer 500
const modelCalls: string[] = [] // chat completions that reached the gateway (the tweak must not make one when stale)

if (!SKIP) {
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
  const { startFakeGateway } = await import('../../../scripts/fake-gateway.mjs')
  gw = await startFakeGateway({ port: 0 })
  // a thin front for the fake gateway: the AI edit prompt ("… <section> novo:") gets a real
  // <section> back, everything else is forwarded untouched
  proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const buf = Buffer.concat(chunks)
      let tweak = false
      let isDoc = false
      try {
        const msgs = JSON.parse(buf.toString('utf8') || '{}').messages || []
        const last = [...msgs].reverse().find((m: { role?: string }) => m?.role === 'user')
        const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content || '')
        tweak = /JSON atual:|Documento atual \(JSON\)/.test(text)
        isDoc = /Documento atual \(JSON\)/.test(text)
      } catch {}
      if (tweak) {
        modelCalls.push('tweak')
        if (tweakBarrier) {
          tweakBarrier.seen++
          const seen = tweakBarrier.seen
          tweakBarrier.onArrival?.(seen)
          if (seen === 2) tweakBarrier.releaseBoth()
          await (tweakBarrier.waitForArrival ? tweakBarrier.waitForArrival(seen) : tweakBarrier.released)
        }
        if (tweakFail) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'boom' } }))
          return
        }
        const reply = isDoc ? { title: 'Doc', markdown: '# Tweaked' } : { title: 'Sheet', sheets: [{ ...SHEET_SPEC.sheets[0], name: 'Tweaked' }] }
        const body = JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(body)
        return
      }
      const up = http.request(gw!.url + req.url, { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode!, r.headers)
        r.pipe(res)
      })
      up.on('error', () => res.destroy())
      up.end(buf)
    })
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  env.DATABRICKS_HOST = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
}
const { app: expressApp } = await import('../../index.ts')
const { logger } = await import('../../log.ts')
if (!SKIP) {
  await new Promise<void>((resolve) => {
    server = expressApp.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

after(async () => {
  if (server) {
    await new Promise<void>((r) => {
      server!.close(() => r())
      server!.closeAllConnections()
    })
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()))
  await gw?.close()
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})


const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows

async function call(method: string, p: string, email: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers: { 'x-forwarded-email': email, ...headers } }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${p}`, init)
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json, text }
}

interface Kind {
  name: 'spreadsheet' | 'document'
  table: string
  api: string
  key: 'spreadsheet' | 'document'
  insert: (owner: string) => Promise<string>
  saveBody: (tag: string) => Record<string, unknown>
  stored: RegExp // what a saved body leaves in the row, by tag
}
const sessionFor = async (owner: string) => (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'sh4', 'm') RETURNING id`, [owner]))[0].id
const KINDS: Kind[] = [
  {
    name: 'spreadsheet',
    table: 'chat_spreadsheets',
    api: '/api/spreadsheets',
    key: 'spreadsheet',
    insert: async (owner) => String((await q(`INSERT INTO chat_spreadsheets (session_id, user_email, title, spec) VALUES ($1, $2, 'Sheet', $3::jsonb) RETURNING id`, [await sessionFor(owner), owner, JSON.stringify(SHEET_SPEC)]))[0].id),
    saveBody: (tag) => ({ title: 'Sheet', sheets: [{ ...SHEET_SPEC.sheets[0], name: tag }] }),
    stored: /./,
  },
  {
    name: 'document',
    table: 'chat_documents',
    api: '/api/documents',
    key: 'document',
    insert: async (owner) => String((await q(`INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'Doc', '# v1') RETURNING id`, [await sessionFor(owner), owner]))[0].id),
    saveBody: (tag) => ({ title: 'Doc', markdown: `# ${tag}` }),
    stored: /./,
  },
]
const row = async (k: Kind, id: string) => (await q(`SELECT revision, updated_by, tweak_claim, tweak_claim_until, ${k.name === 'document' ? 'markdown' : 'spec'} AS body FROM ${k.table} WHERE id = $1`, [id]))[0]

// ---- migration 0021 ---------------------------------------------------------------------------

test('0021: revision + lease on spreadsheets and documents, updated_by on the three tables; idempotent; down/up round trip', { skip: SKIP }, async () => {
  const upFile = path.join(MIGRATIONS, '0021_artifact_concurrency.up.sql')
  const downFile = path.join(MIGRATIONS, '0021_artifact_concurrency.down.sql')
  assert.ok(fs.existsSync(upFile) && fs.existsSync(downFile))
  const name = await scratch({ to: 18 })
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    await c.query(`SET search_path TO ai_prism, public`)
    const cols = async (names: string[]) =>
      (await c.query(`SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name IN ('chat_decks','chat_spreadsheets','chat_documents') AND column_name = ANY($1) ORDER BY 1, 2`, [names])).rows
    const ALL = ['revision', 'tweak_claim', 'tweak_claim_until', 'updated_by']
    const before = (await cols(ALL)).filter((r) => r.table_name !== 'chat_decks' || r.column_name !== 'revision' && !r.column_name.startsWith('tweak'))
    assert.equal(before.length, 0)
    const s = (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [A])).rows[0].id
    const ss = (await c.query(`INSERT INTO chat_spreadsheets (session_id, user_email, title) VALUES ($1, $2, 't') RETURNING id`, [s, A])).rows[0].id
    const up = fs.readFileSync(upFile, 'utf8')
    const down = fs.readFileSync(downFile, 'utf8')
    await c.query('BEGIN'); await c.query(up); await c.query(up); await c.query('COMMIT')
    const got = await cols(ALL)
    const has = (t: string, col: string) => got.find((r) => r.table_name === t && r.column_name === col)
    for (const t of ['chat_spreadsheets', 'chat_documents']) {
      assert.equal(has(t, 'revision')!.data_type, 'integer')
      assert.equal(has(t, 'revision')!.is_nullable, 'NO')
      assert.equal(has(t, 'tweak_claim')!.data_type, 'uuid')
      assert.equal(has(t, 'tweak_claim_until')!.data_type, 'timestamp with time zone')
    }
    for (const t of ['chat_decks', 'chat_spreadsheets', 'chat_documents']) {
      assert.equal(has(t, 'updated_by')!.data_type, 'text')
      assert.equal(has(t, 'updated_by')!.is_nullable, 'YES')
    }
    assert.equal((await c.query(`SELECT revision FROM chat_spreadsheets WHERE id = $1`, [ss])).rows[0].revision, 1, 'existing rows read as revision 1')
    await c.query('BEGIN'); await c.query(down); await c.query(down); await c.query('COMMIT')
    const afterDown = await cols(ALL)
    assert.equal(afterDown.filter((r) => r.table_name !== 'chat_decks').length, 0, 'down drops every new column')
    assert.ok(afterDown.some((r) => r.table_name === 'chat_decks' && r.column_name === 'revision'), '0014 columns on decks stay')
    assert.ok(!afterDown.some((r) => r.table_name === 'chat_decks' && r.column_name === 'updated_by'))
    const { migrateDown, migrateUp, loadMigrations } = await import('../../db/migrate.ts')
    assert.ok(loadMigrations(MIGRATIONS).map((m) => m.version).includes(21))
    assert.ok((await migrateUp(c, { log: quiet })).applied.includes(21))
    assert.ok((await migrateDown(c, { to: 18, log: quiet } as any)).reverted.includes(21))
    assert.ok((await migrateUp(c, { log: quiet })).applied.includes(21))
  } finally {
    await c.end().catch(() => {})
  }
})

for (const k of KINDS) {
  const CONFLICT = `${k.name}_conflict`
  const BUSY = `${k.name}_busy`

  test(`${k.name}: GET carries the revision; a save with the current revision (If-Match or baseRevision) succeeds, increments it and records updated_by`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    const g = await call('GET', `${k.api}/${id}`, A)
    assert.equal(g.body[k.key].revision, 1)
    const s1 = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('one'), baseRevision: 1 })
    assert.equal(s1.status, 200)
    assert.equal(s1.body[k.key].revision, 2)
    const s2 = await call('PATCH', `${k.api}/${id}`, A, k.saveBody('two'), { 'If-Match': '"2"' })
    assert.equal(s2.status, 200)
    assert.equal(s2.body[k.key].revision, 3)
    const r = await row(k, id)
    assert.equal(r.revision, 3)
    assert.equal(r.updated_by, A, 'updated_by = caller on every write')
  })

  test(`${k.name}: two saves from the same base: the second is 409 ${CONFLICT} with the current artifact; nothing is lost`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    assert.equal((await call('PATCH', `${k.api}/${id}`, A, k.saveBody('first'), { 'If-Match': '1' })).status, 200)
    const late = await call('PATCH', `${k.api}/${id}`, A, k.saveBody('second'), { 'If-Match': '1' })
    assert.equal(late.status, 409)
    assert.equal(late.body.code, CONFLICT)
    assert.equal(late.body.revision, 2)
    assert.match(JSON.stringify(late.body[k.key]), /first/)
    assert.match(JSON.stringify((await row(k, id)).body), /first/)
    assert.ok(!JSON.stringify((await row(k, id)).body).includes('second'))
  })

  test(`${k.name}: two truly concurrent saves from the same base: exactly one wins`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    const rs = await Promise.all([call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('x'), baseRevision: 1 }), call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('y'), baseRevision: 1 })])
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409])
    assert.equal((await row(k, id)).revision, 2)
  })

  test(`${k.name}: no base revision (an old open tab) is accepted and still increments; a malformed one is 400`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    assert.equal((await call('PATCH', `${k.api}/${id}`, A, k.saveBody('old'))).status, 200)
    assert.equal((await row(k, id)).revision, 2)
    const bad = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('bad'), baseRevision: 'abc' })
    assert.equal(bad.status, 400)
    assert.equal((await row(k, id)).revision, 2)
  })

  test(`${k.name}: a stranger gets 404 and no content, even with the right revision; the owner's row is untouched`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    const r = await call('PATCH', `${k.api}/${id}`, B, { ...k.saveBody('hack'), baseRevision: 1 })
    assert.equal(r.status, 404)
    assert.ok(!r.text.includes('Sheet') && !r.text.includes('# v1'))
    const t = await call('POST', `${k.api}/${id}/tweak`, B, { instruction: 'x', preview: false, baseRevision: 1 })
    assert.equal(t.status, 404)
    const after = await row(k, id)
    assert.equal(after.revision, 1)
    assert.equal(after.updated_by, null)
  })

  test(`${k.name} AI edit: a stale base conflicts before the model is called (preview or not) and writes nothing`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    assert.equal((await call('PATCH', `${k.api}/${id}`, A, k.saveBody('other-tab'), { 'If-Match': '1' })).status, 200)
    const before = modelCalls.length
    for (const preview of [true, false]) {
      const r = await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview, baseRevision: 1 })
      assert.equal(r.status, 409, `preview=${preview}`)
      assert.equal(r.body.code, CONFLICT)
      assert.equal(r.body.revision, 2)
    }
    assert.equal(modelCalls.length, before, 'no model call was spent')
    assert.equal((await row(k, id)).revision, 2)
  })

  test(`${k.name} AI edit: a current base writes, advances the revision, records updated_by; preview writes nothing`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    const pv = await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: true, baseRevision: 1 })
    assert.equal(pv.status, 200)
    assert.equal((await row(k, id)).revision, 1)
    assert.equal((await row(k, id)).updated_by, null)
    const w = await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false }, { 'If-Match': '1' })
    assert.equal(w.status, 200)
    assert.equal(w.body[k.key].revision, 2)
    const r = await row(k, id)
    assert.equal(r.revision, 2)
    assert.equal(r.updated_by, A)
    assert.match(JSON.stringify(r.body), /Tweaked/)
    assert.equal(r.tweak_claim, null, 'the write cleared the lease')
    assert.equal((await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false, baseRevision: 1 })).status, 409)
  })

  test(`${k.name} AI edit: two simultaneous tweaks from the same base make exactly ONE model call; the loser is 409 ${BUSY} before any spend`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    const before = modelCalls.length
    let releaseModels!: () => void
    let releaseBoth!: () => void
    const released = new Promise<void>((r) => (releaseModels = r))
    const bothModels = new Promise<void>((r) => (releaseBoth = r))
    tweakBarrier = { seen: 0, released, releaseBoth }
    const body = { instruction: 'x', preview: false, baseRevision: 1 }
    const requests = [call('POST', `${k.api}/${id}/tweak`, A, body), call('POST', `${k.api}/${id}/tweak`, A, body)]
    try {
      const first = (await Promise.race([...requests.map((r) => r.then((result) => ({ result }))), bothModels.then(() => ({ bothModels: true }))])) as { bothModels?: boolean; result: Awaited<ReturnType<typeof call>> }
      assert.ok(!first.bothModels, 'both requests reached the model before one claimed the artifact')
      assert.equal(first.result.status, 409)
      assert.equal(first.result.body.code, BUSY)
      releaseModels()
      const [x, y] = await Promise.all(requests)
      assert.deepEqual([x!.status, y!.status].sort(), [200, 409])
    } finally {
      releaseModels()
      tweakBarrier = null
    }
    assert.equal(modelCalls.length - before, 1, 'operations counted: one model call for two requests')
  })

  test(`${k.name} AI edit: a held lease is ${BUSY} with no model call; once it expires the next edit goes through; the lease is 120 s`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    await q(`UPDATE ${k.table} SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '60 seconds' WHERE id = $1`, [id])
    const before = modelCalls.length
    const busy = await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false })
    assert.equal(busy.status, 409)
    assert.equal(busy.body.code, BUSY)
    assert.equal(modelCalls.length, before)
    await q(`UPDATE ${k.table} SET tweak_claim_until = now() - interval '1 second' WHERE id = $1`, [id])
    const ok = await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false })
    assert.equal(ok.status, 200)
    const { SPREADSHEET_TWEAK_LEASE_SECONDS } = await import('../../db/spreadsheets.ts')
    const { DOCUMENT_TWEAK_LEASE_SECONDS } = await import('../../db/documents.ts')
    assert.equal(k.name === 'document' ? DOCUMENT_TWEAK_LEASE_SECONDS : SPREADSHEET_TWEAK_LEASE_SECONDS, 120)
  })

  test(`${k.name} AI edit: the claim is released when the model fails, so the next edit is not blocked`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    tweakFail = true
    try {
      const f = await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false })
      assert.ok(f.status >= 400)
    } finally {
      tweakFail = false
    }
    assert.equal((await row(k, id)).tweak_claim, null)
    assert.equal((await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false })).status, 200)
  })

  test(`${k.name} AI edit: a manual save that lands while the model works is refused 409 ${BUSY} {phase, retryAfterMs} with no content; the edit then wins and releases its lease (versioning-v2)`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    let release!: () => void
    let arrived!: () => void
    const released = new Promise<void>((r) => (release = r))
    const at = new Promise<void>((r) => (arrived = r))
    tweakBarrier = { seen: 0, released, releaseBoth: () => {}, onArrival: () => arrived() }
    try {
      const tw = call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: false, baseRevision: 1 })
      await at
      const save = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('landed'), baseRevision: 1 })
      assert.equal(save.status, 409, save.text)
      assert.equal(save.body.code, BUSY)
      assert.equal(save.body.phase, 'generating')
      assert.ok(Number.isInteger(save.body.retryAfterMs) && save.body.retryAfterMs > 0 && save.body.retryAfterMs <= 120_000)
      assert.deepEqual(Object.keys(save.body).sort(), ['code', 'error', 'message', 'phase', 'retryAfterMs'], 'no content in the body')
      assert.ok(!save.text.includes('landed'))
      release()
      const r = await tw
      assert.equal(r.status, 200, r.text)
    } finally {
      release()
      tweakBarrier = null
    }
    const after = await row(k, id)
    assert.ok(!JSON.stringify(after.body).includes('landed'), 'the refused save wrote nothing')
    assert.equal(after.tweak_claim, null)
    assert.equal(after.revision, 2)
  })

  test(`${k.name} AI edit: a PREVIEW holds the lease for the whole call (a 120 s lease, phase generating), blocks a save and a second preview, then gives it back and writes nothing (versioning-v2)`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    let release!: () => void
    let arrived!: () => void
    const released = new Promise<void>((r) => (release = r))
    const at = new Promise<void>((r) => (arrived = r))
    tweakBarrier = { seen: 0, released, releaseBoth: () => {}, onArrival: () => arrived() }
    try {
      const tw = call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: true, baseRevision: 1 })
      await at
      const held = (await q(`SELECT tweak_claim, version_phase, tweak_claim_until > now() + interval '100 seconds' AS long FROM ${k.table} WHERE id = $1`, [id]))[0]
      assert.ok(held.tweak_claim)
      assert.equal(held.version_phase, 'generating')
      assert.equal(held.long, true)
      assert.equal((await call('PATCH', `${k.api}/${id}`, A, k.saveBody('other-tab'), { 'If-Match': '1' })).body.code, BUSY)
      const before = modelCalls.length
      assert.equal((await call('POST', `${k.api}/${id}/tweak`, A, { instruction: 'x', preview: true, baseRevision: 1 })).body.code, BUSY)
      assert.equal(modelCalls.length, before, 'busy before any model spend')
      release()
      const r = await tw
      assert.equal(r.status, 200, r.text)
      assert.equal(r.body.preview, true)
    } finally {
      release()
      tweakBarrier = null
    }
    const after = await row(k, id)
    assert.equal(after.tweak_claim, null)
    assert.equal(after.tweak_claim_until, null)
    assert.equal(after.revision, 1)
    assert.equal((await q(`SELECT count(*)::int AS n FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2`, [k.name, id]))[0].n, 1, 'a preview creates no version')
  })

  test(`${k.name}: a manual PATCH under a live lease is 409 ${BUSY} {phase, retryAfterMs}, never 500, with no content; a lapsed lease blocks nobody`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    await q(`UPDATE ${k.table} SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '90 seconds', version_phase = 'reviewing' WHERE id = $1`, [id])
    const blocked = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('secret-edit'), baseRevision: 1 })
    assert.equal(blocked.status, 409, blocked.text)
    assert.equal(blocked.body.code, BUSY)
    assert.equal(blocked.body.phase, 'reviewing')
    assert.ok(blocked.body.retryAfterMs > 60_000 && blocked.body.retryAfterMs <= 90_000, String(blocked.body.retryAfterMs))
    assert.ok(!blocked.text.includes('secret-edit'))
    const noBase = await call('PATCH', `${k.api}/${id}`, A, k.saveBody('secret-edit'))
    assert.equal(noBase.status, 409)
    assert.equal(noBase.body.code, BUSY)
    const commit = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('secret-edit'), commit: true, baseRevision: 1 })
    assert.equal(commit.status, 409, 'a committing save is refused too')
    assert.equal((await row(k, id)).revision, 1, 'nothing written')
    await q(`UPDATE ${k.table} SET tweak_claim_until = now() - interval '1 second' WHERE id = $1`, [id])
    assert.equal((await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('after-lapse'), baseRevision: 1 })).status, 200)
  })

  test(`${k.name}: autosave (no commit) writes no version and marks the draft; commit: true writes vN+1 (studio_save, or studio_ai); a bad source is studio_save`, { skip: SKIP }, async () => {
    const id = await k.insert(A)
    const vs = async () => (await q(`SELECT version_no, source FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2 ORDER BY version_no`, [k.name, id])).map((r) => [r.version_no, r.source])
    const head = async () => (await q(`SELECT version_no, head_dirty FROM ${k.table} WHERE id = $1`, [id]))[0]
    assert.deepEqual(await vs(), [[1, 'chat_create']])
    const auto = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('auto'), baseRevision: 1 })
    assert.equal(auto.status, 200)
    assert.deepEqual(await vs(), [[1, 'chat_create']], 'autosave wrote no version')
    assert.deepEqual(await head(), { version_no: 1, head_dirty: true })
    const c1 = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('saved'), commit: true, baseRevision: 2 })
    assert.equal(c1.status, 200)
    assert.deepEqual(await vs(), [[1, 'chat_create'], [2, 'studio_save']])
    assert.deepEqual(await head(), { version_no: 2, head_dirty: false }, 'a bump clears the draft')
    const c2 = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('accepted'), commit: true, source: 'studio_ai', baseRevision: 3 })
    assert.equal(c2.status, 200)
    const c3 = await call('PATCH', `${k.api}/${id}`, A, { ...k.saveBody('forged'), commit: true, source: 'chat_create', baseRevision: 4 })
    assert.equal(c3.status, 200)
    assert.deepEqual(await vs(), [[1, 'chat_create'], [2, 'studio_save'], [3, 'studio_ai'], [4, 'studio_save']], 'only studio_save and studio_ai are accepted from a client')
  })

  test(`${k.name}: a legacy row (version_no 0) autosaved yields v1 legacy plus a draft; committed it yields v1 legacy plus v2 (delta d)`, { skip: SKIP }, async () => {
    const legacy = async () => {
      const id = await k.insert(A)
      await q(`ALTER TABLE ${k.table} DISABLE TRIGGER USER`)
      try {
        await q(`DELETE FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2`, [k.name, id])
        await q(`UPDATE ${k.table} SET version_no = 0 WHERE id = $1`, [id])
      } finally {
        await q(`ALTER TABLE ${k.table} ENABLE TRIGGER USER`)
      }
      return id
    }
    const vs = async (id: string) => (await q(`SELECT version_no, source FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2 ORDER BY version_no`, [k.name, id])).map((r) => [r.version_no, r.source])
    const a = await legacy()
    assert.equal((await call('PATCH', `${k.api}/${a}`, A, { ...k.saveBody('auto'), baseRevision: 1 })).status, 200)
    assert.deepEqual(await vs(a), [[1, 'legacy']])
    assert.deepEqual((await q(`SELECT version_no, head_dirty FROM ${k.table} WHERE id = $1`, [a]))[0], { version_no: 1, head_dirty: true })
    const b = await legacy()
    assert.equal((await call('PATCH', `${k.api}/${b}`, A, { ...k.saveBody('saved'), commit: true, baseRevision: 1 })).status, 200)
    assert.deepEqual(await vs(b), [[1, 'legacy'], [2, 'studio_save']])
  })
}

test('updated_by: a deck save records the caller too', { skip: SKIP }, async () => {
  const s = await sessionFor(A)
  const id = String((await q(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'Deck', '["<section><h2>v</h2></section>"]'::jsonb, '{"format":"html"}'::jsonb) RETURNING id`, [s, A]))[0].id)
  assert.equal((await call('PATCH', `/api/decks/${id}`, A, { title: 'Deck', slides: ['<section class="slide"><h2>n</h2></section>'] }, { 'If-Match': '1' })).status, 200)
  assert.equal((await q(`SELECT updated_by FROM chat_decks WHERE id = $1`, [id]))[0].updated_by, A)
})

// ---- IDOR at the db layer: another user's ids never claim, write or release ------------------

test('IDOR: with another user\'s ids, claim and update match no row and release clears nothing', { skip: SKIP }, async () => {
  const db = { ...(await import('../../db/documents.ts')), ...(await import('../../db/spreadsheets.ts')) }
  const pairs = [
    { k: KINDS[0]!, claim: db.claimSpreadsheetTweak, release: db.releaseSpreadsheetTweak, update: (u: string, id: string, rev: number | null, c: string | null) => db.updateSpreadsheet(u, 'tok', id, 'x', SHEET_SPEC, rev, c) },
    { k: KINDS[1]!, claim: db.claimDocumentTweak, release: db.releaseDocumentTweak, update: (u: string, id: string, rev: number | null, c: string | null) => db.updateDocument(u, 'tok', id, 'x', '# x', rev, c) },
  ]
  for (const { k, claim, release, update } of pairs) {
    const id = await k.insert(A)
    assert.equal(await claim(B, 'tok', id, null), null, `${k.name}: B cannot take A's lease`)
    assert.equal(await claim(B, 'tok', id, 1), null)
    assert.equal(await update(B, id, null, null), null, `${k.name}: B cannot write A's row`)
    const mine = await claim(A, 'tok', id, 1)
    assert.ok(mine, `${k.name}: the owner can`)
    await release(B, 'tok', id, mine!.claim)
    assert.ok((await row(k, id)).tweak_claim, `${k.name}: B's release left A's lease alone`)
    const after = await row(k, id)
    assert.equal(after.revision, 1)
    assert.equal(after.updated_by, null)
  }
})
