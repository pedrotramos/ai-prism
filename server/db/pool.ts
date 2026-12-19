// Connection identity, pooling and the SP grants for Lakebase, moved out of
// server/db.js unchanged so the schema runner (server/db/migrate.js) and the
// feature query modules (server/db/<feature>.js) share one entry point:
// withTx (every query) / withSchemaClient (the migration runner). server/db.js
// re-exports the public names from here.
import fs from 'node:fs'
import pg from 'pg'
import { logger, consoleLogger } from '../log.ts'
import { scheduleGrantCallbackLockName, scheduleGrantLockName } from '../lockKeys.ts'

const { Client, Pool } = pg

/**
 * What a query callback uses of its connection: `query` only (a pooled client, a one-shot one or a
 * narrower test double all fit). pg rows are untyped, hence `any[]`.
 */
export type DbClient = {
  query(sql: any, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> // any: pg rows are untyped; a pg QueryConfig object is accepted too
}
/** What an app-grants run reports (`skipped` when the run is a no-op by design). */
/**
 * What a transaction callback resolves to. The importers (retention, memory, the routes) shape it from
 * their own SQL and narrow it themselves, so it stays `any` until they are typed; an exported wrapper
 * that returns `Promise<T>` would make their untyped-union returns fail to narrow.
 */
export type TxResult = any // any: see above
export type GrantsRun = { skipped?: string; revokedHandoff?: boolean; handoffOpen?: boolean; defaultPrivileges?: boolean }
/** A caller identity as the routes hand it over (e-mail and token can be missing in local dev). */
export type Ident = string | null | undefined
type Env = Record<string, string | undefined>
type Logger = { log: (...a: unknown[]) => void; warn: (...a: unknown[]) => void }
type TxOpts = { admin?: boolean; groups?: unknown }

// ---- connection identity ----------------------------------------------------
// Preferred: the APP's service principal (Databricks Apps inject
// DATABRICKS_CLIENT_ID/SECRET). One PG role serves every signed-in user — this
// is what makes the app truly multi-user (workspace users don't get Lakebase PG
// roles of their own) and what lets admins publish global templates every user
// can read. Per-user isolation is enforced BY THE DATABASE (W2-1, migration
// 0003): FORCE ROW LEVEL SECURITY on every app table, and withTx below sets the
// caller's identity (app.user_email) and the admin flag (app.is_admin) for each
// transaction. The SP owns no table and has no BYPASSRLS. The user_email WHERE
// clauses stay in the queries as defence in depth. Requires the SP's Postgres role to exist:
// the deploy job (bundle/auto_config.py) creates it on the Lakebase "Autoscaling"
// product via the databricks_auth extension —
//   SELECT databricks_create_role('<DATABRICKS_CLIENT_ID>', 'SERVICE_PRINCIPAL')
// — and `node scripts/migrate.mjs grants` (server/db/grants.js), run by the
// deploying identity, gives it least-privilege DML on the ai_prism schema.
// Fallback: the caller's own identity + OBO token as password, ONLY when the SP
// cannot log in or reach the database. A failed SP login only disables the SP
// path temporarily (never a permanent latch). A "permission denied" (42501) on
// the SP is NOT a login problem: it keeps the SP identity (see spErrorAction).
const SP_RETRY_MS = 5 * 60 * 1000
let spToken: { value: string | null; exp: number } = { value: null, exp: 0 }

function oidcHost() {
  let h = process.env.DATABRICKS_HOST || ''
  if (h && !h.startsWith('http')) h = `https://${h}`
  return h
}

async function spAccessToken(): Promise<string> {
  if (spToken.value && Date.now() < spToken.exp - 120_000) return spToken.value
  const res = await fetch(`${oidcHost()}/oidc/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'all-apis',
      client_id: process.env.DATABRICKS_CLIENT_ID as string, // callers check both are set
      client_secret: process.env.DATABRICKS_CLIENT_SECRET as string,
    }),
  })
  if (!res.ok) throw new Error(`sp token: HTTP ${res.status}`)
  const d = (await res.json()) as { access_token: string; expires_in?: number }
  spToken = { value: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 }
  return spToken.value as string
}

// ---- Lakebase host resolution (cloud-agnostic, no hardcoded PGHOST) ----------
// The app learns its Lakebase host from the `lakebase` app resource: the runtime
// injects the endpoint PATH as PG_ENDPOINT (value_from: lakebase in app.yaml /
// databricks.yml). We resolve that path -> host once via the REST API using the
// SP token, and cache it for the process. Local dev can still set PGHOST directly.
//
// Why not just an env host? A nested bundle ref (${...status.hosts.host}) does NOT
// resolve into app config, and a hardcoded host silently points the app at the
// wrong cloud's Lakebase (login fails with SQLSTATE 28000). The endpoint path,
// injected by the platform, is the reliable per-workspace handle.
let resolvedPgHost: string | null = null
async function lakebaseHost(): Promise<string> {
  // explicit override wins: PGHOST is set directly for local dev, and is ALSO
  // auto-injected by the `lakebase` app resource — so in production this returns
  // immediately without an API call. The PG_ENDPOINT path below is the fallback.
  if (process.env.PGHOST) return process.env.PGHOST
  if (resolvedPgHost) return resolvedPgHost
  // endpoint path from the injected app resource, or derived from defaults the
  // bundle creates (project = app name; default branch "production"; endpoint
  // "primary" — see databricks.yml postgres_projects/postgres_endpoints).
  let endpointPath = process.env.PG_ENDPOINT
  if (!endpointPath) {
    const proj = process.env.DATABRICKS_APP_NAME || 'ai-prism'
    endpointPath = `projects/${proj}/branches/production/endpoints/primary`
  }
  const token = await spAccessToken()
  const res = await fetch(`${oidcHost()}/api/2.0/postgres/${endpointPath}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`lakebase endpoint lookup ${endpointPath}: HTTP ${res.status}`)
  const d = (await res.json()) as { status?: { hosts?: { host?: string } } } | null
  const host = d?.status?.hosts?.host
  if (!host) throw new Error(`lakebase endpoint ${endpointPath}: no status.hosts.host`)
  resolvedPgHost = host
  return host
}

// The APP's own OAuth token (service principal, all-apis scope). Used for
// app-owned storage that must not depend on a per-user OAuth scope/consent —
// notably the generated-image UC Volume (see imageStore.js). Returns null when
// the app isn't running with SP credentials (local dev without them), so the
// caller can fall back to the user's OBO token. Per-user ISOLATION is NOT the
// storage identity's job here: the image rows that point at the files are
// owner-scoped by row-level security (see the module header).
export async function appServiceToken(): Promise<string | null> {
  if (!process.env.DATABRICKS_CLIENT_ID || !process.env.DATABRICKS_CLIENT_SECRET) return null
  try {
    return await spAccessToken()
  } catch {
    return null
  }
}

// TLS to Postgres (SECURITY.md, "TLS for Postgres"). Default: encrypted AND the
// server chain verified against Node's trust store (C-08). Lakebase presents a
// publicly trusted certificate (Let's Encrypt, checked live on a Lakebase
// Autoscaling endpoint and its pooler host), so no CA has to be bundled.
//   PG_SSL_CA                    PEM of a CA to pin (inline, or a path to the file)
//   PGSSL_ALLOW_UNVERIFIED=1     the explicit opt-out: encrypted, NOT verified.
//                                Logs one warning at boot (warnIfUnverifiedTls)
//   PG_SSL_VERIFY=0 /            the older diagnostic switches; an explicit off in
//   PG_SSL_REJECT_UNAUTHORIZED=0 either one is the same opt-out
// PG_SSL_VERIFY=1 / PG_SSL_REJECT_UNAUTHORIZED=1 are still accepted (they are the default now).
const ON = ['1', 'true', 'yes', 'on']
const OFF = ['0', 'false', 'no', 'off']
function allowsUnverified(env: Env): boolean {
  if (ON.includes(String(env.PGSSL_ALLOW_UNVERIFIED ?? '').trim().toLowerCase())) return true
  const knobs = [env.PG_SSL_VERIFY, env.PG_SSL_REJECT_UNAUTHORIZED].map((k) => String(k ?? '').trim().toLowerCase()).filter(Boolean)
  return knobs.some((k) => OFF.includes(k))
}
export function pgSslOptions(env: Env = process.env): false | { ca?: string; rejectUnauthorized: boolean } {
  const sslMode = String(env.PGSSLMODE || 'require').toLowerCase()
  if (['disable', 'disabled', 'false', '0'].includes(sslMode)) return false
  const value = String(env.PG_SSL_CA || '')
  const trimmed = value.trim()
  const ca = !trimmed ? null : trimmed.startsWith('-----BEGIN') ? value : fs.readFileSync(trimmed, 'utf8')
  const rejectUnauthorized = !allowsUnverified(env)
  return ca ? { ca, rejectUnauthorized } : { rejectUnauthorized }
}

let unverifiedTlsWarned = false
/** Logs, once per process, that the Postgres server certificate is not verified. Returns true when it logged. */
export function warnIfUnverifiedTls(env: Env = process.env, log: { warn(msg: string): unknown } = logger): boolean {
  if (unverifiedTlsWarned) return false
  const opts = pgSslOptions(env)
  if (!opts || opts.rejectUnauthorized) return false
  unverifiedTlsWarned = true
  log.warn(
    'Postgres TLS is encrypted but the server certificate is NOT verified (PGSSL_ALLOW_UNVERIFIED / PG_SSL_VERIFY=0). ' +
      'An attacker on the network path could impersonate the database. Remove the opt-out unless you are diagnosing a certificate problem.'
  )
  return true
}

// At boot (module load, before any connection), like the audit-key warning. A bad
// PG_SSL_CA path is not this warning's business: it fails on the first connection as before.
try {
  warnIfUnverifiedTls()
} catch {
  /* surfaced by pgSslOptions() when connecting */
}

// ---- schema ------------------------------------------------------------------
// The app's tables live in the dedicated `ai_prism` schema (migration 0002);
// pgvector stays in `public`, so the path is `ai_prism, public`. Set ONCE per
// physical connection (pool 'connect' hook / one-shot client), never per query,
// and as a plain SET rather than the `options` startup parameter, which some
// Postgres poolers reject. Before 0002 runs the `ai_prism` schema does not exist
// and the same path resolves to `public`.
export const APP_SCHEMA = 'ai_prism'
export const APP_SEARCH_PATH = 'ai_prism, public'
const SET_SEARCH_PATH = `SET search_path TO ${APP_SEARCH_PATH}`

export async function setAppSearchPath(client: DbClient): Promise<void> {
  await client.query(SET_SEARCH_PATH)
}

function withAppSearchPath(pool: pg.Pool, label: string): pg.Pool {
  // node-postgres queues queries per client, so this SET runs before the first
  // query of whoever acquired the new connection
  pool.on('connect', (client: pg.PoolClient) => {
    client.query(SET_SEARCH_PATH).catch((e) => logger.warn(`${label}: could not set search_path`, { err: e }))
  })
  return pool
}

async function connInfo(user: Ident, password: string | (() => string | Promise<string>) | undefined) {
  return {
    host: await lakebaseHost(),
    port: parseInt(process.env.PGPORT || '5432', 10),
    database: process.env.PGDATABASE || 'databricks_postgres',
    user: user as string | undefined, // null only in tests; pg reads it like undefined
    password,
    ssl: pgSslOptions(),
    // keep the handshake snappy; fail loud if Lakebase is unreachable
    connectionTimeoutMillis: 15000,
    // 60s: the Settings template list ships whole mined asset libraries (MBs
    // of jsonb) — comfortably fast in-region, but a remote dev laptop pays
    // the cross-region transfer inside the query and 30s wasn't enough
    query_timeout: 60000,
  }
}

// ---- connection pooling ------------------------------------------------------
// The Lakebase handshake (TLS + auth) costs ~2s in-region, and a single chat
// turn runs ~10 DB operations. Opening a fresh Client per op (the original
// design) serialized ~20s of pure handshake onto every turn. Pooling reuses
// warm sockets: only the FIRST op of a cold pool pays the handshake.
//
// Token rotation (the reason pooling was originally avoided) is handled two
// ways: (1) `password` is passed as an async FUNCTION — node-postgres calls it
// for each NEW physical connection, so a fresh SP token is fetched at connect
// time; and (2) an already-open socket doesn't re-authenticate (Postgres only
// checks credentials at connect), so a mid-flight token expiry can't break a
// live connection. Idle connections are reaped after `idleTimeoutMillis`, and
// `maxLifetime` caps how long any socket lives so we never sit on an ancient
// one. A per-connection error (e.g. server-side termination) just removes it
// from the pool; the next acquire opens a fresh one.
//
// Scale to zero: the pool drains to zero sockets (`min: 0`) PG_POOL_IDLE_TIMEOUT_MS
// after the last query (default 2 min, was 5 min), well inside the Lakebase
// suspend timeout (databricks.yml lakebase_suspend_timeout, 600 s). An idle
// app therefore stops holding the endpoint up. The cost is one ~2 s handshake
// for the first query after a quiet spell — keepAlive below is what keeps a
// tab in use from paying it. Token rotation is unaffected: connections still
// authenticate through the async `password` function above.
export const PG_POOL_IDLE_TIMEOUT_DEFAULT_MS = 2 * 60 * 1000
/** PG_POOL_IDLE_TIMEOUT_MS: 1 s..30 min; the default when unset or invalid. */
export function pgPoolIdleTimeoutMs(value: string | number | undefined = process.env.PG_POOL_IDLE_TIMEOUT_MS): number {
  const ms = Number(value ?? PG_POOL_IDLE_TIMEOUT_DEFAULT_MS)
  return Number.isSafeInteger(ms) && ms >= 1000 ? Math.min(ms, 30 * 60 * 1000) : PG_POOL_IDLE_TIMEOUT_DEFAULT_MS
}

const POOL_OPTS = {
  max: 8,
  min: 0,
  idleTimeoutMillis: pgPoolIdleTimeoutMs(),
  maxLifetimeSeconds: 30 * 60,
  allowExitOnIdle: true,
}

// SP pool: one shared identity for the whole app, so a single pool serves every
// user. `password` is a function → each new connection gets a fresh SP token.
let spPool: pg.Pool | null = null
async function getSpPool(): Promise<pg.Pool> {
  if (!spPool) {
    spPool = withAppSearchPath(
      new Pool({
        ...(await connInfo(process.env.DATABRICKS_CLIENT_ID, () => spAccessToken())),
        ...POOL_OPTS,
      }),
      'lakebase SP pool'
    )
    // a broken idle socket must never crash the process — pg emits 'error' on
    // the pool for backend-terminated idle clients; drop it and move on.
    spPool.on('error', (e) => logger.warn('lakebase SP pool: idle client error (dropped)', { err: e }))
  }
  return spPool
}

// Per-user pools, keyed by email — ONLY when the password is stable across the
// process (PGPASSWORD, i.e. local dev with a generated DB credential). With a
// rotating OBO token as password we can't safely pool (a reaped+reopened
// connection would use a stale token), so that path stays one-shot below.
const userPools = new Map<Ident, pg.Pool>()
async function getUserPool(userEmail: Ident, password: string): Promise<pg.Pool> {
  let p = userPools.get(userEmail)
  if (!p) {
    // A normal local Postgres role is stable and deliberately independent of
    // the app-level test email. Lakebase keeps the historical email-as-role
    // behavior when PGUSER is absent.
    p = withAppSearchPath(
      new Pool({ ...(await connInfo(process.env.PGUSER || userEmail, password)), ...POOL_OPTS }),
      `lakebase user pool (${userEmail})`
    )
    p.on('error', (e) => logger.warn('lakebase user pool: idle client error (dropped)', { err: e, email: userEmail }))
    userPools.set(userEmail, p)
  }
  return p
}

// Runs fn(client) with a pooled connection, releasing it back afterward.
async function withPool<T>(pool: pg.Pool, fn: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    return await fn(client)
  } finally {
    client.release()
  }
}

