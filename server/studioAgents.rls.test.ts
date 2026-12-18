// agents-t1 (design-agents §6.3, migration 0043_studio_agents): Studio agents on a real Postgres, as the non-owner app role under FORCE/ENABLE RLS.
// The rank matrix: owner 3, editor member 2, run-only member 1, nobody 0 (an empty identity is nobody). A user member sees only the published
// version; versions are immutable; runs are the runner's alone; every policy uses the InitPlan set form (no definer call per row).
// Skipped without a local Postgres with pgvector.
//
//   node --test server/studioAgents.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp, migrateDown } from './db/migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './db/grants.ts'
import {
  createStudioAgent,
  getStudioAgent,
  saveDraft,
  publishVersion,
  setMember,
  removeMember,
  agentRank,
  listStudioAgents,
  listVersions,
  startRun,
  finishRun,
  graphHash,
} from './db/studioAgents.ts'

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
  const name = `sag_${kind}_${stamp}_${++seq}`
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
  const owner = `sag_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `sag_db_${stamp}_${++seq}`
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
const EDI: Who = { email: 'edi@test.invalid', groups: ['staff'] }
const USR: Who = { email: 'usr@test.invalid', groups: ['analysts'] }
const GRP: Who = { email: 'grp@test.invalid', groups: ['Analysts'] } // group names are lowercased by aip_my_groups()
const BOB: Who = { email: 'bob@test.invalid', groups: ['users'] }
const NOBODY: Who = { email: '' }
const GRAPH = { nodes: [{ id: 'n1', type: 'start' }], edges: [] }

async function seed(d: Dep) {
  const a = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Ana agent', description: 'd' }))
  await asApp(d, ANA, (c) => saveDraft(c, a.id, GRAPH, a.revision))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'user', principal: EDI.email, role: 'editor' }, ANA.email))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'user', principal: USR.email, role: 'user' }, ANA.email))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'group', principal: 'analysts', role: 'user' }, ANA.email))
  return a
}

test('AC rank matrix: owner 3, editor 2, run-only 1 (user and group member), stranger and empty identity 0; private by default', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Mine', description: '' }))
  assert.equal(a.ownerEmail, ANA.email)
  assert.equal(a.publishedVersion, null)
  for (const w of [EDI, USR, GRP, BOB, NOBODY]) assert.equal(await asApp(d, w, (c) => agentRank(c, a.id)), 0, `${w.email || 'empty'}: private by default`)
  assert.equal(await asApp(d, ANA, (c) => agentRank(c, a.id)), 3)
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'user', principal: EDI.email, role: 'editor' }, ANA.email))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'user', principal: USR.email, role: 'user' }, ANA.email))
  await asApp(d, ANA, (c) => setMember(c, a.id, { kind: 'group', principal: 'analysts', role: 'user' }, ANA.email))
  assert.equal(await asApp(d, EDI, (c) => agentRank(c, a.id)), 2)
  assert.equal(await asApp(d, USR, (c) => agentRank(c, a.id)), 1)
  assert.equal(await asApp(d, GRP, (c) => agentRank(c, a.id)), 1, 'a group member (lowercased group) is a run-only user')
  assert.equal(await asApp(d, BOB, (c) => agentRank(c, a.id)), 0, "'users' group alone grants nothing without an approved broad request")
  assert.equal(await asApp(d, NOBODY, (c) => agentRank(c, a.id)), 0)
  // the list and the getter follow the same rank
  assert.deepEqual((await asApp(d, ANA, (c) => listStudioAgents(c))).map((r) => r.id), [a.id])
  assert.equal(await asApp(d, BOB, (c) => getStudioAgent(c, a.id)), null)
  assert.deepEqual(await asApp(d, BOB, (c) => listStudioAgents(c)), [])
  // a member sees the agent; another editor-less stranger sees no member row
  assert.equal((await asApp(d, EDI, (c) => getStudioAgent(c, a.id)))?.id, a.id)
  assert.equal((await rowsOf(d, USR, `SELECT * FROM studio_agent_members`)).length, 1, 'a run-only user reads only her own member row')
  assert.equal((await rowsOf(d, EDI, `SELECT * FROM studio_agent_members`)).length, 3, 'an editor reads the member list')
  assert.equal((await rowsOf(d, BOB, `SELECT * FROM studio_agent_members`)).length, 0)
})

test('AC writes: only the owner inserts as herself and manages members/delete; an editor changes only the allowed columns; run-only changes nothing', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await seed(d)
  // insert as someone else is refused
  await denied(asApp(d, BOB, (c) => c.query(`INSERT INTO studio_agents (owner_email, name) VALUES ($1, 'forged')`, [ANA.email])))
  // editor: draft, name, description, icon yes
  const saved = await asApp(d, EDI, (c) => saveDraft(c, a.id, { nodes: [], edges: [{ from: 'a', to: 'b' }] }, 2))
  assert.equal(saved?.revision, 3)
  await asApp(d, EDI, (c) => c.query(`UPDATE studio_agents SET name = 'renamed', description = 'x', icon = 'bot' WHERE id = $1`, [a.id]))
  // editor: owner, id and created_at are fixed
  await denied(asApp(d, EDI, (c) => c.query(`UPDATE studio_agents SET owner_email = $2 WHERE id = $1`, [a.id, EDI.email])))
  await denied(asApp(d, EDI, (c) => c.query(`UPDATE studio_agents SET created_at = now() - interval '1 year' WHERE id = $1`, [a.id])))
  // editor cannot touch members or delete
  await denied(asApp(d, EDI, (c) => setMember(c, a.id, { kind: 'user', principal: BOB.email, role: 'editor' }, EDI.email)))
  assert.equal((await asApp(d, EDI, (c) => removeMember(c, a.id, 'user', USR.email))), 0)
  assert.equal((await asApp(d, EDI, (c) => c.query(`DELETE FROM studio_agents WHERE id = $1`, [a.id]))).rowCount, 0)
  // run-only user changes nothing
  assert.equal((await asApp(d, USR, (c) => c.query(`UPDATE studio_agents SET name = 'hax' WHERE id = $1`, [a.id]))).rowCount, 0)
  assert.equal((await asApp(d, USR, (c) => saveDraft(c, a.id, GRAPH, 3))), null)
  // stale revision is a conflict, not an overwrite
  assert.equal(await asApp(d, ANA, (c) => saveDraft(c, a.id, GRAPH, 1)), null)
  // owner removes a member, then deletes
  assert.equal(await asApp(d, ANA, (c) => removeMember(c, a.id, 'user', USR.email)), 1)
  assert.equal(await asApp(d, USR, (c) => agentRank(c, a.id)), 1, 'still run-only through the group row')
  assert.equal((await asApp(d, ANA, (c) => c.query(`DELETE FROM studio_agents WHERE id = $1`, [a.id]))).rowCount, 1)
  assert.equal((await admin(`SELECT 1 FROM ai_prism.studio_agent_members WHERE agent_id = ${Number(a.id)}`, d.db)).rowCount, 0, 'members cascade')
})

test('AC versions: immutable, graph_hash is the canonical sha256, rank 1 sees only the published version, editor sees all, published_version must belong to the agent', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await seed(d)
  const v1 = await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  assert.equal(v1.version, 1)
  assert.equal(v1.graphHash, graphHash(GRAPH))
  assert.equal(graphHash({ edges: [], nodes: [{ type: 'start', id: 'n1' }] }), graphHash(GRAPH), 'key order does not change the hash')
  await asApp(d, ANA, (c) => saveDraft(c, a.id, { nodes: [{ id: 'n2' }], edges: [] }, 3))
  const v2 = await asApp(d, EDI, (c) => publishVersion(c, a.id, EDI.email))
  assert.equal(v2.version, 2)
  assert.equal((await asApp(d, EDI, (c) => getStudioAgent(c, a.id)))?.publishedVersion, 2)
  // a run-only user: only the published version; an editor and the owner: every version; a stranger: none
  assert.deepEqual((await asApp(d, USR, (c) => listVersions(c, a.id))).map((v) => v.version), [2])
  assert.deepEqual((await asApp(d, EDI, (c) => listVersions(c, a.id))).map((v) => v.version), [1, 2])
  assert.deepEqual((await asApp(d, ANA, (c) => listVersions(c, a.id))).map((v) => v.version), [1, 2])
  assert.deepEqual(await asApp(d, BOB, (c) => listVersions(c, a.id)), [])
  // immutable: not even the owner updates a version (policy has no update; the trigger refuses it for any writer)
  assert.equal((await asApp(d, ANA, (c) => c.query(`UPDATE studio_agent_versions SET graph = '{}'::jsonb WHERE agent_id = $1`, [a.id]))).rowCount, 0)
  await assert.rejects(admin(`UPDATE ai_prism.studio_agent_versions SET graph = '{}'::jsonb WHERE agent_id = ${Number(a.id)}`, d.db), /immutable/i)
  // a run-only user cannot publish; an agent cannot point at another agent's version
  await denied(asApp(d, USR, (c) => publishVersion(c, a.id, USR.email)))
  const other = await asApp(d, ANA, (c) => createStudioAgent(c, ANA.email, { name: 'Other', description: '' }))
  await asApp(d, ANA, (c) => c.query(`UPDATE studio_agents SET published_version = NULL WHERE id = $1`, [a.id]))
  await assert.rejects(asApp(d, ANA, (c) => c.query(`UPDATE studio_agents SET published_version = 9 WHERE id = $1`, [other.id])), /foreign key|violates/i)
  // versions cannot be attributed to someone else
  await denied(asApp(d, ANA, (c) => c.query(`INSERT INTO studio_agent_versions (agent_id, version, graph, graph_hash, created_by) VALUES ($1, 3, '{}'::jsonb, 'h', $2)`, [a.id, BOB.email])))
})

test('AC runs: only the runner reads or writes her runs; no admin read; steps carry no payload; the agent keeps the run row after delete', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await seed(d)
  await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  const r = await asApp(d, USR, (c) => startRun(c, { agentId: a.id, version: 1, runnerEmail: USR.email, trigger: 'chat' }))
  await asApp(d, USR, (c) => finishRun(c, r.id, { status: 'succeeded', steps: [{ node: 'n1', status: 'ok', ms: 3 }], output: { text: 'hi' }, costUsd: 0.01 }))
  assert.equal((await rowsOf(d, USR, `SELECT output FROM studio_agent_runs`))[0].output.text, 'hi')
  for (const w of [ANA, EDI, BOB, { ...ANA, admin: true }, NOBODY]) assert.equal((await rowsOf(d, w, `SELECT 1 FROM studio_agent_runs`)).length, 0, `${w.email || 'empty'} reads no one else's runs`)
  await denied(asApp(d, BOB, (c) => startRun(c, { agentId: a.id, version: 1, runnerEmail: USR.email, trigger: 'chat' })))
  assert.equal((await asApp(d, ANA, (c) => c.query(`UPDATE studio_agent_runs SET status = 'failed'`))).rowCount, 0)
  assert.equal((await asApp(d, ANA, (c) => c.query(`DELETE FROM studio_agent_runs`))).rowCount, 0)
  // status and trigger are closed sets; steps are capped at 200 entries
  await assert.rejects(asApp(d, USR, (c) => c.query(`UPDATE studio_agent_runs SET status = 'weird'`)), /check|violates/i)
  await assert.rejects(asApp(d, USR, (c) => finishRun(c, r.id, { status: 'failed', steps: Array.from({ length: 201 }, () => ({ node: 'n', status: 'ok', ms: 1 })) })), /check|violates/i)
  // deleting the agent keeps the runner's history (agent_id SET NULL)
  await asApp(d, ANA, (c) => c.query(`DELETE FROM studio_agents WHERE id = $1`, [a.id]))
  const left = await rowsOf(d, USR, `SELECT agent_id FROM studio_agent_runs`)
  assert.equal(left.length, 1)
  assert.equal(left[0].agent_id, null)
})

