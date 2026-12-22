// A stored v1 chart block survives a read untouched (the server never rewrites it: the client upgrades it on render). Real Postgres
// (own PG17 + pgvector), the production write/read path (addMessage / listMessages / getMessageBlocks).
//
//   PGPORT=<port> node --test server/storedV1Charts.pg.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false, connectionTimeoutMillis: 2000 })
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed in this Postgres'
  } catch (e: Loose) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const db = { ...(await import('./db/lifecycle.ts')), ...(await import('./db/messages.ts')), ...(await import('./db/sessions.ts')) }

const OWNER = `v1chart-${randomUUID().slice(0, 8)}@test.invalid`
const stored: Loose[] = JSON.parse(readFileSync(new URL('../tests/fixtures/storedV1ChartMessages.json', import.meta.url), 'utf8'))
let session = ''

before(async () => {
  if (SKIP) return
  await db.ensureSchema(OWNER, 'x')
})
after(async () => {
  if (SKIP) return
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    await c.query(`DELETE FROM chat_sessions WHERE user_email = $1`, [OWNER])
  } finally {
    await c.end().catch(() => {})
  }
})

test('the 8 stored v1 chart messages read back with their blocks intact (the write only adds the chartId)', { skip: SKIP }, async () => {
  session = String(await db.createSession(OWNER, 'x', 'v1 charts', 'm1'))
  const ids: Record<string, string> = {}
  for (const m of stored) {
    ids[m.kind] = String(((await db.addMessage(OWNER, 'x', { sessionId: session, role: 'assistant', content: m.content, model: 'm1', blocks: m.blocks })) as Loose).id)
  }
  const read = (await db.listMessages(OWNER, 'x', session)) as Loose[]
  assert.equal(read.length, stored.length)
  for (const m of stored) {
    const row = read.find((r) => r.content === m.content)
    assert.ok(row, `${m.kind} is listed`)
    assert.deepEqual(row.blocks, [{ ...m.blocks[0], chartId: `c:${row.id}:0` }], `${m.kind} block unchanged by the read, bar the stamped chartId`)
    assert.equal(row.blocks[0].v, undefined, 'still a v1 block: the client upgrades it, the server does not')
  }
  const one = (await db.getMessageBlocks(OWNER, 'x', ids.bar)) as Loose[]
  assert.deepEqual(one, [{ ...stored.find((m) => m.kind === 'bar').blocks[0], chartId: `c:${ids.bar}:0` }])
})
