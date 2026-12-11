// agents-t1 (design-agents §6.3, migration 0044_agent_sharing): sharing of Studio agents on a real Postgres, as the non-owner app role.
// A share to every workspace/account user is a REQUEST that does nothing until an admin approves it through the one definer function
// ai_prism.aip_admin_decide_agent_share(); the state machine, the self-review ban, the stale-hash guard, the audit row and the
// notification are one transaction. Skipped without a local Postgres with pgvector.
//
//   node --test server/agentSharing.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { actorHash } from './audit.ts'

import { migrateUp, migrateDown } from './db/migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './db/grants.ts'
import { createStudioAgent, getStudioAgent, saveDraft, publishVersion, setMember, agentRank, listVersions, startRun } from './db/studioAgents.ts'
import { requestShare, withdrawShare, decideShare, listShareRequests, listNotifications, markNotificationRead } from './db/agentSharing.ts'

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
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
  const name = `sas_${kind}_${stamp}_${++seq}`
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

// grants=false keeps the owner hand-off open, so this identity can still migrate down and up (after applyAppGrants it cannot act as the owner)
async function deployment(grants = true) {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `sas_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `sas_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  if (grants) await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp, owner, dep }
}
type Dep = Awaited<ReturnType<typeof deployment>>
type Who = { email: string; groups?: string[]; admin?: boolean }

// the identity is set the way withTx sets it (app.user_email / app.user_groups / app.is_admin), per transaction
async function asApp<T>(d: Dep, who: Who, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', $3, true)`, [
        who.email,
        who.admin ? 'on' : 'off',
        JSON.stringify(who.groups || []),
      ])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}
async function denied(p: Promise<unknown>) {
  await assert.rejects(p, /row-level security|permission denied|violates|not allowed|immutable/i)
}
const rowsOf = async (d: Dep, who: Who, sql: string, args: unknown[] = []) => (await asApp(d, who, (c) => c.query(sql, args))).rows

const ANA: Who = { email: 'ana@test.invalid' }
const EDI: Who = { email: 'edi@test.invalid' }
const USR: Who = { email: 'usr@test.invalid' }
const BOB: Who = { email: 'bob@test.invalid', groups: ['users'] }
const OUT: Who = { email: 'out@test.invalid', groups: [] } // signed in, not in the 'users' group
const ADM: Who = { email: 'adm@test.invalid', admin: true }
const ADM_OWNER: Who = { email: 'ana@test.invalid', admin: true } // an admin who is also the owner
const GRAPH = { nodes: [{ id: 'n1', type: 'start' }], edges: [] }
const HASH_ANA = 'h_ana' // ignored by the database (it derives the hash from the identity); kept to prove it is ignored
const HASH_ADM = 'h_adm'

async function published(d: Dep) {
  const a = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Shared', description: '' }))
  await asApp(d, ANA, (c) => saveDraft(c, a.id, GRAPH, a.revision))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'user', principal: EDI.email, role: 'editor' }, ANA.email))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'user', principal: USR.email, role: 'user' }, ANA.email))
  const v = await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  return { a, v }
}
const audits = async (d: Dep, like: string) => (await admin(`SELECT action, target, actor_hash, details FROM ai_prism.admin_audit WHERE action LIKE '${like}' ORDER BY id`, d.db)).rows

