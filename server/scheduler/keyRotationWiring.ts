// The token key ring's self-rotation, wired (sched-g-t4, design-schedules-jobs.md §15.15.4, D52; sched-k-secret-scope §15.20): ONE KeyRotation per process, created lazily, and
// NEVER started on a timer: no boot run, no interval, no leader lock outside a tick. The schedule engine calls `tick()` (fireWiring `scheduleRotation`) right after a database
// read or claim that happened anyway, at most hourly; the 90-day rotation cadence tolerates that. Only when schedules are on and the identity is the grant. BOTH key backends
// rotate by themselves (Unity Catalog secrets, or the app's own secret scope): the old env ring, which had nothing to rotate, is gone. A key-store config the app cannot read
// fails CLOSED (no rotation). The new key reaches every replica within the provider's cache TTL; `onChange` only drops this process's.
import { createKeyRotation } from './keyRotation.ts'
import type { KeyRotation, KeyRotationOptions } from './keyRotation.ts'
import { schedulesIdentity } from './grantDispatch.ts'
import { sharedTokenKeyProvider } from './sharedKeyProvider.ts'
import { createKeyStores, keyStoreConfig, keyStoreLocation } from '../keyStores.ts'
import { createPgKeyRotationStore } from '../db/scheduleTokenKeys.ts'

export interface KeyRotationWiringDeps {
  env?: Record<string, string | undefined>
  provider?: { invalidate(): void }
  create?: (o: KeyRotationOptions) => KeyRotation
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