// What a failure on the SP connection means for the request:
//   'demote' the SP cannot log in / reach the database → the caller's identity
//   'policy' a row-level security policy refused a write (42501, "row-level
//            security"): the database did its job → surface the error, keep the
//            identity, no grants run (it is not a privilege problem)
//   'grants' 42501, the SP is in but lacks a privilege: its grants are missing
//            or stale → keep the identity, ask for a grants run, surface the error
//   'throw'  a real query error
const SP_DEMOTE_RE = /password authentication|role .* does not exist|sp token|external authorization|ECONNREFUSED|ETIMEDOUT/i
const RLS_RE = /row-level security/i
export function spErrorAction(e: unknown): 'demote' | 'policy' | 'grants' | 'throw' {
  const err = e as { message?: string; code?: string } | null | undefined
  const message = err?.message || ''
  if (RLS_RE.test(message)) return 'policy'
  if (err?.code === '42501' || /permission denied/i.test(message)) return 'grants'
  return SP_DEMOTE_RE.test(message) ? 'demote' : 'throw'
}

/**
 * At most one run of `run` per interval, started in the background: the caller
 * never awaits it, and a failure only warns. Returns whether a run started.
 */
export function createGrantsRetry({ run, intervalMs = SP_RETRY_MS, now = Date.now, log = consoleLogger }: {
  run: (reason?: string) => Promise<void> | void
  intervalMs?: number
  now?: () => number
  log?: Logger
}): (reason?: string) => boolean {
  let last = -Infinity
  let running = false
  return function request(reason?: string): boolean {
    const t = now()
    if (running || t - last < intervalMs) return false
    last = t
    running = true
    Promise.resolve()
      .then(() => run(reason))
      .catch((e: Error) => log.warn('lakebase: app grants run failed:', e.message))
      .finally(() => {
        running = false
      })
    return true
  }
}

