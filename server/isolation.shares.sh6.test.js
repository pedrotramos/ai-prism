// Who besides a share's creator sees or revokes it, proven AT THE DATABASE (ui-polish-r3 SH6, migration 0029_share_owner_admin;
// arch review of SH5, #10 and F3). Raw SQL as the app role (ai_prism_app: not the owner, no BYPASSRLS), identity set as withTx does.
//
//   F3   the creator of a chat reads (metadata plus snapshot) and REVOKES a snapshot of it that a project manager created; she changes
//        nothing else (no expiry, no title, no recipients) and nobody else gains anything;
//   #10  the admin lists and revokes through two SECURITY DEFINER functions only: metadata columns (no title, no token, no snapshot),
//        gated on the admin flag; a non-admin gets no rows / false; there is NO admin SELECT policy on shares (the flag alone reads nothing).
//
//   node --test server/isolation.shares.sh6.test.js
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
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
const who = (n) => `sh6-${n}-${stamp}@test.invalid`
const OWNER = who('owner') // creator of the chats
const PM = who('pmanage') // project manager: creates the snapshot of OWNER's project chat
const VIEWER = who('view') // recipient
const STRANGER = who('stranger')
const ADMIN = who('admin')

function opts(database, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}
async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1)`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {} }
const createdDbs = []
async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

let DB
let raw
let app
const fx = {}

before(async () => {
  if (SKIP) return
  const name = `sh6_db_${stamp}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  DB = name
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  } finally {
    await c.end().catch(() => {})
  }
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  app = new pg.Client(opts(DB, APP_ROLE))
  await app.connect()
  await app.query(`SET search_path TO ai_prism, public`)
  await seed()
})
after(async () => {
  await app?.end().catch(() => {})
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
let tokenSeq = 0
const token = () => `T${String(++tokenSeq).padStart(5, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)

async function seedShare({ mode = 'snapshot', sessionId, by, expires = '30 days', revoked = false, recipients = [] }) {
  const snapshot = mode === 'snapshot' ? JSON.stringify({ v: 1, messages: [{ role: 'user', content: 'SECRET-SNAPSHOT-TEXT' }], artifacts: [], images: [] }) : null
  const id = String(
    (
      await q(
        `INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, revoked_at, snapshot)
         VALUES ($1, $2, 'chat', $3, 'SECRET-TITLE', $4, now() + $5::interval, $6, $7::jsonb) RETURNING id`,
        [token(), mode, sessionId, by, expires, revoked ? new Date() : null, snapshot]
      )
    )[0].id
  )
  for (const p of recipients) await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', $3)`, [id, p, by])
  return id
}

async function seed() {
  const p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [OWNER]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage')`, [p, PM])
  fx.proj = String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'project chat', 'm', $2) RETURNING id`, [OWNER, p]))[0].id)
  fx.mine = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'mine', 'm') RETURNING id`, [OWNER]))[0].id)
  fx.strangers = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'theirs', 'm') RETURNING id`, [STRANGER]))[0].id)
  // PM snapshots OWNER's project chat; OWNER snapshots her personal chat; STRANGER snapshots his
  fx.byPm = await seedShare({ sessionId: fx.proj, by: PM, recipients: [VIEWER] })
  fx.byOwner = await seedShare({ sessionId: fx.mine, by: OWNER, recipients: [VIEWER] })
  fx.byStranger = await seedShare({ sessionId: fx.strangers, by: STRANGER, recipients: [VIEWER] })
  fx.expired = await seedShare({ sessionId: fx.mine, by: OWNER, expires: '-1 hour' })
  fx.revoked = await seedShare({ sessionId: fx.mine, by: OWNER, revoked: true })
}

async function asIdentity(email, fn, { admin = false } = {}) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', '[]', true)`, [email, admin ? 'on' : 'off'])
    const guarded = {
      async query(sql, params) {
        await app.query('SAVEPOINT sp')
        try {
          const r = await app.query(sql, params)
          await app.query('RELEASE sp')
          return r
        } catch (e) {
          await app.query('ROLLBACK TO sp')
          throw e
        }
      },
    }
    return await fn(guarded)
  } finally {
    await app.query('ROLLBACK')
  }
}
const ids = (r) => r.rows.map((x) => String(x.id)).sort()