test('AC policies: the set form only (no per-row definer call), no app.scheduler, the right tables are FORCE / not FORCE, DDL is idempotent and the down file round-trips', { skip: SKIP }, async () => {
  let d = await deployment()
  await as(d.db, d.sp, async (c) => {
    const pol = (await c.query(`SELECT p.polname, k.relname, pg_get_expr(p.polqual, p.polrelid) AS q, pg_get_expr(p.polwithcheck, p.polrelid) AS w
        FROM pg_policy p JOIN pg_class k ON k.oid = p.polrelid
       WHERE k.relnamespace = 'ai_prism'::regnamespace AND k.relname IN ('studio_agents','studio_agent_versions','studio_agent_members','studio_agent_runs')`)).rows
    assert.equal(pol.length, 11)
    for (const p of pol) {
      const text = `${p.q || ''} ${p.w || ''}`
      assert.ok(!/scheduler/.test(text), `${p.relname}.${p.polname}: no app.scheduler`)
      for (const m of text.matchAll(/aip_my_agent(?:_version)?_ids\(/g)) {
        const before = text.slice(0, m.index)
        assert.ok(/SELECT\s*$/.test(before) || /\(\s*SELECT\s+(?:ai_prism\.)?$/.test(before), `${p.relname}.${p.polname}: definer call only inside a scalar sub-select (InitPlan): ${text}`)
      }
    }
    const flags = Object.fromEntries((await c.query(`SELECT relname, relrowsecurity AS e, relforcerowsecurity AS f FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname LIKE 'studio_agent%'`)).rows.map((r) => [r.relname, r]))
    for (const t of ['studio_agents', 'studio_agent_versions', 'studio_agent_members', 'studio_agent_runs']) assert.equal(flags[t].e, true, `${t} ENABLE`)
    assert.equal(flags.studio_agent_runs.f, true)
    for (const t of ['studio_agents', 'studio_agent_versions', 'studio_agent_members']) assert.equal(flags[t].f, false, `${t} is read by the definer functions: not FORCE`)
  })
  // the app role cannot create, alter or drop these tables and the functions are not executable by search_path tricks
  const fn = (await as(d.db, d.sp, (c) => c.query(`SELECT proname, prosecdef, proconfig FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace AND proname IN ('aip_my_agent_ids','aip_my_agent_version_ids')`))).rows
  assert.equal(fn.length, 2)
  for (const f of fn) {
    assert.equal(f.prosecdef, true)
    assert.ok((f.proconfig || []).some((x: string) => /^search_path=ai_prism, pg_temp$/.test(x)), `${f.proname} pins search_path`)
  }
  // down then up again (on a deployment whose owner hand-off is still open): tables gone, then back
  d = await deployment(false)
  const seeded = (await admin(`SELECT max(version) AS v FROM ai_prism.schema_migrations`, d.db)).rows[0].v
  assert.ok(Number(seeded) >= 43)
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 42 }))
  assert.equal((await as(d.db, d.sp, (c) => c.query(`SELECT to_regclass('ai_prism.studio_agents') AS t`))).rows[0].t, null)
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.notEqual((await as(d.db, d.sp, (c) => c.query(`SELECT to_regclass('ai_prism.studio_agents') AS t`))).rows[0].t, null)
})

