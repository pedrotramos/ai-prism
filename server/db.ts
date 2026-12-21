import { runInIdentityTx, withSchemaClient, withTx } from './db/pool.ts'
import type { DbClient, Ident } from './db/pool.ts'
import { migrateUp } from './db/migrate.ts'
import { recordAdminAction, recordBootstrapAdminSeeds } from './audit.ts'
import { logger } from './log.ts'

// Connection identity, pooling, TLS, the search path and the SQL entry points
// live in server/db/pool.js; re-exported here so every importer keeps its names.
// New feature queries go in server/db/<feature>.js using withTx: every query
// runs in a transaction that carries the caller's identity for row-level
// security (app.user_email; app.is_admin only when an admin route passes
// { admin: true }). See server/migrations/0003_rls.up.sql.
// Admin mutations (admins, MCP catalog, tool policy, template scope, global
// templates and skills, model overrides) write their admin_audit row inside
// the same transaction (recordAdminAction, server/audit.js; W2-5), only when
// the mutation changed something.
// The SP's grants are no longer applied per request (W1-5): the deploying
// identity runs `node scripts/migrate.mjs grants` (server/db/grants.js).
export {
  APP_SCHEMA,
  APP_SEARCH_PATH,
  appServiceToken,
  PG_POOL_IDLE_TIMEOUT_DEFAULT_MS,
  pgPoolIdleTimeoutMs,
  pgSslOptions,
  warnIfUnverifiedTls,
  rememberGrantsCaller,
  runAppGrantsFromApp,
  withSchemaClient,
  withTx,
} from './db/pool.ts'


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


// Temporary barrel (RS-9): the feature queries moved to server/db/<feature>.ts,
// cut-paste only; RS-15 rewrites the importers and deletes these re-exports.
export * from './db/genieSeed.ts'
export * from './db/chartCandidates.ts'
export * from './db/sessions.ts'
export * from './db/search.ts'
export * from './db/messages.ts'
export * from './db/deckTemplates.ts'
export * from './db/admins.ts'
export * from './db/modelOverrides.ts'
export * from './db/usageLedger.ts'
export * from './db/mcpConnections.ts'
export * from './db/skills.ts'
export * from './db/decks.ts'
export * from './db/spreadsheets.ts'
export * from './db/documents.ts'
export * from './db/images.ts'
export * from './db/toolPolicy.ts'
export * from './db/mcpCatalog.ts'
export type { StudioSource, StudioWriteOpts } from './db/_internal.ts'
