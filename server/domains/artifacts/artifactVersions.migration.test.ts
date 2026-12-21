// Migration 0036_artifact_versions (v2-scope versioning-v1): up adds the version bookkeeping columns on the three head tables, ai_prism.artifact_versions and
// share_versions, the head triggers, the guard and the nine policies; down removes exactly those and leaves every head row's content as it was; up again
// is the identity; the body is idempotent; a DB seeded with legacy rows (decks, spreadsheets and documents that predate the migration) upgrades without
// a single row being rewritten (a migration after 0003 is DDL only), reads as version_no 0, and downgrades and upgrades again without loss.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/artifactVersions.migration.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const MIGRATIONS = path.join(HERE, '..', '..', 'migrations')
const THIS = 36
const ups = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4)))
// these tests pin the schema AT 0036: later migrations have their own tests
const ABOVE = (n: number) => ups().filter((v) => v > n && v <= THIS).sort((a, b) => a - b)
const PREV = () => Math.max(...ups().filter((v) => v < THIS))
const FILE = '0036_artifact_versions'

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const opts = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as { message?: string }).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }
const created: string[] = []
const tmpDirs: string[] = []

async function superuser(sql: string, database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
after(async () => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  if (SKIP) return
  for (const name of created) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})
const upTo = (max: number) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av1-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) if (Number(f.slice(0, 4)) <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  return dir
}
async function connect(db: string) {
  await superuser(`CREATE DATABASE ${db}`)
  created.push(db)
  const c = new pg.Client(opts(db))
  await c.connect()
  const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  return c
}

const HEADS = ['chat_decks', 'chat_spreadsheets', 'chat_documents']
const NEW_COLUMNS = ['head_dirty', 'superseded_by', 'version_no', 'version_phase']

/** Every table, column of the heads, policy, trigger and function of the schema, to compare two schema levels. */
async function level(c: pg.Client) {
  const q = async (sql: string) => (await c.query(sql)).rows
  return {
    tables: (await q(`SELECT relname AS n FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relkind = 'r' ORDER BY 1`)).map((r) => r.n),
    headColumns: (await q(`SELECT table_name || '.' || column_name AS n FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = ANY ($$${'{' + HEADS.join(',') + '}'}$$::text[]) ORDER BY 1`)).map((r) => r.n),
    policies: (await q(`SELECT polrelid::regclass::text || '.' || polname AS n FROM pg_policy WHERE polrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) ORDER BY 1`)).map((r) => r.n),
    triggers: (await q(`SELECT tgrelid::regclass::text || '.' || tgname AS n FROM pg_trigger WHERE tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) AND NOT tgisinternal ORDER BY 1`)).map((r) => r.n),
    functions: (await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS n FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).map((r) => r.n),
  }
}
const added = (before: string[], after: string[]) => after.filter((x) => !before.includes(x))

