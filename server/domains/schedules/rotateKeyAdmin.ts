// The production wiring of POST /api/admin/schedules/rotate-key (sched-g-t6; sched-k-secret-scope): one KeyRotation for this request path, built lazily. It is NEVER started on a
// timer here (the engine's own tick lives with sched-g-t4); `rotateNow()` takes the same advisory lock as the tick, so a replica that is rotating answers `rotation_busy` instead
// of a second key. It works for BOTH key backends (Unity Catalog secrets, the app's own secret scope): the old gate that refused the env ring is gone with the env ring. A
// key-store config the app cannot read is refused with a fixed code and nothing is rotated.
import { createKeyRotation } from './keyRotation.ts'
import type { KeyRotation, KeyRotationOptions } from './keyRotation.ts'
import { sharedTokenKeyProvider } from './sharedKeyProvider.ts'
import { createKeyStores, keyStoreConfig, keyStoreLocation } from '../../keyStores.ts'
import { createPgKeyRotationStore } from '../../db/scheduleTokenKeys.ts'
import { withTx } from '../../db/pool.ts'
import { recordAdminAction } from '../../audit.ts'

type Who = { email: string; token: string | null }

let rotation: KeyRotation | null = null

function codeError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

export interface RotateKeyDeps {
  env?: Record<string, string | undefined>
  create?: (o: KeyRotationOptions) => KeyRotation
  /** when the leader created this key (ms), or null when unknown; read under the admin's identity */
  createdAt?: (who: Who, id: string) => Promise<number | null>
  /** drops this process's key cache after a rotation */
  invalidate?: () => void
}

async function readCreatedAt(who: Who, id: string): Promise<number | null> {
  const rows = await withTx(who.email, who.token, (c) => c.query(`SELECT created_at FROM schedule_token_keys WHERE key_id = $1`, [id]), { admin: true })
  const at = rows.rows[0]?.created_at
  return at ? new Date(at).getTime() : null
}

export async function rotateKeyNow(who: Who, d: RotateKeyDeps = {}): Promise<{ primary: string; createdAt: number }> {
  const env = d.env ?? process.env
  const config = keyStoreConfig(env)
  if (!config.ok) throw codeError(config.code) // fails closed: nothing is rotated under a config the app cannot read
  const where = keyStoreLocation(env)
  rotation ??= (d.create ?? createKeyRotation)({
    stores: createKeyStores(env),
    configured: { backend: config.backend, location: config.location },
    ucLocation: `${where.catalog}.${where.schema}`,
    store: createPgKeyRotationStore(),
    onChange: () => (d.invalidate ? d.invalidate() : sharedTokenKeyProvider().invalidate())
  })
  const r = await rotation.rotateNow()
  if (r.error) throw codeError(r.error)
  if (!r.leader) throw codeError('rotation_busy')
  if (!r.primary) throw codeError('rotation_failed')
  const at = await (d.createdAt ?? readCreatedAt)(who, r.primary)
  return { primary: r.primary, createdAt: at ?? Date.now() }
}

/** for tests */
export function resetRotateKeyAdmin(): void {
  rotation = null
}

export const realRotateKey = (who: Who): Promise<{ primary: string; createdAt: number }> => rotateKeyNow(who)

export async function realRotateKeyAudit(who: Who, details: Record<string, unknown>): Promise<void> {
  await withTx(who.email, who.token, (c) => recordAdminAction(c, who.email, { action: 'schedules.rotate_key', target: null, details }), { admin: true })
}
