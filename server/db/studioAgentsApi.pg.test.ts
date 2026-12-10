// agents-t4: the persistence behind the Studio routes (server/db/studioAgentsApi.ts) on a real Postgres, as the non-owner app role under
// FORCE/ENABLE RLS, with the identity set the way withTx sets it. Proves what the route fake cannot: a stranger reaches nothing through any
// store method, each rank sees what it should, the runnable version of a run-only user follows the member / broad rules, runs and
// notifications are private, and the admin queue works through the definer function. Skipped without a local Postgres with pgvector.
//
//   node --test server/db/studioAgentsApi.pg.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { createAdminShareStore, createNotificationStore, createStudioStore } from './studioAgentsApi.ts'
import type { Who } from './studioAgentsApi.ts'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'

const env = process.env
env.PGHOST ||= '127.0.0.1'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const createdDbs: string[] = []
const createdRoles: string[] = []
let seq = 0
const opts = (database: string, user: string = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code || (e as Error).message})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false

async function admin(sql: string, database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
async function role(kind: string, extra = '') {
  const name = `sap_${kind}_${stamp}_${++seq}`
  await admin(`CREATE ROLE ${name} LOGIN PASSWORD '${env.PGPASSWORD}' ${extra}`)
  createdRoles.push(name)
  return name
}
async function as<T>(database: string, user: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(opts(database, user))
  await c.connect()
  try {
    await c.query(`SET search_path TO ai_prism, public`)
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

after(async () => {
  if (SKIP) return
  for (const db of createdDbs) {
    await admin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`).catch(() => {})
    await admin(`DROP DATABASE IF EXISTS ${db}`).catch(() => {})
  }
  for (const r of createdRoles.reverse()) await admin(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
})

async function deployment() {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `sap_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `sap_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp }
}
type Dep = Awaited<ReturnType<typeof deployment>>

const GROUPS: Record<string, string[]> = { 'bob@test.invalid': ['users'], 'grp@test.invalid': ['analysts'] }
const ANA: Who = { email: 'ana@test.invalid', token: 't' }
const EDI: Who = { email: 'edi@test.invalid', token: 't' }
const USR: Who = { email: 'usr@test.invalid', token: 't' }
const BOB: Who = { email: 'bob@test.invalid', token: 't' } // workspace user: only a broad approval reaches him
const GRP: Who = { email: 'grp@test.invalid', token: 't' } // member through the group 'analysts'
const STR: Who = { email: 'str@test.invalid', token: 't' }
const ADM: Who = { email: 'adm@test.invalid', token: 't' }

// the same transaction identity withTx sets: app.user_email, app.is_admin, app.user_groups
function storesOf(d: Dep) {
  const tx = (who: Who, fn: (c: any) => Promise<any>, o: { admin?: boolean } = {}) =>
    as(d.db, d.sp, async (c) => {
      await c.query('BEGIN')
      try {
        await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', $3, true)`, [who.email, o.admin ? 'on' : 'off', JSON.stringify(GROUPS[who.email] ?? [])])
        const r = await fn(c)
        await c.query('COMMIT')
        return r
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {})
        throw e
      }
    })
  return { studio: createStudioStore(tx), adminShares: createAdminShareStore(tx), notes: createNotificationStore(tx) }
}
const G1 = { nodes: [{ id: 't', type: 'trigger_manual', config: {} }, { id: 'o', type: 'output_reply', config: { template: '1' } }], edges: [{ source: 't', target: 'o' }] }
const G2 = { nodes: [{ id: 't', type: 'trigger_manual', config: {} }, { id: 'o', type: 'output_reply', config: { template: '2' } }], edges: [{ source: 't', target: 'o' }] }
const ok = () => [] as { code: string; path: string }[]

async function seeded(s: ReturnType<typeof storesOf>['studio']) {
  const a = (await s.create(ANA, { name: 'Weekly', description: 'd' })) as { id: number; revision: number }
  await s.replaceMembers(ANA, a.id, [
    { kind: 'user', principal: EDI.email, role: 'editor' },
    { kind: 'user', principal: USR.email, role: 'user' },
    { kind: 'group', principal: 'analysts', role: 'user' },
  ])
  const saved = (await s.putGraph(ANA, a.id, G1, 0)) as { version: number }
  const pub = (await s.publish(ANA, a.id, { version: saved.version, validate: ok })) as { version: number; graphHash: string }
  return { id: a.id, pub }
}