test('0036 up: the columns, the two tables, the head triggers and the nine policies; down removes exactly those; up again is the identity; the body is idempotent', { skip: SKIP }, async () => {
  const c = await connect(`av1m_db_${stamp}`)
  const r = await connect(`av1m_ref_${stamp}`)
  try {
    const { migrateDown, migrateUp } = await import('../../db/migrate.ts')
    await migrateUp(r, { dir: upTo(PREV()), log: quiet })
    const before = await level(r) // the schema WITHOUT 0036
    const up0 = await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.ok(up0.applied.includes(THIS), '0036 is applied by the runner')
    const up = await level(c)
    assert.deepEqual(added(before.tables, up.tables), ['artifact_versions', 'share_versions'])
    assert.deepEqual(added(before.headColumns, up.headColumns), HEADS.flatMap((t) => NEW_COLUMNS.map((col) => `${t}.${col}`)).sort())
    assert.deepEqual(
      added(before.policies, up.policies),
      [
        'artifact_versions.aipv_parent_read_deck',
        'artifact_versions.aipv_parent_read_document',
        'artifact_versions.aipv_parent_read_spreadsheet',
        'artifact_versions.aipv_share_read',
        'artifact_versions.aipv_trigger_delete',
        'artifact_versions.aipv_trigger_insert',
        'artifact_versions.aipv_trigger_update',
        'share_versions.aipsv_insert',
        'share_versions.aipsv_read',
      ],
      'nine new policies and none of the existing ones touched'
    )
    assert.deepEqual(before.policies.filter((p) => !up.policies.includes(p)), [], 'no existing policy is dropped')
    for (const t of HEADS) {
      assert.ok(up.triggers.includes(`${t}.aipv_head_before`), `${t}: BEFORE trigger`)
      assert.ok(up.triggers.includes(`${t}.aipv_head_after`), `${t}: AFTER INSERT OR UPDATE trigger`)
      assert.ok(up.triggers.includes(`${t}.aipv_head_delete`), `${t}: AFTER DELETE trigger`)
    }
    assert.ok(up.triggers.includes('artifact_versions.aipv_version_guard'))
    assert.ok(up.functions.includes('aip_my_shared_version_ids()'))
    assert.ok(up.functions.includes('aip_share_access(p_kind text, p_mode text, p_snapshot jsonb, p_role text)'))
    // invariant (delta b): exactly ONE BEFORE DELETE trigger per head, aipv_head_delete; a BEFORE DELETE trigger that could skip the row would
    // leave the head alive without its history
    const bd = await c.query(`SELECT tgrelid::regclass::text AS t, array_agg(tgname::text ORDER BY tgname)::text[] AS names FROM pg_trigger
        WHERE tgrelid IN ('ai_prism.chat_decks'::regclass, 'ai_prism.chat_spreadsheets'::regclass, 'ai_prism.chat_documents'::regclass)
          AND NOT tgisinternal AND (tgtype & 2) = 2 AND (tgtype & 8) = 8 GROUP BY 1 ORDER BY 1`)
    assert.deepEqual(bd.rows.map((r) => [r.t, r.names]), [['chat_decks', ['aipv_head_delete']], ['chat_documents', ['aipv_head_delete']], ['chat_spreadsheets', ['aipv_head_delete']]])
    // ENABLE + FORCE on the two new tables
    const rls = (await c.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid IN ('ai_prism.artifact_versions'::regclass, 'ai_prism.share_versions'::regclass) ORDER BY 1`)).rows
    assert.deepEqual(rls, [
      { relname: 'artifact_versions', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'share_versions', relrowsecurity: true, relforcerowsecurity: true },
    ])

    // a second run of the body changes nothing
    const body = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.up.sql`), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    await c.query('COMMIT')
    assert.deepEqual(await level(c), up, 'idempotent')

    // down through the runner: every migration above the previous one, newest first
    const d = await migrateDown(c, { to: PREV(), dir: upTo(THIS), log: quiet })
    assert.deepEqual(d.reverted, ABOVE(PREV()).reverse())
    assert.deepEqual(await level(c), before, 'down: the schema as it was without 0036')
    // down is idempotent run alone
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, `${FILE}.down.sql`), 'utf8'))
    await c.query('COMMIT')
    assert.deepEqual(await level(c), before)
    const u = await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.deepEqual(u.applied, ABOVE(PREV()))
    assert.deepEqual(await level(c), up, 'up again: the identity')
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})