test('AC request: only the owner asks, for a version that exists with its exact hash; one pending per agent; withdraw; the form of the row is fixed', { skip: SKIP }, async () => {
  const d = await deployment()
  const { a, v } = await published(d)
  const req = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: v.version, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA, note: 'please' }))
  assert.equal(req.status, 'pending')
  assert.equal(req.versionHash, v.graphHash)
  // not the owner (not even an editor), nobody, and an invalid version or scope
  for (const w of [EDI, USR, BOB]) await denied(asApp(d, w, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'workspace', requestedBy: w.email, requestedByHash: 'x' })))
  await assert.rejects(asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 7, scope: 'account', requestedBy: ANA.email, requestedByHash: HASH_ANA })), /version|violates|foreign/i)
  await assert.rejects(asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'planet' as any, requestedBy: ANA.email, requestedByHash: HASH_ANA })), /check|violates/i)
  // a forged hash on the insert is refused (the hash must be the stored version's)
  await assert.rejects(asApp(d, ANA, (c) => c.query(`INSERT INTO agent_share_requests (agent_id, version, version_hash, scope, requested_by, requested_by_hash) VALUES ($1, 1, 'forged', 'account', $2, $3)`, [a.id, ANA.email, HASH_ANA])), /hash|violates/i)
  // one pending per agent
  await assert.rejects(asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'account', requestedBy: ANA.email, requestedByHash: HASH_ANA })), /duplicate|unique/i)
  // the owner may not self-approve by a direct UPDATE (the policy lets her only withdraw) and may not alter the request's content
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE agent_share_requests SET status = 'approved' WHERE id = $1`, [req.id])))
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE agent_share_requests SET scope = 'account', status = 'withdrawn' WHERE id = $1`, [req.id])))
  // other users read none of it; the owner reads hers; the admin reads the pending queue
  for (const w of [EDI, USR, BOB, OUT]) assert.equal((await asApp(d, w, (c) => listShareRequests(c))).length, 0, `${w.email}`)
  assert.equal((await asApp(d, ANA, (c) => listShareRequests(c))).length, 1)
  assert.equal((await asApp(d, ADM, (c) => listShareRequests(c))).length, 1)
  assert.equal((await asApp(d, { ...BOB, admin: false }, (c) => withdrawShare(c, req.id))), false, 'not the owner: nothing withdrawn')
  assert.equal(await asApp(d, ANA, (c) => withdrawShare(c, req.id)), true)
  assert.equal((await asApp(d, ANA, (c) => c.query(`UPDATE agent_share_requests SET status = 'pending' WHERE id = $1`, [req.id]))).rowCount, 0, 'a withdrawn request is final')
  // terminal: a new request is possible after the withdrawal
  const again = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  assert.equal(again.status, 'pending')
  assert.deepEqual((await audits(d, 'agent.share.%')).map((r) => r.action), ['agent.share.request', 'agent.share.withdraw', 'agent.share.request'])
})

