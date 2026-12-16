// Starts the token key ring's self-rotation beside the schedule engine (sched-g-t4, design-schedules-jobs.md §15.15.4): ONE per process, only when schedules are
// on, the identity is the grant and the key store is Unity Catalog (the env ring has nothing to rotate). A replica that is not the leader does nothing on a tick
// (server/scheduler/keyRotation.ts). The new key is picked up by every replica within the provider's cache TTL; `onChange` only drops this process's cache sooner.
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

let running: KeyRotation | null = null

/** The running rotation, or null when it was not started (schedules off, the bridge identity, or the env key ring). Idempotent. */
export function startScheduleKeyRotation(d: KeyRotationWiringDeps = {}): KeyRotation | null {
  const env = d.env ?? process.env
  if (running) return running
  if (env.SCHEDULES_ENABLED !== '1' || schedulesIdentity(env) === 'bridge') return null
  const provider = d.provider ?? sharedTokenKeyProvider()
  if (provider.kind !== 'uc') return null
  const where = keyStoreLocation(env)
  const create = d.create ?? createKeyRotation
  running = create({ api: createUcSecretsApi(), store: createPgKeyRotationStore(), catalog: where.catalog, schema: where.schema, onChange: () => provider.invalidate() })
  running.start()
  return running
}

export function stopScheduleKeyRotation(): void {
  running?.stop()
  running = null
}