// QA red-only regression: runner output must never be duplicated into persisted step metadata.
test('run steps: the database itself refuses a payload, an unknown key and a wrong shape (the helper strips them first)', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await seed(d)
  await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  const r = await asApp(d, USR, (c) => startRun(c, { agentId: a.id, version: 1, runnerEmail: USR.email, trigger: 'chat' }))
  const raw = (steps: unknown) => asApp(d, USR, (c) => c.query(`UPDATE studio_agent_runs SET steps = $2::jsonb WHERE id = $1`, [r.id, JSON.stringify(steps)]))
  await raw([{ node: 'n1', status: 'ok', ms: 3, code: 'tool_error' }])
  for (const bad of [[{ payload: 'x' }], [{ node: 'n', output: 'x' }], [{ node: { text: 'x' } }], [{ status: 'Some free text with spaces' }], [{ ms: 'slow' }], [{ code: 'has spaces and text' }], ['text'], [[]]]) {
    await assert.rejects(raw(bad), /check|violates/i, JSON.stringify(bad))
  }
})

test('RED: run steps do not persist arbitrary payload properties', { skip: SKIP }, async () => {
  const d = await deployment()
  const a = await seed(d)
  await asApp(d, ANA, (c) => publishVersion(c, a.id, ANA.email))
  const r = await asApp(d, USR, (c) => startRun(c, { agentId: a.id, version: 1, runnerEmail: USR.email, trigger: 'chat' }))
  await asApp(d, USR, (c) => finishRun(c, r.id, {
    status: 'succeeded',
    steps: [{ node: 'n1', status: 'ok', ms: 3, payload: { text: 'private prompt and tool output' } }],
  }))
  const stored = (await asApp(d, USR, (c) => c.query(`SELECT steps FROM studio_agent_runs WHERE id = $1`, [r.id]))).rows[0].steps
  assert.equal(stored[0].payload, undefined, 'steps contain only node/status/timing/error metadata')
})
