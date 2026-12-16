// The token key ring's self-rotation, wired (sched-g-t4, design-schedules-jobs.md §15.15.4, D52): ONE KeyRotation per process, created lazily, and NEVER started on
// a timer: no boot run, no interval, no leader lock outside a tick. The schedule engine calls `tick()` (fireWiring `scheduleRotation`) right after a database read
// or claim that happened anyway, at most hourly; the 90-day rotation cadence tolerates that. Only when schedules are on, the identity is the grant and the key store
// is Unity Catalog (the env ring has nothing to rotate). The new key reaches every replica within the provider's cache TTL; `onChange` only drops this process's.
import { createKeyRotation } from './keyRotation.ts'
import type { KeyRotation, KeyRotationOptions } from './keyRotation.ts'
import { schedulesIdentity } from './grantDispatch.ts'
import { sharedTokenKeyProvider } from './sharedKeyProvider.ts'
import { keyStoreLocation } from '../tokenKeyStore.ts'
import { createUcSecretsApi } from '../ucSecrets.ts'
import { createPgKeyRotationStore } from '../db/scheduleTokenKeys.ts'

export interface KeyRotationWiringDeps {
  env?: Record<string, string | undefined>
  provider?: { kind: 'uc' | 'env'; invalidate(): void }
  create?: (o: KeyRotationOptions) => KeyRotation
}

let created: KeyRotation | null = null

/** The process's rotation, or null (schedules off, the bridge identity, or the env key ring). Idempotent. It is never started: callers `tick()` it. */
export function scheduleKeyRotation(d: KeyRotationWiringDeps = {}): KeyRotation | null {
  const env = d.env ?? process.env
  if (created) return created
  if (env.SCHEDULES_ENABLED !== '1' || schedulesIdentity(env) === 'bridge') return null
  const provider = d.provider ?? sharedTokenKeyProvider()
  if (provider.kind !== 'uc') return null
  const where = keyStoreLocation(env)
  const create = d.create ?? createKeyRotation
  created = create({ api: createUcSecretsApi(), store: createPgKeyRotationStore(), catalog: where.catalog, schema: where.schema, onChange: () => provider.invalidate() })
  return created
}

/** for tests */
export function resetScheduleKeyRotation(): void {
  created = null
}