// per-user fallback: the OBO token is the Postgres password. Local dev:
// workspace CLI tokens are NOT accepted by Lakebase, so a dedicated
// credential (databricks database generate-database-credential) can be
// supplied via PGPASSWORD without affecting API bearer usage.
async function userPath<T>(userEmail: Ident, userToken: Ident, fn: (client: DbClient) => Promise<T>): Promise<T> {
  const stablePassword = process.env.PGPASSWORD
  if (stablePassword) {
    // stable password across the process → safe to pool by user
    return await withPool(await getUserPool(userEmail, stablePassword), fn)
  }
  // rotating OBO token as password: can't pool safely, so keep the original
  // fresh-client-per-op behavior (always uses a currently-valid token).
  const client = new Client(await connInfo(userEmail, userToken as string | undefined))
  await client.connect()
  try {
    await setAppSearchPath(client)
    return await fn(client)
  } finally {
    await client.end().catch(() => {})
  }
}

// ---- G15: the per-user fallback must not run outside row-level security -----
// A role that is a superuser or has BYPASSRLS skips every policy (the deploying
// identity on Lakebase does). The guard applies where the SP path is the norm:
// SP credentials configured, or running on Databricks Apps (DATABRICKS_APP_*).
// Local dev against a local Postgres (neither present) is left alone. There is
// no switch to turn it off. The verdict is cached on the client object (one
// check per connection, never shared across connections or identities).
const RLS_BOUND = Symbol('rlsBound')
export function fallbackGuardApplies(env: Env): boolean {
  if (env.DATABRICKS_CLIENT_ID && env.DATABRICKS_CLIENT_SECRET) return true
  return Object.keys(env).some((k) => k.startsWith('DATABRICKS_APP_'))
}
function fallbackRefused(log: Logger, reason: string): Error {
  // no email, no token: only the role attribute that caused the refusal
  log.warn(`lakebase: per-user fallback refused, the connected role skips row-level security (${reason}); the request fails instead of running outside the policies (gap G15)`)
  return Object.assign(new Error('lakebase fallback refused: the per-user role is not bound by row-level security'), {
    status: 503,
    code: 'lakebase_fallback_refused',
  })
}
export async function assertFallbackRlsBound(client: DbClient, { env = process.env, log = consoleLogger }: { env?: Env; log?: Logger } = {}): Promise<void> {
  const tagged = client as DbClient & { [RLS_BOUND]?: boolean } // verdict cached on the connection object
  if (!fallbackGuardApplies(env) || tagged[RLS_BOUND]) return
  let row
  try {
    const r = await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')
    row = r.rows[0]
  } catch {
    throw fallbackRefused(log, 'role check failed')
  }
  if (!row) throw fallbackRefused(log, 'role not found')
  if (row.rolsuper) throw fallbackRefused(log, 'rolsuper')
  if (row.rolbypassrls) throw fallbackRefused(log, 'rolbypassrls')
  tagged[RLS_BOUND] = true
}