test('rank: owner 3, editor 2, user and group member 1, stranger and workspace user 0; list and get follow it; a stranger reaches nothing through any method', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const { id } = await seeded(s)
  const rank = async (w: Who) => (await s.get(w, id))?.rank ?? 0
  assert.deepEqual([await rank(ANA), await rank(EDI), await rank(USR), await rank(GRP), await rank(BOB), await rank(STR)], [3, 2, 1, 1, 0, 0])
  assert.deepEqual((await s.list(ANA)).map((x) => [x.agent.id, x.rank]), [[id, 3]])
  assert.deepEqual((await s.list(GRP)).map((x) => [x.agent.id, x.rank]), [[id, 1]])
  for (const w of [STR, BOB]) {
    assert.deepEqual(await s.list(w), [])
    assert.equal(await s.get(w, id), null)
    assert.equal(await s.patch(w, id, { name: 'hax', revision: 99 }), null)
    assert.equal(await s.putGraph(w, id, G2, 99), null)
    assert.deepEqual(await s.versions(w, id), [])
    assert.equal(await s.version(w, id, 1), null)
    assert.equal(await s.publish(w, id, { version: 1, validate: ok }), null)
    assert.equal(await s.duplicate(w, id), null)
    assert.equal(await s.runnable(w, id), null)
    assert.equal(await s.replaceMembers(w, id, []), null)
    assert.equal(await s.remove(w, id), false)
    assert.equal(await s.listBroad(w, id), null)
    assert.equal(await s.requestBroad(w, id, { version: 1, scope: 'workspace' }), null)
  }
  assert.equal((await s.get(ANA, id))!.agent.name, 'Weekly', 'nothing a stranger tried changed it')
  assert.deepEqual((await s.members(ANA, id)).map((m) => m.principal).sort(), ['analysts', EDI.email, USR.email].sort())
})

test('writes: editor edits (CAS on revision) but not members, share or delete; a user changes nothing; the owner limit is 25', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const { id } = await seeded(s)
  const cur = (await s.get(ANA, id))!.agent
  assert.equal(await s.patch(EDI, id, { name: 'by editor', revision: cur.revision - 1 }), 'conflict')
  assert.equal(((await s.patch(EDI, id, { name: 'by editor', revision: cur.revision })) as { name: string }).name, 'by editor')
  assert.equal(await s.patch(USR, id, { name: 'hax', revision: 99 }), null)
  assert.equal(await s.putGraph(USR, id, G2, 99), null)
  assert.equal(await s.putGraph(EDI, id, G2, 0), 'conflict', 'the editor holds a stale base: v1 exists')
  assert.equal(((await s.putGraph(EDI, id, G2, 1)) as { version: number }).version, 2, 'an editor saves the next version')
  assert.equal((await s.version(ANA, id, 2))!.createdBy, EDI.email)
  assert.equal(await s.replaceMembers(EDI, id, []), null, 'an editor cannot change members')
  assert.equal(await s.remove(EDI, id), false)
  assert.equal(await s.requestBroad(EDI, id, { version: 1, scope: 'workspace' }), null)
  assert.equal(await s.remove(ANA, id), true)
  for (let i = 0; i < 25; i++) assert.ok(typeof ((await s.create(STR, { name: `a${i}` })) as { id: number }).id === 'number')
  assert.equal(await s.create(STR, { name: 'one more' }), 'limit')
  assert.ok(typeof ((await s.create(BOB, { name: 'mine' })) as { id: number }).id === 'number', 'the limit is per owner')
})

test('owner limit remains 25 for concurrent creates', { skip: SKIP }, async () => {
  const d = await deployment()
  const base = storesOf(d).studio
  for (let i = 0; i < 24; i++) await base.create(STR, { name: `existing${i}` })

  let countReads = 0
  let release!: () => void
  const bothCountReads = new Promise<void>((resolve) => { release = resolve })
  const tx = async (who: Who, fn: (c: any) => Promise<any>, o: { admin?: boolean } = {}) =>
    as(d.db, d.sp, async (c) => {
      await c.query('BEGIN')
      try {
        await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', $3, true)`, [who.email, o.admin ? 'on' : 'off', JSON.stringify(GROUPS[who.email] ?? [])])
        const gated = {
          query: async (sql: string, params?: unknown[]) => {
            const result = await c.query(sql, params as any)
            if (sql.includes('SELECT count(*)') && sql.includes('FROM studio_agents')) {
              countReads++
              if (countReads === 2) release()
              // serialised creates never reach a second count while the first waits: bound the wait so the first can finish
              await Promise.race([bothCountReads, new Promise((r) => setTimeout(r, 400))])
            }
            return result
          },
        }
        const result = await fn(gated as any)
        await c.query('COMMIT')
        return result
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {})
        throw error
      }
    })
  const concurrent = createStudioStore(tx as any)
  const results = await Promise.all([
    concurrent.create(STR, { name: 'racing-one' }),
    concurrent.create(STR, { name: 'racing-two' }),
  ])

  const limitCount = results.filter((result) => result === 'limit').length
  const ownerCount = Number((await admin(`SELECT count(*) AS n FROM ai_prism.studio_agents WHERE owner_email = '${STR.email}'`, d.db)).rows[0].n)
  assert.deepEqual({ limitCount, ownerCount }, { limitCount: 1, ownerCount: 25 })
})

