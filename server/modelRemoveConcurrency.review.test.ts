// P5 round 2 (QA): two admins removing the last two offered chat models AT THE SAME TIME must never empty the chat catalog.
// Real Postgres: the guard runs in the removal's own transaction under an advisory lock (db.removeModelOverride), so exactly one
// of two simultaneous removals wins and the other is refused with code 'last_model'. QA's first version of this test drove two
// DELETE requests with a mocked catalog read; that read no longer exists (the check moved into the transaction), so the race is
// exercised where it lives. Without a local Postgres with pgvector the test is skipped with the reason.
//   node --test server/modelRemoveConcurrency.review.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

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
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const connOpts = { host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false, connectionTimeoutMillis: 2000 }

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(connOpts)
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

const db = { ...(await import('./db/lifecycle.ts')), ...(await import('./db/modelOverrides.ts')) }
const { MODELS } = await import('./llm.ts')
const { buildUserModels } = await import('./serving.ts')

const ADMIN = `race-admin-${Date.now().toString(36)}@test.invalid`
const A = 'race-model-a'
const B = 'race-model-b'
const remainsOffered = (after: Record<string, unknown>) => buildUserModels(after as never).length > 0

async function sql(text: string, params: unknown[] = []) {
  const c = new pg.Client(connOpts)
  await c.connect()
  try {
    return (await c.query(text, params)).rows
  } finally {
    await c.end()
  }
}

// Everything this file writes is undone afterwards: the whole catalog table is put back exactly as it was (updated_at included) and the
// audit rows the removals wrote for the two race ids are deleted (admin_audit is append-only for the app role, but this file connects
// as the test superuser, like the other catalog tests).
let saved: Record<string, unknown>[] | null = null
let auditFloor: string | null = null // admin_audit high-water mark taken before the first write
async function markAudit() {
  auditFloor ??= String((await sql(`SELECT COALESCE(MAX(id), 0)::text AS n FROM admin_audit`))[0]!.n)
}
async function cleanup() {
  if (!saved) return
  await sql(`DELETE FROM model_catalog_overrides`)
  for (const r of saved) {
    await sql(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, removed, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [r.endpoint_id, r.enabled, r.display_name, r.blurb, r.sort_order, r.price_in, r.price_out, r.removed, r.updated_by, r.updated_at]
    )
  }
  await sql(`DELETE FROM admin_audit WHERE (id > $1::bigint AND action LIKE 'model_endpoints.%') OR target = ANY($2::text[])`, [auditFloor ?? '0', [A, B]])
  saved = null
  auditFloor = null
}
after(async () => {
  if (!SKIP) await cleanup()
})

test('concurrent removals cannot both remove the final offered chat model', { skip: SKIP }, async () => {
  await db.ensureSchema(ADMIN, 'tok')
  await markAudit()
  saved = await sql(`SELECT * FROM model_catalog_overrides`)
  const curatedChat = MODELS.filter((m) => (m.modality || 'chat') === 'chat').map((m) => m.id)
  for (let round = 0; round < 15; round++) {
    // every curated chat model hidden, two custom models enabled: exactly two models are offered
    await sql(`DELETE FROM model_catalog_overrides`)
    for (const id of curatedChat) await sql(`INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, false, true)`, [id])
    for (const id of [A, B]) await sql(`INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, true, false)`, [id])

    const results = await Promise.allSettled(
      [A, B].map((id) => db.removeModelOverride(ADMIN, 'tok', id, { hide: false, remainsOffered }, { admin: true }))
    )
    const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, `round ${round}: exactly one removal wins`)
    assert.equal(refused.length, 1, `round ${round}: the other is refused`)
    assert.equal((refused[0]!.reason as { code?: string }).code, 'last_model')
    const persisted = await db.listModelOverrides(ADMIN, 'tok')
    assert.ok(buildUserModels(persisted as never).length > 0, `round ${round}: at least one chat model remains offered`)
  }
})

test('a refused last-model removal writes nothing (no row change, no audit row)', { skip: SKIP }, async () => {
  await db.ensureSchema(ADMIN, 'tok')
  await markAudit()
  saved ||= await sql(`SELECT * FROM model_catalog_overrides`)
  const curatedChat = MODELS.filter((m) => (m.modality || 'chat') === 'chat').map((m) => m.id)
  await sql(`DELETE FROM model_catalog_overrides`)
  for (const id of curatedChat) await sql(`INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, false, true)`, [id])
  await sql(`INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, true, false)`, [A])
  const audits = async () => Number((await sql(`SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'model_endpoints.remove' AND target = $1`, [A]))[0]!.n)
  const before = await audits()
  await assert.rejects(db.removeModelOverride(ADMIN, 'tok', A, { hide: false, remainsOffered }, { admin: true }), (e: { code?: string }) => e.code === 'last_model')
  assert.equal((await sql(`SELECT 1 FROM model_catalog_overrides WHERE endpoint_id = $1`, [A])).length, 1, 'the row is still there')
  assert.equal(await audits(), before)
})