/**
 * withClient, built from its dependencies so the fallback rules can be tested
 * without a database (server/spFallback.test.js).
 */
export function createWithClient({ env = process.env, now = Date.now, log = consoleLogger, getSpPool: spPoolFn, userPath: userFn, requestGrants }: {
  env?: Env
  now?: () => number
  log?: Logger
  getSpPool: () => Promise<pg.Pool>
  userPath: (userEmail: Ident, userToken: Ident, fn: (client: DbClient) => TxResult) => Promise<TxResult>
  requestGrants: (reason?: string) => boolean
}) {
  let spDisabledUntil = 0
  return async function withClient(userEmail: Ident, userToken: Ident, fn: (client: DbClient) => TxResult): Promise<TxResult> {
    if (env.DATABRICKS_CLIENT_ID && env.DATABRICKS_CLIENT_SECRET && now() >= spDisabledUntil) {
      try {
        return await withPool(await spPoolFn(), fn)
      } catch (err) {
        const e = err as Error
        const action = spErrorAction(e)
        if (action === 'throw' || action === 'policy') throw err
        if (action === 'grants') {
          const started = requestGrants('42501')
          log.warn(
            `lakebase: permission denied for the service principal (${e.message}); identity unchanged, ` +
              (started ? 'app grants run requested' : 'app grants run already requested') +
              ' — if it persists, run `node scripts/migrate.mjs grants` as the table owner (docs/operations.md §6.4)'
          )
          throw err
        }
        spDisabledUntil = now() + SP_RETRY_MS
        log.warn('lakebase: service-principal login unavailable, using per-user identity:', e.message)
      }
    }
    return userFn(userEmail, userToken, async (client) => {
      await assertFallbackRlsBound(client, { env, log })
      return fn(client)
    })
  }
}

