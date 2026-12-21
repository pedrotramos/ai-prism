// SH1: migration 0020_sharing_hardening (up/down/up round trip) and the database-side guarantees it adds, proven as the NON-OWNER
// app role (scripts/ci/pg-roles.sql):
//   - chat_genie_conversations is per (session, space, USER): two users share a (session, space); one user cannot hold two rows;
//     a legacy row (user_email NULL) is a single row per (session, space) and does not collide with a user's;
//   - seed_chars / seed_source are nullable with a CHECK on the source;
//   - the Artifacts-tab indexes exist;
//   - a signed-in user may append project.* audit rows (and only those, only with a project target); nobody updates or deletes;
//   - down removes exactly what up added (the schema equals a database at 0018) and REFUSES while a chat holds several users' rows;
//   - up and down are idempotent.
// Scratch databases on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/sharingHardening.migration.test.ts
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

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const ANA = `sh1-ana-${stamp}@test.invalid`
const BEA = `sh1-bea-${stamp}@test.invalid`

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

const createdDbs: string[] = []
const tmpDirs: string[] = []
async function superuser(sql: string, params: unknown[] = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

function migrationsUpTo(max: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh1-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) {
    const v = Number(f.slice(0, 4))
    if (Number.isFinite(v) && v <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  }
  return dir
}

async function open(dir?: string) {
  const db = `sh1_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${db}`)
  createdDbs.push(db)
  const c = new pg.Client(opts(db))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('../../db/migrate.ts')
    const { applyAppGrants } = await import('../../db/grants.ts')
    const upOpts = { dir, log: quiet }
    await migrateUp(c, upOpts)
    const grantOpts = { role: APP_ROLE, log: quiet }
    await applyAppGrants(c, grantOpts)
  } finally {
    await c.end().catch(() => {})
  }
  const raw = new pg.Client(opts(db))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  const app = new pg.Client(opts(db, APP_ROLE))
  await app.connect()
  await app.query(`SET search_path TO ai_prism, public`)
  return {
    raw,
    app,
    async close() {
      await app.end().catch(() => {})
      await raw.end().catch(() => {})
    },
  }
}

after(async () => {
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

async function snapshot(c: pg.Client) {
  const { readSchemaCatalog } = await import('../../db/migrate.ts')
  const catalog = await readSchemaCatalog(c)
  const policies = (await c.query(`SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'ai_prism' ORDER BY 1, 2`)).rows
  const indexes = (await c.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'ai_prism' ORDER BY 1`)).rows
  return { catalog, policies, indexes }
}
/** Runs fn as the app role with the transaction identity set like withTx does; rolled back. */
async function asIdentity<T>(app: pg.Client, email: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', '', true), set_config('app.user_groups', '[]', true)`, [email ?? ''])
    return await fn(app)
  } finally {
    await app.query('ROLLBACK')
  }
}

const ABOVE_18 = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v > 18).sort((a, b) => a - b)
const FILE = '0020_sharing_hardening'

test('0020 exists, up adds the Genie user key, the seed columns and the Artifacts indexes; down removes exactly them; up again is the identity', { skip: SKIP }, async () => {
  assert.ok(fs.existsSync(path.join(MIGRATIONS, `${FILE}.up.sql`)) && fs.existsSync(path.join(MIGRATIONS, `${FILE}.down.sql`)))
  const h = await open()
  try {
    const { migrateDown, migrateUp } = await import('../../db/migrate.ts')
    const up = await snapshot(h.raw)
    for (const col of ['chat_genie_conversations.user_email', 'chat_genie_conversations.seed_chars', 'chat_genie_conversations.seed_source', 'chat_compactions.payload_free']) {
      assert.ok(up.catalog.columns.some((c: string) => c.startsWith(col)), col)
    }
    for (const ix of ['chat_genie_conversations_user_key', 'idx_chat_decks_user_updated', 'idx_chat_spreadsheets_user_updated', 'idx_chat_documents_user_updated', 'idx_chat_images_user_created']) {
      assert.ok(up.indexes.some((r: { indexname: string }) => r.indexname === ix), ix)
    }
    assert.ok(up.policies.some((p: { policyname: string }) => p.policyname === 'aipa_project_audit_insert'))
    assert.ok(!up.policies.some((p: { policyname: string }) => p.policyname === 'aips_audit_insert'), 'the aips_ prefix is left to the share tables')

    const d = await migrateDown(h.raw, { to: 18, log: quiet })
    assert.deepEqual(d.reverted, [...ABOVE_18()].reverse())
    const reference = await open(migrationsUpTo(18))
    try {
      assert.deepEqual(await snapshot(h.raw), await snapshot(reference.raw), 'after down the schema equals a database at 0018')
    } finally {
      await reference.close()
    }
    const u = await migrateUp(h.raw, { log: quiet })
    assert.deepEqual(u.applied, ABOVE_18())
    assert.deepEqual(await snapshot(h.raw), up)
  } finally {
    await h.close()
  }
})