// ---- F3: the chat's creator and a snapshot somebody else made of it -------------------------------------------------

test('F3: the creator of a project chat reads (metadata and snapshot) a snapshot a manager made of it; a stranger and an unrelated user do not', { skip: SKIP }, async () => {
  await asIdentity(OWNER, async (c) => {
    const r = await c.query(`SELECT id, created_by, snapshot FROM shares WHERE id = $1`, [fx.byPm])
    assert.equal(r.rows.length, 1, 'the chat creator reads it')
    assert.equal(r.rows[0].created_by, PM)
    assert.ok(JSON.stringify(r.rows[0].snapshot).includes('SECRET-SNAPSHOT-TEXT'), 'her own chat’s content')
    assert.equal((await c.query(`SELECT 1 FROM shares WHERE id = $1`, [fx.byStranger])).rows.length, 0, 'never somebody else’s chat')
  })
  await asIdentity(STRANGER, async (c) => {
    assert.equal((await c.query(`SELECT 1 FROM shares WHERE id = $1`, [fx.byPm])).rows.length, 0)
    assert.equal((await c.query(`SELECT 1 FROM shares WHERE id = $1`, [fx.byOwner])).rows.length, 0)
  })
})

test('F3: the creator revokes it, and ONLY revokes it: no expiry change, no other column, no recipients, no delete, no insert', { skip: SKIP }, async () => {
  await asIdentity(OWNER, async (c) => {
    await assert.rejects(c.query(`UPDATE shares SET expires_at = now() + interval '90 days' WHERE id = $1`, [fx.byPm]), /only the share's creator changes its expiry|row-level security|permission/)
    await assert.rejects(c.query(`UPDATE shares SET title = 'x' WHERE id = $1`, [fx.byPm]), /changes only its expiry and its revocation/)
    await assert.rejects(c.query(`UPDATE shares SET snapshot = '{}'::jsonb WHERE id = $1`, [fx.byPm]))
    assert.equal((await c.query(`DELETE FROM shares WHERE id = $1`, [fx.byPm])).rowCount, 0, 'no delete of a share she did not create')
    assert.equal((await c.query(`UPDATE share_recipients SET role = 'view' WHERE share_id = $1`, [fx.byPm])).rowCount, 0)
    assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1`, [fx.byPm])).rowCount, 0, 'no recipient removal either')
    await assert.rejects(c.query(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ($1, 'snapshot', 'chat', $2, 't', $3, now() + interval '1 day', '{"v":1}'::jsonb)`, [token(), fx.proj, PM]))
    const r = await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1 RETURNING revoked_at`, [fx.byPm])
    assert.equal(r.rowCount, 1)
    assert.ok(r.rows[0].revoked_at)
  })
  assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [fx.byPm]))[0].revoked_at, null, 'rolled back: the fixture stays')
})

test('F3: nobody else revokes it: a stranger, the recipient, and the owner of another chat update 0 rows', { skip: SKIP }, async () => {
  for (const email of [STRANGER, VIEWER]) {
    await asIdentity(email, async (c) => {
      assert.equal((await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [fx.byPm])).rowCount, 0, email)
      assert.equal((await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [fx.byOwner])).rowCount, 0, email)
    })
  }
  await asIdentity(OWNER, async (c) => assert.equal((await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [fx.byStranger])).rowCount, 0, 'another user’s chat'))
})

test('F3 audit: the source owner cannot forge a non-revoke event for the manager’s share', { skip: SKIP }, async () => {
  await assert.rejects(
    asIdentity(OWNER, async (c) => {
      await c.query(
        `INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('probe', 'share.create', $1, '{}'::jsonb)`,
        [`share:${fx.byPm}`]
      )
    })
  )
})

test('F3 audit: the source owner audits her OWN revoke of the manager’s share, and no other action names it; an unrelated user names nothing', { skip: SKIP }, async () => {
  const audit = (c, action, target) => c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('probe', $1, $2, '{}'::jsonb)`, [action, target])
  await asIdentity(OWNER, async (c) => {
    await audit(c, 'share.revoke', `share:${fx.byPm}`) // admitted: the one action she performs on it
    for (const action of ['share.create', 'share.recipient_add', 'share.recipient_role', 'share.recipient_remove', 'share.leave', 'share.expiry_change', 'share.fork', 'share.view', 'share.denied']) {
      await assert.rejects(audit(c, action, `share:${fx.byPm}`), /row-level security/, action)
    }
    await audit(c, 'share.revoke', `share:${fx.byOwner}`) // her own share keeps every action through the 0027 predicate
    await audit(c, 'share.expiry_change', `share:${fx.byOwner}`)
    await assert.rejects(audit(c, 'share.revoke', `share:${fx.byStranger}`), /row-level security/, 'a share of a chat she did not create')
  })
  for (const email of [STRANGER, VIEWER]) {
    await asIdentity(email, async (c) => {
      if (email === STRANGER) await assert.rejects(audit(c, 'share.revoke', `share:${fx.byPm}`), /row-level security/, 'an unrelated user')
      else await audit(c, 'share.view', `share:${fx.byPm}`) // a recipient still audits her view: the 0027 predicate is unchanged
    })
  }
})