// App grants from inside the app: only meaningful when the app connects as an
// identity that is NOT the app role (e.g. local dev with the owner's database
// credential and DATABRICKS_CLIENT_ID naming the SP). On a deployed app the
// connection IS the SP, which cannot grant to itself: a no-op by design, the
// real run is `migrate.mjs grants` by the deploying identity.
export async function runAppGrantsFromApp(userEmail: Ident, userToken: Ident, { env = process.env, log = consoleLogger }: { env?: Env; log?: Logger } = {}): Promise<GrantsRun> {
  const role = env.DATABRICKS_CLIENT_ID
  if (!role) return { skipped: 'no app role (DATABRICKS_CLIENT_ID unset)' }
  if (env.DATABRICKS_CLIENT_SECRET) return { skipped: 'the app connects as the app role itself' }
  const { applyAppGrants } = await import('./grants.ts')
  const r = await userPath(userEmail, userToken, (c) => applyAppGrants(c, { role, env }))
  log.log('lakebase: app grants applied for', role)
  return r
}

// the owner identity of the boot/42501 grants run, remembered from the first request
let grantsCaller: { userEmail: Ident; userToken: Ident } | null = null
export function rememberGrantsCaller(userEmail: Ident, userToken: Ident): void {
  if (!grantsCaller) grantsCaller = { userEmail, userToken }
}
const requestAppGrants = createGrantsRetry({
  run: async () => {
    if (!grantsCaller) return
    const r = await runAppGrantsFromApp(grantsCaller.userEmail, grantsCaller.userToken)
    const skipped = (r as { skipped?: string } | null)?.skipped
    if (skipped) logger.warn(`lakebase: app grants run skipped (${skipped}); run \`node scripts/migrate.mjs grants\` as the table owner`)
  },
})