test('save inserts the next immutable version by CAS on the latest version (the draft follows, the revision does not move); publish pins an existing version and validates it inside the transaction; versions are readable by owner and editor only', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const a = (await s.create(ANA, { name: 'P' })) as { id: number; revision: number }
  assert.equal(await s.publish(ANA, a.id, { version: 1, validate: ok }), null, 'nothing saved yet: no version to pin')
  const v1 = (await s.putGraph(ANA, a.id, G1, 0)) as { version: number; graphHash: string }
  assert.equal(v1.version, 1)
  assert.match(v1.graphHash, /^[0-9a-f]{64}$/)
  assert.equal(await s.putGraph(ANA, a.id, G2, 0), 'conflict', 'a stale base writes nothing')
  assert.deepEqual(await s.putGraph(ANA, a.id, G1, 1), v1, 'saving what the latest version already is makes no new one')
  const v2 = (await s.putGraph(ANA, a.id, G2, 1)) as { version: number }
  assert.equal(v2.version, 2)
  const cur = (await s.get(ANA, a.id))!.agent
  assert.deepEqual(cur.draftGraph, G2, 'the draft is the latest saved graph')
  assert.equal(cur.revision, a.revision, 'a graph save does not touch the metadata revision')
  assert.equal(cur.publishedVersion, null, 'a save never publishes')
  assert.deepEqual((await s.versions(ANA, a.id)).map((v) => v.version), [1, 2])
  assert.deepEqual((await s.version(ANA, a.id, 1))!.graph, G1)
  // publish: invalid freezes nothing and pins nothing; a good one pins; an older one can be pinned again; no version is made
  const bad = await s.publish(ANA, a.id, { version: 2, validate: () => [{ code: 'output_missing', path: 'nodes' }] })
  assert.deepEqual(bad, { invalid: [{ code: 'output_missing', path: 'nodes' }] })
  assert.equal((await s.get(ANA, a.id))!.agent.publishedVersion, null)
  assert.equal(((await s.publish(ANA, a.id, { version: 2, validate: ok })) as { version: number }).version, 2)
  assert.equal(((await s.publish(ANA, a.id, { version: 1, validate: ok })) as { version: number }).version, 1)
  assert.equal(await s.publish(ANA, a.id, { version: 7, validate: ok }), null)
  assert.equal((await s.versions(ANA, a.id)).length, 2)
})

test('runnable: a run-only member gets the published version, never the draft; the owner and editor get the published one and the draft; a stranger null', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const { id, pub } = await seeded(s)
  const cur = (await s.get(ANA, id))!.agent
  await s.putGraph(ANA, id, G2, 1) // a saved version that is not published
  const asUser = (await s.runnable(USR, id))!
  assert.equal(asUser.rank, 1)
  assert.equal(asUser.version!.version, pub.version)
  assert.deepEqual(asUser.version!.graph, G1)
  assert.equal((await s.runnable(GRP, id))!.version!.version, 1)
  const asEditor = (await s.runnable(EDI, id))!
  assert.equal(asEditor.rank, 2)
  assert.deepEqual(asEditor.agent.draftGraph, G2)
  assert.equal(await s.runnable(STR, id), null)
  // a freshly created agent with no published version has nothing to run
  const fresh = (await s.create(ANA, { name: 'new' })) as { id: number }
  await s.replaceMembers(ANA, fresh.id, [{ kind: 'user', principal: USR.email, role: 'user' }])
  assert.equal((await s.runnable(USR, fresh.id))!.version, null)
})

test('duplicate: a run-only user copies the published version into an agent that is hers alone; the owner copies the draft', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const { id } = await seeded(s)
  const cur = (await s.get(ANA, id))!.agent
  await s.putGraph(ANA, id, G2, 1)
  const copy = (await s.duplicate(USR, id)) as { id: number; ownerEmail: string; draftGraph: unknown }
  assert.equal(copy.ownerEmail, USR.email)
  assert.deepEqual(copy.draftGraph, G1)
  assert.equal(await s.get(ANA, copy.id), null, 'the original owner does not reach the copy')
  assert.equal((await s.members(USR, copy.id)).length, 0)
  const own = (await s.duplicate(ANA, id)) as { draftGraph: unknown }
  assert.deepEqual(own.draftGraph, G2)
})