test('AC decision: nothing takes effect before approval; approve is admin-only, hash-guarded, never by the owner, and opens the published version to the scope', { skip: SKIP }, async () => {
  const d = await deployment()
  const { a, v } = await published(d)
  const req = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  // pending: no effect for anyone
  assert.equal(await asApp(d, BOB, (c) => agentRank(c, a.id)), 0)
  assert.equal(await asApp(d, BOB, (c) => getStudioAgent(c, a.id)), null)
  // a non-admin cannot decide, even the owner; the owner-admin cannot approve her own request
  await assert.rejects(asApp(d, BOB, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: 'h_bob' })), /admin|permission|42501/i)
  await assert.rejects(asApp(d, ANA, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ANA })), /admin|permission|42501/i)
  assert.equal(await asApp(d, ADM_OWNER, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ANA })), 'self_review')
  // a hash that is not the version under review is stale; a missing request is not_found
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: 'old', reviewerHash: HASH_ADM })), 'stale')
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: 999999, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ADM })), 'not_found')
  assert.equal(await asApp(d, BOB, (c) => getStudioAgent(c, a.id)), null, 'still nothing')
  // the admin reads the definition under review, not other agents, runs or members
  const other = await asApp(d, EDI, (c) => createStudioAgent(c, EDI.email, { name: 'Edi private', description: '' }))
  assert.equal((await asApp(d, ADM, (c) => getStudioAgent(c, a.id)))?.id, a.id)
  assert.equal(await asApp(d, ADM, (c) => getStudioAgent(c, other.id)), null)
  assert.equal((await asApp(d, ADM, (c) => listVersions(c, a.id))).length, 1)
  assert.equal((await asApp(d, ADM, (c) => c.query(`SELECT 1 FROM studio_agent_members`))).rowCount, 0)
  // approve
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ADM })), 'approved')
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ADM })), 'stale', 'a decided request cannot be decided again')
  // a workspace user (group users) now runs the published version only; a signed-in user outside the workspace group does not
  assert.equal(await asApp(d, BOB, (c) => agentRank(c, a.id)), 1)
  assert.equal((await asApp(d, BOB, (c) => getStudioAgent(c, a.id)))?.id, a.id)
  assert.deepEqual((await asApp(d, BOB, (c) => listVersions(c, a.id))).map((x) => x.version), [1])
  assert.equal(await asApp(d, OUT, (c) => agentRank(c, a.id)), 0)
  assert.equal((await asApp(d, BOB, (c) => c.query(`UPDATE studio_agents SET name = 'x' WHERE id = $1`, [a.id]))).rowCount, 0, 'a broad user never edits')
  // the run the broad user starts is her own
  const run = await asApp(d, BOB, (c) => startRun(c, { agentId: a.id, version: 1, runnerEmail: BOB.email, trigger: 'chat' }))
  assert.ok(run.id)
  // a new draft version is NOT exposed by the old approval
  await asApp(d, ANA, (c) => saveDraft(c, a.id, { nodes: [{ id: 'n9' }], edges: [] }, 2))
  const v2 = await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  assert.deepEqual((await asApp(d, BOB, (c) => listVersions(c, a.id))).map((x) => x.version), [1], 'still the approved version, not the newly published one')
  assert.equal(v2.version, 2)
  // audit and notification of the decision
  const au = await audits(d, 'agent.share.approve')
  assert.equal(au.length, 1)
  assert.equal(au[0].actor_hash, actorHash(ADM.email), 'the reviewer is derived from the authenticated identity, not from an argument')
  assert.equal(au[0].target, `agent:${a.id}`)
  assert.equal(JSON.stringify(au[0]).includes('ana@test.invalid'), false, 'no e-mail in the audit row')
  const notes = await asApp(d, ANA, (c) => listNotifications(c))
  assert.deepEqual(notes.map((n) => n.kind), ['agent.share.approved'])
  assert.equal(notes[0]!.payload.agentId, a.id)
  assert.equal(notes[0]!.payload.agentName, 'Shared', 'the decision names the agent as it was when decided (0051), as plain text')
  assert.equal((await asApp(d, BOB, (c) => listNotifications(c))).length, 0)
})