// Not for queries: every app query path goes through withTx (identity + admin
// flag per transaction). The only other caller is withSchemaClient, below, for
// the migration runner (DDL only after 0003, see server/db/migrate.js).
export const withClient = createWithClient({ getSpPool, userPath, requestGrants: requestAppGrants })

/**
 * A connection for the schema runner (server/db/migrate.js), which opens and
 * commits its own transactions per migration and so cannot run inside withTx.
 * Same identity and pooling rules as withTx; no identity is set (migrations do
 * not read user rows; a data migration that must, runs as the owner).
 */
export function withSchemaClient(userEmail: Ident, userToken: Ident, fn: (client: DbClient) => TxResult): Promise<TxResult> {
  return withClient(userEmail, userToken, fn)
}

/** What `holdScheduleGrantLock` hands back: the release function, and a signal that aborts if the lock's connection is lost while it is held. */
export type GrantLease = (() => Promise<void>) & { readonly signal: AbortSignal }

/**
 * The offline grant's per-owner lock (sched-g-t2): one that outlives no transaction of the caller's and is never inside a callback `withClient` may re-run.
 * It holds a TRANSACTION-level advisory lock (`pg_advisory_xact_lock`, so a crash, a lost connection or a failed rollback frees it by itself, and a pooled
 * connection never keeps one) on a connection of its own, until the returned lease is released. The caller's work happens OUTSIDE this function, so a connection
 * error handled by `withClient` can re-run only the lock-taking callback, which then never takes the lock a second time. Used where a remote side effect (a
 * single-use refresh token) must be serialized across replicas: one lock per owner (lockKeys.ts scheduleGrantLockName). Resolves when the lock is held;
 * rejects when it could not be taken.
 *
 * LOSS. When the connection holding the lock is lost (PG 57P01, an administrator's terminate, the network), the database has already released the lock.
 * The client's `error` is handled here (never an uncaught exception that would take the process down) and the lease's `signal` aborts, so the holder stops
 * what it was doing under the lock. The lock itself cannot be kept alive, so a holder must ALSO fence its writes (compare-and-set on the grant's version).
 */