test('0020 up and down are idempotent', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const up = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.up.sql`), 'utf8')
    const down = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.down.sql`), 'utf8')
    // 0027 (shares) is newer and its policies read chat_genie_conversations.user_email: the runner would revert it first, so do the same
    const up26 = fs.readFileSync(path.join(MIGRATIONS, '0027_shares.up.sql'), 'utf8')
    const down26 = fs.readFileSync(path.join(MIGRATIONS, '0027_shares.down.sql'), 'utf8')
    // 0030 (live sharing) sits on 0027's functions: it goes first and comes back last
    const up30 = fs.readFileSync(path.join(MIGRATIONS, '0030_live_sharing.up.sql'), 'utf8')
    const down30 = fs.readFileSync(path.join(MIGRATIONS, '0030_live_sharing.down.sql'), 'utf8')
    // 0036 (artifact versions) reads aip_my_share_ids(): it goes first and comes back last
    const up36 = fs.readFileSync(path.join(MIGRATIONS, '0036_artifact_versions.up.sql'), 'utf8')
    const down36 = fs.readFileSync(path.join(MIGRATIONS, '0036_artifact_versions.down.sql'), 'utf8')
    await h.raw.query(down36)
    await h.raw.query(down30)
    await h.raw.query(down26)
    const before = await snapshot(h.raw)
    await h.raw.query(up)
    assert.deepEqual(await snapshot(h.raw), before)
    await h.raw.query(down)
    await h.raw.query(down)
    await h.raw.query(up)
    assert.deepEqual(await snapshot(h.raw), before)
    await h.raw.query(up26)
    await h.raw.query(up30)
    await h.raw.query(up36)
  } finally {
    await h.close()
  }
})

test('Genie conversations are per (session, space, user): two users coexist, one user cannot hold two, a legacy NULL row is its own key', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const s = (await h.raw.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ANA])).rows[0].id
    // a row from before the migration: no user
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id) VALUES ($1, 'sp', 'legacy')`, [s])
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email) VALUES ($1, 'sp', 'ana', $2)`, [s, ANA])
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email) VALUES ($1, 'sp', 'bea', $2)`, [s, BEA])
    assert.equal((await h.raw.query(`SELECT count(*)::int n FROM chat_genie_conversations WHERE session_id = $1`, [s])).rows[0].n, 3)
    await assert.rejects(h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email) VALUES ($1, 'sp', 'dup', $2)`, [s, ANA]), /duplicate key|unique/)
    await assert.rejects(h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id) VALUES ($1, 'sp', 'dup2')`, [s]), /duplicate key|unique/)
    await assert.rejects(h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email) VALUES ($1, 'sp2', 'x', 'UPPER@x.y')`, [s]), /check constraint/)
    await assert.rejects(h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, seed_source) VALUES ($1, 'sp3', 'x', 'bogus')`, [s]), /check constraint/)
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, seed_chars, seed_source) VALUES ($1, 'sp4', 'x', 120, 'aux')`, [s])
  } finally {
    await h.close()
  }
})