test('0036 on a database with legacy rows: nothing is rewritten, the rows read as version_no 0, down keeps their content, up again keeps them legacy', { skip: SKIP }, async () => {
  const c = await connect(`av1m_leg_${stamp}`)
  try {
    const { migrateDown, migrateUp } = await import('../../db/migrate.ts')
    await migrateUp(c, { dir: upTo(PREV()), log: quiet })
    // legacy rows: a deck, a spreadsheet and a document created before the migration, one of each with a save already behind it
    const sid = Number((await c.query(`INSERT INTO ai_prism.chat_sessions (user_email, title, model) VALUES ('legacy@test.invalid', 't', 'm') RETURNING id`)).rows[0].id)
    await c.query(`INSERT INTO ai_prism.chat_decks (session_id, user_email, title, slides, meta, revision) VALUES ($1, 'legacy@test.invalid', 'Old deck', '[{"n":1}]'::jsonb, '{"format":"html"}'::jsonb, 3)`, [sid])
    await c.query(`INSERT INTO ai_prism.chat_spreadsheets (session_id, user_email, title, spec, revision) VALUES ($1, 'legacy@test.invalid', 'Old sheet', '{"sheets":[]}'::jsonb, 2)`, [sid])
    await c.query(`INSERT INTO ai_prism.chat_documents (session_id, user_email, title, markdown, revision) VALUES ($1, 'legacy@test.invalid', 'Old doc', '# hi', 1)`, [sid])
    const snap = async () => ({
      decks: (await c.query(`SELECT title, slides, meta, revision, updated_at FROM ai_prism.chat_decks ORDER BY id`)).rows,
      sheets: (await c.query(`SELECT title, spec, revision, updated_at FROM ai_prism.chat_spreadsheets ORDER BY id`)).rows,
      docs: (await c.query(`SELECT title, markdown, revision, updated_at FROM ai_prism.chat_documents ORDER BY id`)).rows,
    })
    const content = await snap()

    await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.deepEqual(await snap(), content, 'up rewrites no row (DDL only)')
    for (const t of HEADS) {
      const r = (await c.query(`SELECT version_no, head_dirty, version_phase, superseded_by FROM ai_prism.${t}`)).rows
      assert.deepEqual(r, [{ version_no: 0, head_dirty: false, version_phase: 'idle', superseded_by: null }], `${t}: legacy reads as version 0`)
    }
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM ai_prism.artifact_versions`)).rows[0].n, 0, 'no version row is invented by the migration')

    await migrateDown(c, { to: PREV(), dir: upTo(THIS), log: quiet })
    assert.deepEqual(await snap(), content, 'down keeps every head row as it was')
    await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.deepEqual(await snap(), content)
    for (const t of HEADS) assert.equal((await c.query(`SELECT version_no FROM ai_prism.${t}`)).rows[0].version_no, 0, `${t}: still legacy after up again`)
  } finally {
    await c.end().catch(() => {})
  }
})

test('aip_share_access names a share\'s grant (design §4.5): the mapping table, and nothing else', { skip: SKIP }, async () => {
  const c = await connect(`av1m_acc_${stamp}`)
  try {
    const { migrateUp } = await import('../../db/migrate.ts')
    await migrateUp(c, { dir: upTo(THIS), log: quiet })
    const acc = async (kind: string | null, mode: string | null, snap: unknown, role: string | null) =>
      (await c.query(`SELECT ai_prism.aip_share_access($1, $2, $3::jsonb, $4) AS a`, [kind, mode, snap == null ? null : JSON.stringify(snap), role])).rows[0].a
    const table: [string | null, string, unknown, string | null, string | null][] = [
      ['chat', 'snapshot', { v: 1 }, 'view', 'chat_snapshot'],
      ['chat', 'live', null, 'view', 'chat_live_view'],
      ['chat', 'live', null, 'edit', 'chat_live_edit'],
      ['chat', 'live', null, 'manage', 'chat_live_manage'],
      ['artifact', 'live', null, 'view', 'all_versions'],
      ['artifact', 'live', null, 'edit', 'edit'],
      ['artifact', 'live', null, 'manage', 'manage'],
      ['artifact', 'snapshot', { v: 2, versions: 'ref' }, 'view', 'versions'],
      ['artifact', 'snapshot', { v: 1 }, 'view', 'legacy_snapshot'],
      ['artifact', 'snapshot', { title: 'old' }, 'view', 'legacy_snapshot'],
      ['artifact', 'snapshot', null, 'view', 'legacy_snapshot'],
      // not a grant: unknown words and impossible combinations name nothing
      ['artifact', 'live', null, 'owner', null],
      ['chat', 'snapshot', null, 'edit', null],
      ['artifact', 'bogus', null, 'view', null],
      ['image', 'live', null, 'view', null],
      [null, 'live', null, 'view', null],
    ]
    for (const [kind, mode, snap, role, want] of table) assert.equal(await acc(kind, mode, snap, role), want, JSON.stringify([kind, mode, snap, role]))
    const f = (await c.query(`SELECT provolatile, prosecdef FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace AND proname = 'aip_share_access'`)).rows[0]
    assert.deepEqual(f, { provolatile: 'i', prosecdef: false }, 'IMMUTABLE, no table access, not a definer')
  } finally {
    await c.end().catch(() => {})
  }
})