test('members are replaced as a whole and the list is the owner own', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const { id } = await seeded(s)
  const next = [{ kind: 'user' as const, principal: BOB.email, role: 'editor' as const }]
  assert.deepEqual(await s.replaceMembers(ANA, id, next), next)
  assert.deepEqual(await s.members(ANA, id), next)
  assert.equal((await s.get(USR, id)), null, 'a removed member lost access')
  assert.equal((await s.get(BOB, id))!.rank, 2)
})

test('runs are the runner own: the owner never reads a run of a user, steps keep codes and timings only, a stranger lists nothing', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  const { id } = await seeded(s)
  const rid = await s.startRun(USR, { agentId: id, version: 1, trigger: 'manual' })
  assert.equal(await s.finishRun(USR, rid, { status: 'failed', steps: [{ node: 't', status: 'ok', ms: 3, activeMs: 2, waitMs: 1, prompt: 'SECRET PROMPT' }], output: { text: 'hi' }, errorCode: 'approval_timeout', costUsd: 0.01 }), true)
  const row = (await s.getRun(USR, rid))!
  assert.equal(row.status, 'failed')
  assert.equal(row.errorCode, 'approval_timeout')
  assert.deepEqual(row.steps, [{ node: 't', status: 'ok', ms: 3, activeMs: 2, waitMs: 1 }], 'the stored step keeps the active and wait time')
  assert.equal(await s.getRun(ANA, rid), null, 'the agent owner is not the runner')
  assert.equal(await s.getRun(STR, rid), null)
  assert.equal(await s.finishRun(ANA, rid, { status: 'succeeded', steps: [], output: null, errorCode: null, costUsd: null }), false)
  assert.deepEqual((await s.listRuns(USR, id)).map((r) => r.id), [rid])
  assert.deepEqual(await s.listRuns(ANA, id), [])
  assert.deepEqual(await s.listRuns(STR, id), [])
})

test('settings: every switch is on until an admin turns it off (only an explicit false disables)', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s } = storesOf(d)
  assert.deepEqual(await s.settings(ANA), { studio: true, broadShare: true, catalog: true, wallBudgetMs: 570_000 })
  await as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'on', true), set_config('app.user_groups', '[]', true)`, [ADM.email])
    await c.query(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('agent_studio_enabled', 'false'::jsonb, 'h'), ('agent_broad_share_enabled', '"no"'::jsonb, 'h'), ('agent_studio_wall_budget_ms', '60000'::jsonb, 'h')`)
    await c.query('COMMIT')
  })
  assert.deepEqual(await s.settings(STR), { studio: false, broadShare: true, catalog: true, wallBudgetMs: 60_000 }, 'a junk value is not "false"')
})

