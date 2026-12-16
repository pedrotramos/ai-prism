// The production wiring of POST /api/admin/schedules/rotate-key (sched-g-t6): one KeyRotation for this request path, built lazily. It is NEVER started on a
// timer here (the engine's own tick lives with sched-g-t4); `rotateNow()` takes the same advisory lock as the tick, so a replica that is rotating answers
// `rotation_busy` instead of a second key.
import { createKeyRotation } from './keyRotation.ts'
import type { KeyRotation } from './keyRotation.ts'
import { sharedTokenKeyProvider } from './sharedKeyProvider.ts'
import { keyStoreLocation } from '../tokenKeyStore.ts'
import { createUcSecretsApi } from '../ucSecrets.ts'
import { createPgKeyRotationStore } from '../db/scheduleTokenKeys.ts'
import { withTx } from '../db/pool.ts'
import { recordAdminAction } from '../audit.ts'

let rotation: KeyRotation | null = null

function codeError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

export async function realRotateKey(who: { email: string; token: string | null }): Promise<{ primary: string; createdAt: number }> {
  const provider = sharedTokenKeyProvider()
  if (provider.kind !== 'uc') throw codeError('uc_secrets_unavailable') // the env key ring has nothing to rotate
  const where = keyStoreLocation()
  rotation ??= createKeyRotation({ api: createUcSecretsApi(), store: createPgKeyRotationStore(), catalog: where.catalog, schema: where.schema, onChange: () => provider.invalidate() })
  const r = await rotation.rotateNow()
  if (r.error) throw codeError(r.error)
  if (!r.leader) throw codeError('rotation_busy')
  if (!r.primary) throw codeError('rotation_failed')
  const rows = await withTx(who.email, who.token, (c) => c.query(`SELECT created_at FROM schedule_token_keys WHERE key_id = $1`, [r.primary]), { admin: true })
  const at = rows.rows[0]?.created_at
  return { primary: r.primary, createdAt: at ? new Date(at).getTime() : Date.now() }
}

export async function realRotateKeyAudit(who: { email: string; token: string | null }, details: Record<string, unknown>): Promise<void> {
  await withTx(who.email, who.token, (c) => recordAdminAction(c, who.email, { action: 'schedules.rotate_key', target: null, details }), { admin: true })
}
