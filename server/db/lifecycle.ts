import { runInIdentityTx, withSchemaClient, withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { migrateUp } from './migrate.ts'
import { recordBootstrapAdminSeeds } from '../audit.ts'
import { logger } from '../log.ts'

// Boot-time and keep-alive entry points that used to live in server/db.ts (RS-15).
// Connection identity, pooling and TLS live in ./pool.ts; feature queries in ./<feature>.ts.

// Keep-alive for scale to zero: a visible tab pings GET /api/keepalive every few
// minutes, and this runs one `SELECT 1` so the endpoint doesn't suspend under a
// user who is still looking at the app. Throttled per process: at most one query
// per DB_KEEPALIVE_MIN_INTERVAL_MS however many tabs ping. Returns whether a
// query ran. Uses the same pool/identity as every other query (token rotation
// semantics unchanged); a failure resets the throttle so the next ping retries.
export const DB_KEEPALIVE_MIN_INTERVAL_MS = 3 * 60 * 1000
let lastKeepAliveAt = 0
export async function touchDatabase(userEmail: Ident, userToken: Ident, { now = Date.now(), minIntervalMs = DB_KEEPALIVE_MIN_INTERVAL_MS } = {}) {
  if (now - lastKeepAliveAt < minIntervalMs) return false
  lastKeepAliveAt = now
  try {
    await withTx(userEmail, userToken, (c: DbClient) => c.query('SELECT 1'))
  } catch (e) {
    lastKeepAliveAt = 0
    throw e
  }
  return true
}

// Schema: versioned SQL migrations (server/migrations/NNNN_<name>.{up,down}.sql)
// applied by server/db/migrate.js under a Postgres advisory lock, recorded in
// schema_migrations. Steady state is two cheap SELECTs and no lock. A database
// with the complete 1.4 schema is recorded as version 1 without re-running DDL.
// Never add DDL here: write a new migration file instead (docs/operations.md).
// Returns migrateUp's result; `deferred` non-empty = retry later (ensureReady).
// After the migrations: the audit row of the deploy's first-admin seed (W2-17,
// server/audit.js recordBootstrapAdminSeeds), which bundle/auto_config.py
// cannot write (it runs before 0007 exists). Admin flag, no user identity; a
// failure is logged and never fails the schema step (the next boot retries).
export async function ensureSchema(userEmail: Ident, userToken: Ident) {
  return withSchemaClient(userEmail, userToken, async (c: DbClient) => {
    const result = await migrateUp(c)
    try {
      const n = await runInIdentityTx(c, '', { admin: true }, (tc: DbClient) => recordBootstrapAdminSeeds(tc))
      if (n) logger.info(`admin audit: recorded ${n} first-admin seed grant(s) of the deploy`)
    } catch (e) {
      logger.warn('admin audit: could not record the first-admin seed grant (retried at the next boot)', { err: e })
    }
    return result
  })
}