export async function holdScheduleGrantLock(userEmail: string, opts: { callback?: boolean } = {}): Promise<GrantLease> {
  let release!: () => void
  const released = new Promise<void>((r) => (release = r))
  let held!: () => void
  let failed!: (e: unknown) => void
  const acquired = new Promise<void>((ok, err) => {
    held = ok
    failed = err
  })
  const lost = new AbortController()
  let taken = false
  const holder = withClient(userEmail, null, async (c) => {
    if (taken) return // a re-run of this callback never takes the lock again
    const raw = c as unknown as { on?: (ev: string, f: () => void) => void; removeListener?: (ev: string, f: () => void) => void }
    const onLost = () => {
      lost.abort() // the lease is lost: whoever holds it aborts
      release() // and this callback ends instead of waiting for a release that may never come
    }
    raw.on?.('error', onLost) // a checked-out client with no listener throws its connection error as an uncaught exception
    raw.on?.('end', onLost)
    try {
      await c.query('BEGIN')
      if (opts.callback) {
        // the callback's lock is never waited for: a second callback of the same owner is refused (code `lock_busy`) and exchanges nothing
        const got = await c.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [scheduleGrantCallbackLockName(userEmail)])
        if (got.rows[0]?.ok !== true) {
          failed(Object.assign(new Error('schedule grant callback lock is held'), { code: 'lock_busy' }))
          return
        }
      } else {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [scheduleGrantLockName(userEmail)])
      }
      taken = true
      held()
      await released
    } finally {
      await c.query('ROLLBACK').catch(() => {})
      raw.removeListener?.('error', onLost)
      raw.removeListener?.('end', onLost)
    }
  }).catch((e: unknown) => failed(e))
  await acquired
  const lease = (async () => {
    release()
    await holder
  }) as GrantLease
  Object.defineProperty(lease, 'signal', { value: lost.signal })
  return lease
}

