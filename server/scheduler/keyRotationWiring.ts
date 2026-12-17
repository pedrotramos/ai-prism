// The token key ring's self-rotation, wired (sched-g-t4, design-schedules-jobs.md §15.15.4, D52; sched-k-secret-scope §15.20): ONE KeyRotation per process, created lazily, and
// NEVER started on a timer: no boot run, no interval, no leader lock outside a tick. The schedule engine calls `tick()` (fireWiring `scheduleRotation`) right after a database
// read or claim that happened anyway, at most hourly; the 90-day rotation cadence tolerates that. Only when schedules are on and the identity is the grant. BOTH key backends
// rotate by themselves (Unity Catalog secrets, or the app's own secret scope): the old env ring, which had nothing to rotate, is gone. A key-store config the app cannot read
// fails CLOSED (no rotation). The new key reaches every replica within the provider's cache TTL; `onChange` only drops this process's.
import { createKeyRotation } from './keyRotation.ts'
import type { KeyRotation, KeyRotationOptions, TickResult } from './keyRotation.ts'
import { withTx } from '../db/pool.ts'
import { schedulesIdentity } from './grantDispatch.ts'
import { sharedTokenKeyProvider } from './sharedKeyProvider.ts'
import { createKeyStores, keyStoreConfig, keyStoreLocation } from '../keyStores.ts'
import { createPgKeyRotationStore } from '../db/scheduleTokenKeys.ts'

export interface KeyRotationWiringDeps {
  env?: Record<string, string | undefined>
  provider?: { invalidate(): void }
  create?: (o: KeyRotationOptions) => KeyRotation
  /** is the schema the rotation needs (migration 0057) applied? Default: the database says so. */
  schemaCurrent?: () => Promise<boolean>
}

let created: KeyRotation | null = null

/** The process's rotation, or null (schedules off, the bridge identity, or a key-store config the app cannot read). Idempotent. It is never started: callers `tick()` it. */
export function scheduleKeyRotation(d: KeyRotationWiringDeps = {}): KeyRotation | null {
  const env = d.env ?? process.env
  if (created) return created
  if (env.SCHEDULES_ENABLED !== '1' || schedulesIdentity(env) === 'bridge') return null
  const config = keyStoreConfig(env)
  if (!config.ok) return null // fails closed: a config the app cannot read rotates nothing
  const provider = d.provider ?? sharedTokenKeyProvider()
  const where = keyStoreLocation(env)
  const create = d.create ?? createKeyRotation
  created = create({
    stores: createKeyStores(env),
    configured: { backend: config.backend, location: config.location },
    ucLocation: `${where.catalog}.${where.schema}`,
    store: createPgKeyRotationStore(),
    onChange: () => provider.invalidate()
  })
  return created
}

/** for tests */
export function resetScheduleKeyRotation(): void {
  created = null
}

/** What a tick answers while the schema is behind: nothing ran, nothing was created, nothing was locked. The engine retries at its next touch instead of waiting the hour. */
export interface RotationDeferred {
  deferred: 'schema_not_current'
}

/** Migration 0057 is applied when its function exists (to_regprocedure needs no privilege and never throws on a missing one). */
async function defaultSchemaCurrent(): Promise<boolean> {
  return withTx('', null, async (c) => {
    const r = await c.query(`SELECT to_regprocedure('aip_token_key_refs()') IS NOT NULL AS ok`)
    return r.rows[0]?.ok === true
  })
}

/**
 * The engine's rotation tick (sched-k4 D1). The migrations run on the FIRST REQUEST, which on a first deploy comes after the engine's boot read: a rotation that ran at boot
 * hit a schema without 0057, failed (rotation_failed) and was never retried, so no k1 existed. The rotation now runs only on a schema that is current; until then the tick is
 * DEFERRED (no rotation is created, no leader lock is taken) and the engine retries it at its next touch. A schema check that fails defers too. Null when no rotation applies.
 */
export async function tickKeyRotation(d: KeyRotationWiringDeps = {}): Promise<TickResult | RotationDeferred | null> {
  const env = d.env ?? process.env
  if (env.SCHEDULES_ENABLED !== '1' || schedulesIdentity(env) === 'bridge' || !keyStoreConfig(env).ok) return null
  let current = false
  try {
    current = await (d.schemaCurrent ?? defaultSchemaCurrent)()
  } catch {
    current = false
  }
  if (!current) return { deferred: 'schema_not_current' }
  return (await scheduleKeyRotation(d)?.tick()) ?? null
}