test('the admin queue: request, one pending per agent, the admin reads the version graph, decides with the reviewed hash, the owner is notified, B cannot read it', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s, adminShares: q, notes } = storesOf(d)
  const { id, pub } = await seeded(s)
  const req = (await s.requestBroad(ANA, id, { version: 1, scope: 'workspace', note: 'please' })) as { id: number; versionHash: string; status: string }
  assert.equal(req.status, 'pending')
  assert.equal(req.versionHash, pub.graphHash)
  assert.equal(await s.requestBroad(ANA, id, { version: 1, scope: 'account' }), 'pending_exists')
  assert.equal(await s.requestBroad(ANA, id, { version: 9, scope: 'account' }), 'version_not_found')
  assert.deepEqual((await s.listBroad(ANA, id))!.map((r) => r.status), ['pending'])
  assert.deepEqual(await s.listBroad(STR, id), null)
  // the admin reads the definition under review (never a run)
  const queue = await q.listShareRequests(ADM, 'pending')
  assert.deepEqual(queue.map((r) => [r.id, r.agentName, r.version]), [[req.id, 'Weekly', 1]])
  assert.deepEqual((await q.getShareRequest(ADM, req.id))!.graph, G1)
  assert.equal(await q.getShareRequest(ADM, 987654), null)
  // (a non-admin never gets here: the routes sit behind requireAdmin, which is the only place the admin flag is earned)
  // decisions: a wrong hash is stale and changes nothing; the owner acting as admin is refused
  assert.equal(await q.decideShare(ADM, { id: req.id, decision: 'approve', expectedHash: '0'.repeat(64), reason: null }), 'stale')
  assert.equal(await q.decideShare(ANA, { id: req.id, decision: 'approve', expectedHash: pub.graphHash, reason: null }), 'self_review', 'the owner never decides her own request, even as an admin')
  assert.equal(await q.decideShare(ADM, { id: req.id, decision: 'approve', expectedHash: pub.graphHash, reason: null }), 'approved')
  assert.equal((await s.get(BOB, id))!.rank, 1, 'a workspace user now runs the approved version')
  assert.equal((await s.runnable(BOB, id))!.version!.version, 1)
  // the owner hears about it; nobody else does
  const mine = await notes.list(ANA, { unreadOnly: true })
  assert.deepEqual(mine.map((n) => n.kind), ['agent.share.approved'])
  assert.deepEqual(await notes.list(STR, { unreadOnly: false }), [])
  assert.equal(await notes.markRead(STR, mine[0]!.id), false)
  assert.equal(await notes.markRead(ANA, mine[0]!.id), true)
  assert.deepEqual(await notes.list(ANA, { unreadOnly: true }), [])
  // the owner unshares her own approved request (D101); an admin can still revoke one
  assert.equal(await s.withdrawBroad(STR, id, req.id), 'not_found', 'a stranger gets the missing-id answer')
  assert.equal(await s.withdrawBroad(ANA, id, req.id), 'ok')
  assert.equal((await s.get(BOB, id)), null, 'the workspace lost the agent')
  assert.equal(await s.withdrawBroad(ANA, id, req.id), 'not_pending', 'a second unshare is final')
  assert.equal(await q.decideShare(ADM, { id: req.id, decision: 'revoke', expectedHash: pub.graphHash, reason: 'policy' }), 'stale', 'nothing left to revoke')
  assert.deepEqual((await notes.list(ANA, { unreadOnly: true })).map((n) => n.kind), [], 'the owner is not notified of her own act')
  const again = (await s.requestBroad(ANA, id, { version: 1, scope: 'account' })) as { id: number }
  assert.equal(await s.withdrawBroad(ANA, id, again.id), 'ok')
  assert.equal(await s.withdrawBroad(ANA, id, 99999), 'not_found')
})

test('a self-review is reported as self_review when the owner is also an admin', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s, adminShares: q } = storesOf(d)
  const { id, pub } = await seeded(s)
  const req = (await s.requestBroad(ANA, id, { version: 1, scope: 'workspace' })) as { id: number }
  assert.equal(await q.decideShare(ANA, { id: req.id, decision: 'approve', expectedHash: pub.graphHash, reason: null }), 'self_review')
})

test('notification queries are recipient-scoped in the application even when the connection bypasses RLS', { skip: SKIP }, async () => {
  const d = await deployment()
  const { studio: s, adminShares: q } = storesOf(d)
  const { id: anaAgent, pub: anaPub } = await seeded(s)
  const anaRequest = (await s.requestBroad(ANA, anaAgent, { version: 1, scope: 'workspace' })) as { id: number }
  assert.equal(await q.decideShare(ADM, { id: anaRequest.id, decision: 'approve', expectedHash: anaPub.graphHash, reason: null }), 'approved')

  const bobDraft = (await s.create(USR, { name: 'Second owner' })) as { id: number; revision: number }
  const bobSaved = (await s.putGraph(USR, bobDraft.id, G1, 0)) as { version: number }
  const bobPub = (await s.publish(USR, bobDraft.id, { version: bobSaved.version, validate: ok })) as { version: number; graphHash: string }
  const bobRequest = (await s.requestBroad(USR, bobDraft.id, { version: bobPub.version, scope: 'workspace' })) as { id: number }
  assert.equal(await q.decideShare(ADM, { id: bobRequest.id, decision: 'approve', expectedHash: bobPub.graphHash, reason: null }), 'approved')

  const otherNote = await admin(`SELECT id FROM ai_prism.user_notifications WHERE recipient_email = '${USR.email}' ORDER BY id DESC LIMIT 1`, d.db)
  assert.equal(otherNote.rows.length, 1)
  const elevatedTx = async (who: Who, fn: (c: pg.Client) => Promise<any>) =>
    as(d.db, SUPERUSER, async (c) => {
      await c.query('BEGIN')
      try {
        await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [who.email])
        const result = await fn(c)
        await c.query('COMMIT')
        return result
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {})
        throw error
      }
    })
  const notes = createNotificationStore(elevatedTx)
  const ownNotes = await notes.list(ANA, { unreadOnly: false })
  const markedOther = await notes.markRead(ANA, Number(otherNote.rows[0]!.id))
  assert.deepEqual({ visible: ownNotes.length, changedAnotherRecipientsRow: markedOther }, { visible: 1, changedAnotherRecipientsRow: false })
})