test('the share’s own creator still changes the expiry (the guard only narrows a non-creator)', { skip: SKIP }, async () => {
  await asIdentity(PM, async (c) => {
    assert.equal((await c.query(`UPDATE shares SET expires_at = now() + interval '10 days' WHERE id = $1`, [fx.byPm])).rowCount, 1)
  })
  await asIdentity(OWNER, async (c) => {
    assert.equal((await c.query(`UPDATE shares SET expires_at = now() + interval '10 days' WHERE id = $1`, [fx.byOwner])).rowCount, 1)
  })
})

// ---- #10: the admin functions ---------------------------------------------------------------------------------------

test('there is NO admin policy on shares: the admin flag alone reads nothing of other people’s shares', { skip: SKIP }, async () => {
  await asIdentity(ADMIN, async (c) => {
    assert.equal((await c.query(`SELECT 1 FROM shares`)).rows.length, 0)
    assert.equal((await c.query(`SELECT 1 FROM share_recipients`)).rows.length, 0)
    assert.equal((await c.query(`UPDATE shares SET revoked_at = now()`)).rowCount, 0)
  }, { admin: true })
  const pol = await q(`SELECT polname FROM pg_policy WHERE polrelid = 'ai_prism.shares'::regclass ORDER BY 1`)
  assert.deepEqual(pol.map((p) => p.polname), ['aips_delete', 'aips_insert', 'aips_maint_delete', 'aips_maint_read', 'aips_read', 'aips_source_owner_read', 'aips_source_owner_revoke', 'aips_update'])
})

test('aip_admin_list_shares_v2: an admin gets metadata columns only, for active shares, newest first, as a keyset page', { skip: SKIP }, async () => {
  await asIdentity(ADMIN, async (c) => {
    const r = await c.query(`SELECT * FROM aip_admin_list_shares_v2(101, NULL, NULL, 'active', NULL)`)
    assert.deepEqual(Object.keys(r.rows[0]).sort(), ['artifact_id', 'artifact_kind', 'created_at', 'created_by', 'expires_at', 'id', 'kind', 'last_viewed_at', 'mode', 'recipients', 'recipients_total', 'revoked_at', 'status', 'version_nos'])
    assert.ok(!JSON.stringify(r.rows).includes('SECRET'), 'no title, no snapshot')
    assert.deepEqual(ids(r), [fx.byPm, fx.byOwner, fx.byStranger].sort(), 'active only: the expired and the revoked are not listed')
    assert.equal(r.rows.find((x) => String(x.id) === fx.byPm).recipients_total, 1)
    for (let i = 1; i < r.rows.length; i++) assert.ok(new Date(r.rows[i - 1].created_at) >= new Date(r.rows[i].created_at), 'newest first')
    // the cursor carries the timestamp as text at microsecond precision (a JS Date would cut it to milliseconds)
    const first = (await c.query(`SELECT id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts FROM aip_admin_list_shares_v2(1, NULL, NULL, 'active', NULL)`)).rows
    assert.equal(first.length, 1)
    const next = (await c.query(`SELECT * FROM aip_admin_list_shares_v2(10, $1::timestamptz, $2::bigint, 'active', NULL)`, [first[0].ts, first[0].id])).rows
    assert.ok(next.length >= 2 && !next.some((x) => String(x.id) === String(first[0].id)))
  }, { admin: true })
})