test('AC approval of a newer version supersedes the previous one; reject and revoke need a reason; revoke closes the access; account scope reaches any signed-in user', { skip: SKIP }, async () => {
  const d = await deployment()
  const { a, v } = await published(d)
  const r1 = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  await asApp(d, ADM, (c) => decideShare(c, { id: r1.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ADM }))
  await asApp(d, ANA, (c) => saveDraft(c, a.id, { nodes: [{ id: 'n2' }], edges: [] }, 2))
  const v2 = await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  const r2 = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 2, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: r2.id, decision: 'approve', expectedHash: v2.graphHash, reviewerHash: HASH_ADM })), 'approved')
  const st = (await admin(`SELECT id, status FROM ai_prism.agent_share_requests ORDER BY id`, d.db)).rows.map((r) => r.status)
  assert.deepEqual(st, ['superseded', 'approved'])
  assert.deepEqual((await asApp(d, BOB, (c) => listVersions(c, a.id))).map((x) => x.version), [2])
  // revoke: a reason is required
  await assert.rejects(asApp(d, ADM, (c) => decideShare(c, { id: r2.id, decision: 'revoke', expectedHash: v2.graphHash, reviewerHash: HASH_ADM, reason: '' })), /reason/i)
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: r2.id, decision: 'revoke', expectedHash: v2.graphHash, reviewerHash: HASH_ADM, reason: 'no longer fits policy' })), 'revoked')
  assert.equal(await asApp(d, BOB, (c) => agentRank(c, a.id)), 0)
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: r2.id, decision: 'revoke', expectedHash: v2.graphHash, reviewerHash: HASH_ADM, reason: 'again' })), 'stale')
  const notes = await asApp(d, ANA, (c) => listNotifications(c))
  assert.deepEqual(notes.map((n) => n.kind).sort(), ['agent.share.approved', 'agent.share.approved', 'agent.share.revoked'])
  assert.equal(notes.find((n) => n.kind === 'agent.share.revoked')?.payload.reason, 'no longer fits policy')
  // reject: reason required, notifies, nothing opens
  const r3 = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 2, scope: 'account', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  await assert.rejects(asApp(d, ADM, (c) => decideShare(c, { id: r3.id, decision: 'reject', expectedHash: v2.graphHash, reviewerHash: HASH_ADM })), /reason/i)
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: r3.id, decision: 'reject', expectedHash: v2.graphHash, reviewerHash: HASH_ADM, reason: 'too broad' })), 'rejected')
  assert.equal(await asApp(d, BOB, (c) => agentRank(c, a.id)), 0)
  // account scope: any signed-in user, group or not; an empty identity still nothing
  const r4 = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 2, scope: 'account', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  await asApp(d, ADM, (c) => decideShare(c, { id: r4.id, decision: 'approve', expectedHash: v2.graphHash, reviewerHash: HASH_ADM }))
  assert.equal(await asApp(d, OUT, (c) => agentRank(c, a.id)), 1)
  assert.equal(await asApp(d, { email: '' }, (c) => agentRank(c, a.id)), 0)
  assert.deepEqual((await audits(d, 'agent.share.%')).map((r) => r.action).filter((x) => x !== 'agent.share.request'), ['agent.share.approve', 'agent.share.approve', 'agent.share.revoke', 'agent.share.reject', 'agent.share.approve'])
})

test('AC notifications: only the recipient reads, marks read (read_at only) and deletes; nobody inserts one directly or calls the notifier', { skip: SKIP }, async () => {
  const d = await deployment()
  const { a, v } = await published(d)
  const r = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  await asApp(d, ADM, (c) => decideShare(c, { id: r.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ADM }))
  await denied(asApp(d, BOB, (c) => c.query(`INSERT INTO user_notifications (recipient_email, kind, payload) VALUES ($1, 'agent.share.approved', '{}'::jsonb)`, [ANA.email])))
  await denied(asApp(d, ANA, (c) => c.query(`INSERT INTO user_notifications (recipient_email, kind, payload) VALUES ($1, 'agent.share.approved', '{}'::jsonb)`, [ANA.email])))
  await assert.rejects(asApp(d, BOB, (c) => c.query(`SELECT aip_notify($1, 'agent.share.approved', '{}'::jsonb)`, [ANA.email])), /permission denied/i)
  const [n0] = await asApp(d, ANA, (c) => listNotifications(c))
  const n = n0!
  assert.equal(n.readAt, null)
  assert.equal(await asApp(d, BOB, (c) => markNotificationRead(c, n.id)), false, "B cannot mark A's notification")
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE user_notifications SET payload = '{"x":1}'::jsonb WHERE id = $1`, [n.id])))
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE user_notifications SET recipient_email = $2 WHERE id = $1`, [n.id, BOB.email])))
  assert.equal(await asApp(d, ANA, (c) => markNotificationRead(c, n.id)), true)
  assert.ok((await asApp(d, ANA, (c) => listNotifications(c)))[0]!.readAt)
  assert.equal((await asApp(d, BOB, (c) => c.query(`DELETE FROM user_notifications`))).rowCount, 0)
  assert.equal((await asApp(d, ANA, (c) => c.query(`DELETE FROM user_notifications`))).rowCount, 1)
})