// ---- identity per transaction (row-level security, migration 0003) -----------
// The two settings the policies read, as set_config(..., true) parameters: the
// SET LOCAL of the design, but parameterised (SET cannot take bind parameters).
// The admin flag is 'on' ONLY for a real boolean true handed over by server
// code that checked authz.isAdmin (or requireAdmin): a string from a header or
// a body ('true', 'on', 1) is 'off'. No email = '' = no row matches: the
// policies read the setting through NULLIF(..., ''), so even a row whose owner
// column is '' is not "owned" by a transaction without an identity.
export function txIdentity(userEmail: unknown, { admin = false }: TxOpts = {}): [string, string] {
  return [typeof userEmail === 'string' ? userEmail : '', admin === true ? 'on' : 'off']
}

const SET_IDENTITY = `SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', $3, true)`

// The caller's workspace (SCIM) groups, for project membership through a group
// (migration 0005, ai_prism.aip_project_rank reads app.user_groups). Resolved per
// transaction by a resolver registered by server/db/projects.js (server/access.js:
// cached, and FAIL CLOSED: any SCIM error is no groups). No resolver, no e-mail,
// or a resolver that throws or answers anything but strings → '[]', so a group
// never grants what could not be proven.
type GroupsResolver = (userEmail: Ident, userToken: Ident) => unknown
let txGroupsResolver: GroupsResolver | null = null
/** Registers the groups resolver; returns the previous one (tests swap it). */
export function setTxGroupsResolver(fn: unknown): GroupsResolver | null {
  const previous = txGroupsResolver
  txGroupsResolver = typeof fn === 'function' ? (fn as GroupsResolver) : null
  return previous
}

/** The app.user_groups value: a JSON array of non-empty strings, '[]' on anything else. */
export function txGroupsSetting(groups: unknown): string {
  if (!Array.isArray(groups)) return '[]'
  return JSON.stringify((groups as unknown[]).filter((g): g is string => typeof g === 'string' && Boolean(g.trim())).map((g) => g.trim().toLowerCase()))
}

async function resolveTxGroups(userEmail: Ident, userToken: Ident, opts: TxOpts): Promise<string> {
  if (Array.isArray(opts.groups)) return txGroupsSetting(opts.groups)
  if (!txGroupsResolver || typeof userEmail !== 'string' || !userEmail) return '[]'
  try {
    return txGroupsSetting(await txGroupsResolver(userEmail, userToken))
  } catch {
    return '[]'
  }
}

/**
 * BEGIN, the caller's identity (transaction-local), fn(client), COMMIT; ROLLBACK
 * when fn throws (the error is rethrown). The settings end with the
 * transaction, so nothing is left on a pooled connection. fn must not COMMIT or
 * ROLLBACK itself: that would end the identity with it.
 */
export async function runInIdentityTx(
  c: DbClient,
  userEmail: Ident,
  opts: TxOpts | undefined,
  fn: (client: DbClient) => TxResult,
  groupsSetting: string = txGroupsSetting(opts?.groups)
): Promise<TxResult> {
  await c.query('BEGIN')
  try {
    await c.query(SET_IDENTITY, [...txIdentity(userEmail, opts), groupsSetting])
    const result = await fn(c)
    await c.query('COMMIT')
    return result
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  }
}

// Runs fn(client) inside one transaction on the same connection, as the caller:
// app.user_email = userEmail, app.is_admin per `opts.admin` (see txIdentity) and
// app.user_groups (opts.groups, else the registered resolver; see above).
// COMMIT when fn resolves, ROLLBACK when it throws (the error is rethrown). Same
// identity and pooling rules as withClient. EVERY query path goes through here
// (a lint test in server/rls.test.js keeps withClient( inside this file).
// fn can run TWICE: an SP login/connection failure (spErrorAction → 'demote')
// rolls back and re-runs fn under the caller's database identity. A "permission
// denied" or an RLS refusal does not. The database side is clean (ROLLBACK), so
// keep non-database side effects (gateway calls, file writes) out of fn.
export async function withTx(userEmail: Ident, userToken: Ident, fn: (client: DbClient) => TxResult, opts: TxOpts = {}): Promise<TxResult> {
  // resolved before a connection is taken: a slow SCIM call never holds a pooled socket
  const groups = await resolveTxGroups(userEmail, userToken, opts)
  return withClient(userEmail, userToken, (c) => runInIdentityTx(c, userEmail, opts, fn, groups))
}
