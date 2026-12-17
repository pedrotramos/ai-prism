// holdScheduleGrantLock (sched-g-t2 QA r1): the lock that serializes a single-use refresh across replicas, held on a connection of its own and never inside a callback
// the pool may re-run.  PGPORT=<port> node --test server/db/holdScheduleGrantLock.pg.test.ts      (skipped without a local Postgres)
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { scheduleGrantLockName } from '../lockKeys.ts'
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
const owner = () => `hal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}@test.invalid`
const onKey = (granted: boolean) => `SELECT count(*)::int AS n FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted = ${granted} AND l.objsubid = 1
  AND l.classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid AND l.objid = (hashtextextended($1, 0) & 4294967295)::oid`
/** locks on ONE owner's key: another test file running in parallel does not count */
const advisory = async (owner: string) => (await raw.query(onKey(true), [scheduleGrantLockName(owner)])).rows[0].n as number
async function poll(condition: () => Promise<boolean> | boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
const waiting = async (owner: string) => (await raw.query(onKey(false), [scheduleGrantLockName(owner)])).rows[0].n as number
const holderPid = async (owner: string) =>
  (
    await raw.query(
      `SELECT a.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
          AND l.classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid AND l.objid = (hashtextextended($1, 0) & 4294967295)::oid`,
      [scheduleGrantLockName(owner)]
    )
  ).rows[0]?.pid as number | undefined

test('a second holder of the same key waits until the first releases; another key does not wait', { skip }, async () => {
  const k = owner()
  const release1 = await P.holdScheduleGrantLock(k)
  let second = false
  const p2 = P.holdScheduleGrantLock(k).then((r: () => Promise<void>) => ((second = true), r))
  const other = await P.holdScheduleGrantLock(owner())
  await other()
  await poll(async () => (await waiting(k)) === 1, 'the second holder to queue on the lock') // observed, not slept
  assert.equal(second, false, 'blocked while the first holds it')
  await release1()
  const release2 = await p2
  assert.equal(second, true)
  await release2()
})

test('release frees the lock: nothing advisory is left on the connection the pool keeps', { skip }, async () => {
  const k = owner()
  const release = await P.holdScheduleGrantLock(k)
  assert.equal(await advisory(k), 1)
  await release()
  assert.equal(await advisory(k), 0)
})

test('a lost lock connection: no uncaught error, the lease signal aborts, the key is free for the next holder', { skip }, async () => {
  const uncaught: unknown[] = []
  const capture = (e: unknown) => uncaught.push(e)
  process.on('uncaughtException', capture)
  try {
    const k = owner()
    const lease = await P.holdScheduleGrantLock(k)
    assert.equal(lease.signal.aborted, false)
    const pid = await holderPid(k)
    assert.ok(pid, 'the lock is held by a backend')
    await raw.query('SELECT pg_terminate_backend($1)', [pid])
    await poll(() => lease.signal.aborted, 'the lease to report its loss')
    const next = await P.holdScheduleGrantLock(k) // the database freed it
    assert.equal(next.signal.aborted, false)
    await next()
    await lease() // releasing a lost lease is harmless
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(uncaught, [], 'the connection error is handled, not thrown as an uncaught exception')
  } finally {
    process.off('uncaughtException', capture)
  }
})

test('the callback lock is never waited for: a second holder is refused with lock_busy, the mint lock of the same owner is a different key, release frees it', { skip }, async () => {
  const k = owner()
  const first = await P.holdScheduleGrantLock(k, { callback: true })
  await assert.rejects(P.holdScheduleGrantLock(k, { callback: true }), (e: { code?: string }) => e.code === 'lock_busy')
  const mint = await P.holdScheduleGrantLock(k) // a refresh in flight never refuses a callback, and a callback never delays a refresh
  await mint()
  await first()
  const again = await P.holdScheduleGrantLock(k, { callback: true })
  await again()
})