test('AC structure: RLS flags (neither table is FORCE: the definer functions write them), policy count, definer pinning, audit policy refuses other actions, and the down file round-trips', { skip: SKIP }, async () => {
  let d = await deployment()
  const flags = Object.fromEntries((await admin(`SELECT relname, relrowsecurity AS e, relforcerowsecurity AS f FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname IN ('agent_share_requests','user_notifications')`, d.db)).rows.map((r) => [r.relname, r]))
  assert.deepEqual([flags.agent_share_requests.e, flags.agent_share_requests.f, flags.user_notifications.e, flags.user_notifications.f], [true, false, true, false])
  const n = async (t: string) => Number((await admin(`SELECT count(*) AS n FROM pg_policy WHERE polrelid = 'ai_prism.${t}'::regclass`, d.db)).rows[0].n)
  assert.equal(await n('agent_share_requests'), 4)
  assert.equal(await n('user_notifications'), 3)
  const ag = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Audit', description: '' }))
  const ins = (action: string, target: string) => (c: pg.Client) => c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('x', $1, $2, '{}'::jsonb)`, [action, target])
  // nobody appends a share audit row by hand, the owner included (the rows come from the state transition)
  for (const [who, action, target] of [
    [ANA, 'agent.share.request', `agent:${ag.id}`],
    [ANA, 'agent.share.withdraw', `agent:${ag.id}`],
    [ANA, 'agent.share.approve', `agent:${ag.id}`],
    [ANA, 'agent.share.revoke', `agent:${ag.id}`],
    [BOB, 'agent.share.request', `agent:${ag.id}`],
    [ANA, 'agent.share.request', 'agent:99999999'],
    [ANA, 'agent.share.request', `agent:${ag.id} or true`],
  ] as [Who, string, string][]) {
    await assert.rejects(asApp(d, who, ins(action, target)), /row-level security/i, `${who.email} ${action} ${target}`)
  }
  const fns = (await admin(`SELECT proname, prosecdef, proconfig FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace AND proname IN ('aip_admin_decide_agent_share','aip_notify','aip_admin_requested_agent_ids')`, d.db)).rows
  assert.equal(fns.length, 3)
  for (const f of fns) {
    assert.equal(f.prosecdef, true)
    assert.ok((f.proconfig || []).some((x: string) => /^search_path=ai_prism, pg_temp$/.test(x)), `${f.proname} pins search_path`)
  }
  // the round trip runs where the owner hand-off is still open
  d = await deployment(false)
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 43 }))
  assert.equal((await admin(`SELECT to_regclass('ai_prism.agent_share_requests') AS t, to_regclass('ai_prism.studio_agents') AS s`, d.db)).rows[0].t, null)
  assert.notEqual((await admin(`SELECT to_regclass('ai_prism.studio_agents') AS s`, d.db)).rows[0].s, null, '0043 stays when only 0044 is rolled back')
  // 0043's rank functions are back to the member-only form: no broad approval is consulted
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.notEqual((await admin(`SELECT to_regclass('ai_prism.agent_share_requests') AS t`, d.db)).rows[0].t, null)
})

// QA red-only regression: the audit trail must be coupled to the actual state transition.
test('RED: audit rows cannot be appended without a request transition', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Audit forgery', description: '' }))
  await assert.rejects(
    asApp(d, ANA, (c) => c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('forged', 'agent.share.request', $1, '{}'::jsonb)`, [`agent:${a.id}`])),
    /row-level security/i,
  )
})

test('RED: share decisions cannot accept caller-selected reviewer attribution', { skip: SKIP }, async () => {
  const d = await deployment()
  const { a, v } = await published(d)
  const req = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: v.version, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  await asApp(d, ADM, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: 'forged-actor' }))
  const audit = (await audits(d, 'agent.share.approve'))[0]
  assert.equal(audit.actor_hash, actorHash(ADM.email), 'the actor must come from the authenticated admin identity')
})