test('aip_admin_list_shares_v2 and aip_admin_revoke_share_v2 called by a NON-admin (or with no identity) return nothing and change nothing', { skip: SKIP }, async () => {
  for (const [email, admin] of [[STRANGER, false], [OWNER, false], [PM, false], ['', true]]) {
    await asIdentity(email, async (c) => {
      assert.equal((await c.query(`SELECT * FROM aip_admin_list_shares_v2(101, NULL, NULL, 'active', NULL)`)).rows.length, 0, `${email || '(none)'} admin=${admin}`)
      assert.equal((await c.query(`SELECT revoked AS ok FROM aip_admin_revoke_share_v2($1, 'because')`, [fx.byStranger])).rows[0].ok, false)
    }, { admin })
  }
  assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [fx.byStranger]))[0].revoked_at, null)
})

test('aip_admin_revoke_share_v2: an admin revokes (revoked_at only, through the guard); a second call, an unknown id and a revoked share answer false', { skip: SKIP }, async () => {
  await asIdentity(ADMIN, async (c) => {
    assert.equal((await c.query(`SELECT revoked AS ok FROM aip_admin_revoke_share_v2($1, 'because')`, [fx.byStranger])).rows[0].ok, true)
    assert.equal((await c.query(`SELECT revoked AS ok FROM aip_admin_revoke_share_v2($1, 'because')`, [fx.byStranger])).rows[0].ok, false, 'idempotent: nothing left to revoke')
    assert.equal((await c.query(`SELECT revoked AS ok FROM aip_admin_revoke_share_v2($1, 'because')`, [fx.revoked])).rows[0].ok, false)
    assert.equal((await c.query(`SELECT revoked AS ok FROM aip_admin_revoke_share_v2(999999999, 'because')`)).rows[0].ok, false)
    assert.ok(!(await c.query(`SELECT * FROM aip_admin_list_shares_v2(101, NULL, NULL, 'active', NULL)`)).rows.some((x) => String(x.id) === fx.byStranger), 'gone from the list')
  }, { admin: true })
  // the revoke changed that column and no other (fixture check as superuser, inside one transaction we roll back)
  await raw.query('BEGIN')
  try {
    await raw.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'on', true)`, [ADMIN])
    const before = (await raw.query(`SELECT token, title, snapshot, expires_at, created_by FROM shares WHERE id = $1`, [fx.byOwner])).rows[0]
    await raw.query(`SELECT * FROM aip_admin_revoke_share_v2($1, 'because')`, [fx.byOwner])
    const after = (await raw.query(`SELECT token, title, snapshot, expires_at, created_by, revoked_at FROM shares WHERE id = $1`, [fx.byOwner])).rows[0]
    assert.ok(after.revoked_at)
    assert.deepEqual({ ...after, revoked_at: undefined }, { ...before, revoked_at: undefined })
  } finally {
    await raw.query('ROLLBACK')
  }
})

test('the two admin functions are SECURITY DEFINER with a pinned search_path, owned by the table owner', { skip: SKIP }, async () => {
  const r = await q(
    `SELECT p.proname, p.prosecdef, p.proconfig::text AS cfg, pg_get_userbyid(p.proowner) = pg_get_userbyid(c.relowner) AS owner_ok
       FROM pg_proc p, pg_class c WHERE p.pronamespace = 'ai_prism'::regnamespace AND c.oid = 'ai_prism.shares'::regclass
        AND p.proname IN ('aip_admin_list_shares_v2', 'aip_admin_revoke_share_v2') ORDER BY 1`
  )
  assert.equal(r.length, 2)
  for (const f of r) {
    assert.equal(f.prosecdef, true, f.proname)
    assert.match(f.cfg, /search_path=ai_prism, pg_temp/, f.proname)
    assert.equal(f.owner_ok, true, f.proname)
  }
})
