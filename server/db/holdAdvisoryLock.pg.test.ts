// holdAdvisoryLock (sched-g-t2 QA r1): the lock that serializes a single-use refresh across replicas, held on a connection of its own and never inside a callback
// the pool may re-run.  PGPORT=<port> node --test server/db/holdAdvisoryLock.pg.test.ts      (skipped without a local Postgres)
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'

const env = process.env
env.PGHOST ||= '127.0.0.1'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE ||= '1'
delete env.DATABRICKS_CLIENT_ID // the service-principal pool would route the connection through another identity
delete env.DATABRICKS_CLIENT_SECRET

const conn = { host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false, connectionTimeoutMillis: 2000 }
const skip = await (async () => {
  if (!['127.0.0.1', 'localhost', '::1'].includes(env.PGHOST!)) return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(conn)
  try {
    await c.connect()
    return false as const
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code})`
  } finally {
    await c.end().catch(() => {})
  }
})()
const P = skip ? null! : await import('./pool.ts')
const raw = new pg.Client(conn)
if (!skip) await raw.connect()
after(async () => {
  await raw.end().catch(() => {})
})
const key = () => `hal-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
const advisory = async () => (await raw.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`)).rows[0].n as number
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('a second holder of the same key waits until the first releases; another key does not wait', { skip }, async () => {
  const k = key()
  const release1 = await P.holdAdvisoryLock('a@test.invalid', k)
  let second = false
  const p2 = P.holdAdvisoryLock('b@test.invalid', k).then((r: () => Promise<void>) => ((second = true), r))
  const other = await P.holdAdvisoryLock('a@test.invalid', key())
  await other()
  await sleep(300)
  assert.equal(second, false, 'blocked while the first holds it')
  await release1()
  const release2 = await p2
  assert.equal(second, true)
  await release2()
})

test('release frees the lock: nothing advisory is left on the connection the pool keeps', { skip }, async () => {
  const before = await advisory()
  const release = await P.holdAdvisoryLock('a@test.invalid', key())
  assert.equal(await advisory(), before + 1)
  await release()
  assert.equal(await advisory(), before)
})