test('AC owner unshare (0049): only the owner moves her APPROVED request to withdrawn; same not-found for everyone else; audit in the same call; no notification; the grant ends', { skip: SKIP }, async () => {
  const d = await deployment()
  const { a, v } = await published(d)
  const req = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: v.version, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  const unshare = (who: Who, id: number) => asApp(d, who, async (c) => (await c.query(`SELECT ai_prism.aip_owner_unshare_agent_share($1) AS r`, [id])).rows[0].r)
  assert.equal(await unshare(ANA, req.id), 'not_approved', 'a pending request is withdrawn the other way')
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: req.id, decision: 'approve', expectedHash: v.graphHash, reviewerHash: HASH_ADM })), 'approved')
  assert.equal((await asApp(d, BOB, (c) => agentRank(c, a.id))), 1)
  const unread = async () => (await asApp(d, ANA, (c) => listNotifications(c, { unreadOnly: false }))).length
  const before = await unread()
  // everyone but the owner: the answer of a missing id, and nothing changes (the editor, the run-only user, a workspace user, an admin who is not the owner)
  for (const w of [EDI, USR, BOB, OUT, ADM]) assert.equal(await unshare(w, req.id), 'not_found', w.email)
  assert.equal(await unshare(ANA, 999999), 'not_found')
  assert.equal((await rowsOf(d, ANA, `SELECT status FROM agent_share_requests WHERE id = $1`, [req.id]))[0].status, 'approved')
  // the owner cannot do it by a direct UPDATE: the policy lets her withdraw only a pending request
  assert.equal((await asApp(d, ANA, (c) => c.query(`UPDATE agent_share_requests SET status = 'withdrawn' WHERE id = $1`, [req.id]))).rowCount, 0)
  assert.equal(await unshare(ANA, req.id), 'unshared')
  const row = (await rowsOf(d, ANA, `SELECT status, reviewed_by_hash, reason FROM agent_share_requests WHERE id = $1`, [req.id]))[0]
  assert.deepEqual([row.status, row.reviewed_by_hash, row.reason], ['withdrawn', actorHash(ADM.email), null], 'an owner act is not a review: the admin approval record is kept as it was')
  assert.equal(await asApp(d, BOB, (c) => agentRank(c, a.id)), 0, 'the grant is gone')
  assert.equal(await asApp(d, BOB, (c) => getStudioAgent(c, a.id)), null)
  assert.equal(await unshare(ANA, req.id), 'not_approved', 'final')
  assert.equal(await unread(), before, 'nobody is notified')
  const au = await audits(d, 'agent.share.unshare')
  assert.equal(au.length, 1)
  assert.equal(au[0].target, `agent:${a.id}`)
  assert.equal(au[0].actor_hash, actorHash(ANA.email), 'the actor comes from the identity')
  assert.equal(au[0].details.request, req.id)
  // a new broad request is possible again
  const again = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: 1, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  assert.equal(again.status, 'pending')
  // nobody appends the unshare audit row by hand
  await assert.rejects(asApp(d, ANA, (c) => c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('x', 'agent.share.unshare', $1, '{}'::jsonb)`, [`agent:${a.id}`])), /row-level security/i)
  // no identity: nothing
  assert.equal(await asApp(d, { email: '' }, async (c) => (await c.query(`SELECT ai_prism.aip_owner_unshare_agent_share($1) AS r`, [req.id])).rows[0].r), 'not_found')
})

test('AC step timings (0049): a stored step may carry activeMs and waitMs (non-negative integers); nothing else widens; up -> down -> up', { skip: SKIP }, async () => {
  let d = await deployment()
  const { a } = await published(d)
  const rid = (await asApp(d, USR, (c) => startRun(c, { agentId: a.id, version: 1, runnerEmail: USR.email, trigger: 'manual' }))).id
  const put = (steps: unknown) => asApp(d, USR, (c) => c.query(`UPDATE studio_agent_runs SET steps = $2::jsonb WHERE id = $1`, [rid, JSON.stringify(steps)]))
  await put([{ node: 'n', status: 'ok', ms: 5, activeMs: 3, waitMs: 2 }, { node: 'm', status: 'skipped', ms: 0, activeMs: 0, waitMs: 0 }])
  for (const bad of [{ activeMs: -1 }, { waitMs: 1.5 }, { activeMs: '3' }, { waitMs: 86400001 }, { activeMs: null }, { prompt: 'x' }, { activeMS: 1 }]) {
    await assert.rejects(put([{ node: 'n', ...bad }]), /violates|check/i, JSON.stringify(bad))
  }
  d = await deployment(false)
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 48 }))
  assert.equal((await admin(`SELECT to_regprocedure('ai_prism.aip_owner_unshare_agent_share(bigint)') AS f`, d.db)).rows[0].f, null)
  assert.equal((await admin(`SELECT ai_prism.aip_run_steps_ok('[{"node":"n","activeMs":1}]'::jsonb) AS ok`, d.db)).rows[0].ok, false, 'the down file puts the narrow check back')
  assert.equal((await admin(`SELECT ai_prism.aip_run_steps_ok('[{"node":"n","ms":1}]'::jsonb) AS ok`, d.db)).rows[0].ok, true)
  assert.notEqual((await admin(`SELECT to_regclass('ai_prism.agent_share_requests') AS t`, d.db)).rows[0].t, null, '0044 stays')
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.equal((await admin(`SELECT ai_prism.aip_run_steps_ok('[{"node":"n","activeMs":1,"waitMs":2}]'::jsonb) AS ok`, d.db)).rows[0].ok, true)
  assert.notEqual((await admin(`SELECT to_regprocedure('ai_prism.aip_owner_unshare_agent_share(bigint)') AS f`, d.db)).rows[0].f, null)
})

test('AC notification names the agent (0051): a clean, capped plain-text name; reject and revoke carry it too; up -> down -> up keeps 0044 behaviour', { skip: SKIP }, async () => {
  let d = await deployment()
  const a = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Sales\u0007 <b>desk</b>\nagent', description: '' }))
  await asApp(d, ANA, (c) => saveDraft(c, a.id, GRAPH, a.revision))
  const v = await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  const r1 = await asApp(d, ANA, (c) => requestShare(c, { agentId: a.id, version: v.version, scope: 'account', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
  assert.equal(await asApp(d, ADM, (c) => decideShare(c, { id: r1.id, decision: 'reject', expectedHash: v.graphHash, reviewerHash: HASH_ADM, reason: 'too broad' })), 'rejected')
  const n = (await asApp(d, ANA, (c) => listNotifications(c)))[0]!
  assert.equal(n.kind, 'agent.share.rejected')
  assert.equal(n.payload.agentName, 'Sales <b>desk</b> agent', 'control characters become one space; markup is kept as data (the bell renders text)')
  assert.equal(n.payload.reason, 'too broad')
  assert.equal(n.payload.agentId, a.id)
  // rolled back to 0050 (on a deployment of its own): the 0044 payload again, no name; and up again brings the name back
  d = await deployment(false)
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 50 }))
  const decideOne = async (dep: Dep, why: string) => {
    const { a: ag, v: ver } = await published(dep)
    const rq = await asApp(dep, ANA, (c) => requestShare(c, { agentId: ag.id, version: ver.version, scope: 'workspace', requestedBy: ANA.email, requestedByHash: HASH_ANA }))
    assert.equal(await asApp(dep, ADM, (c) => decideShare(c, { id: rq.id, decision: 'reject', expectedHash: ver.graphHash, reviewerHash: HASH_ADM, reason: why })), 'rejected')
    return (await asApp(dep, ANA, (c) => listNotifications(c))).find((x) => x.payload.reason === why)!
  }
  assert.equal((await decideOne(d, 'again')).payload.agentName, undefined, 'rolled back: the 0044 payload again (no name)')
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.equal((await decideOne(d, 'once more')).payload.agentName, 'Shared')
})