test('down refuses while a chat holds several users\' Genie rows, naming the owner command; the command dedupes (creator first), down runs, up runs again', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const { migrateDown, migrateUp } = await import('../../db/migrate.ts')
    const { dedupeGenieConversations } = await import('../../db/dedupeGenie.ts')
    const s = (await h.raw.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ANA])).rows[0].id
    const s2 = (await h.raw.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ANA])).rows[0].id
    // chat 1: the creator's row is the OLDER one; chat 2: nobody is the creator's, the newest wins
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email, updated_at) VALUES ($1, 'sp', 'ana', $2, now() - interval '2 days'), ($1, 'sp', 'bea', $3, now())`, [s, ANA, BEA])
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email, updated_at) VALUES ($1, 'sp', 'old', $2, now() - interval '2 days'), ($1, 'sp', 'new', $3, now())`, [s2, `x-${BEA}`, `y-${BEA}`])
    await h.raw.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id) VALUES ($1, 'other-space', 'legacy-alone')`, [s])
    await assert.rejects(migrateDown(h.raw, { to: 18, log: quiet }), /dedupe-genie-conversations/)
    assert.equal((await h.raw.query(`SELECT count(*)::int n FROM chat_genie_conversations`)).rows[0].n, 5, 'a refused rollback deletes nothing')

    // the command refuses without owner rights (the app role does not own the tables) and changes nothing
    await assert.rejects(dedupeGenieConversations(h.app, { log: { log() {} } }), /does not own/)
    assert.equal((await h.raw.query(`SELECT count(*)::int n FROM chat_genie_conversations`)).rows[0].n, 5)

    const r = await dedupeGenieConversations(h.raw, { log: { log() {} } })
    assert.deepEqual(r, { groups: 2, removed: 2 })
    const kept = (await h.raw.query(`SELECT session_id::text, space_id, conversation_id FROM chat_genie_conversations ORDER BY conversation_id`)).rows
    assert.deepEqual(kept.map((x) => x.conversation_id), ['ana', 'legacy-alone', 'new'])
    // FORCE row level security is back on both tables
    const force = (await h.raw.query(`SELECT relname, relforcerowsecurity FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname IN ('chat_genie_conversations', 'chat_sessions') ORDER BY 1`)).rows
    assert.deepEqual(force.map((x) => x.relforcerowsecurity), [true, true])
    assert.deepEqual(await dedupeGenieConversations(h.raw, { log: { log() {} } }), { groups: 0, removed: 0 }, 'idempotent')

    const d = await migrateDown(h.raw, { to: 18, log: quiet })
    assert.ok(d.reverted.includes(20))
    const u = await migrateUp(h.raw, { log: quiet })
    assert.ok(u.applied.includes(20))
  } finally {
    await h.close()
  }
})

test('aipa_project_audit_insert: a member appends project.* rows for HIS project only; nothing else, nobody updates or deletes', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const mine = Number((await h.raw.query(`INSERT INTO projects (name, created_by) VALUES ('mine', $1) RETURNING id`, [ANA])).rows[0].id)
    const theirs = Number((await h.raw.query(`INSERT INTO projects (name, created_by) VALUES ('theirs', $1) RETURNING id`, [BEA])).rows[0].id)
    await h.raw.query(`INSERT INTO project_members (project_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'owner', $2), ($3, 'user', $4, 'owner', $4) ON CONFLICT DO NOTHING`, [mine, ANA, theirs, BEA])
    const ins = (c: pg.Client, action: string, target: string | null, details = '{}') => c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('h', $1, $2, $3::jsonb)`, [action, target, details])
    const denied = (email: string | null, action: string, target: string | null, details?: string) =>
      assert.rejects(
        asIdentity(h.app, email, async (c) => {
          await ins(c, action, target, details)
        }),
        /row-level security/,
        `${email ?? 'nobody'} ${action} ${target}`
      )
    for (const a of ['project.member_add', 'project.member_role', 'project.member_remove', 'project.session_attach', 'project.session_detach']) {
      await asIdentity(h.app, ANA, async (c) => {
        await ins(c, a, `project:${mine}`)
      })
    }
    await denied(ANA, 'project.member_add', `project:${theirs}`) // a project he is not in
    await denied(ANA, 'project.member_add', 'project:999999') // a project that does not exist
    await denied(ANA, 'settings.update', `project:${mine}`) // not a project action
    await denied(ANA, 'project.delete', `project:${mine}`) // not one of the five
    await denied(ANA, 'project.member_add', null) // no target
    await denied(ANA, 'project.member_add', 'app_settings') // not a project target
    // a malformed target is refused by the policy, never by a cast error
    for (const t of ['project:abc', `project:${mine}x`, `x project:${mine}`, 'project:', 'project:99999999999999999999', `project:${mine};`]) await denied(ANA, 'project.member_add', t)
    // details over 2 KB
    await denied(ANA, 'project.member_add', `project:${mine}`, JSON.stringify({ pad: 'x'.repeat(3000) }))
    await denied(null, 'project.member_add', `project:${mine}`)
    // a member who just left cannot write for the project any more (the app writes the leave row BEFORE the delete)
    await h.raw.query(`DELETE FROM project_members WHERE project_id = $1 AND principal = $2`, [mine, ANA])
    await denied(ANA, 'project.member_remove', `project:${mine}`)
    // append-only: a user cannot read, update or delete the trail
    await h.raw.query(`INSERT INTO admin_audit (actor_hash, action, target) VALUES ('h', 'project.member_add', 'project:9')`)
    await asIdentity(h.app, ANA, async (c) => {
      assert.equal((await c.query(`SELECT 1 FROM admin_audit`)).rows.length, 0, 'a non-admin reads nothing')
    })
    for (const sql of [`UPDATE admin_audit SET action = 'x' WHERE target = 'project:9'`, `DELETE FROM admin_audit WHERE target = 'project:9'`]) {
      await assert.rejects(
        asIdentity(h.app, ANA, async (c) => {
          await c.query(sql)
        }),
        /permission denied|row-level security/,
        sql
      )
    }
  } finally {
    await h.close()
  }
})

test('D84 audit integrity: a project member or outsider cannot forge a project audit row', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const attempt = async (email: string) => {
      try {
        await asIdentity(h.app, email, async (c) => {
          await c.query(
            `INSERT INTO admin_audit (actor_hash, action, target, details)
             VALUES ('forged-actor-hash', 'project.member_remove', 'project:999999',
                     '{"kind":"member","count":999,"email":"victim@example.test"}'::jsonb)`
          )
        })
        return 'accepted'
      } catch (e) {
        if (/row-level security/.test((e as Error).message)) return 'denied'
        throw e
      }
    }

    assert.deepEqual([await attempt(ANA), await attempt(BEA)], ['denied', 'denied'])
  } finally {
    await h.close()
  }
})
