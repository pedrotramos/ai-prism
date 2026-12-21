// The routing policy store (v2-scope routing T2): app_settings['model_routing'], a jsonb value in the key -> jsonb table of
// migration 0007 (everyone reads, a write needs the admin flag under RLS). No DDL: an absent key reads as the default (shadow),
// nothing is seeded. The write and its admin_audit row ('model_routing.update') share one transaction. Reads are cached for 30 s
// (the same TTL as the user model list) and a save invalidates the cache on this replica.
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import { actorHash, recordAdminAction } from '../audit.ts'
import { MODEL_ROUTING_KEY, normalizeRoutingPolicy } from '../domains/chat/modelRoutingPolicy.ts'
import type { ModelRoutingPolicy } from '../domains/chat/modelRoutingPolicy.ts'
import { logger } from '../log.ts'

export const ROUTING_POLICY_TTL_MS = 30 * 1000

/** The body of the write, on a client already bound to the admin identity (so tests can drive it under RLS). */
export async function writeRoutingPolicyTx(c: DbClient, adminEmail: string, policy: ModelRoutingPolicy): Promise<void> {
  await c.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
    [MODEL_ROUTING_KEY, JSON.stringify(policy), actorHash(adminEmail)]
  )
  // the details carry the policy (model ids), never an e-mail: the actor is the hash
  await recordAdminAction(c, adminEmail, { action: 'model_routing.update', target: 'app_settings', details: { mode: policy.mode, tiers: policy.tiers } })
}

/** Writes the policy and ONE audit row in one transaction (the admin flag is what RLS checks). */
export async function saveRoutingPolicy(adminEmail: string, token: string | null, policy: ModelRoutingPolicy, { admin }: { admin: boolean }): Promise<void> {
  await withTx(adminEmail, token, (c: DbClient) => writeRoutingPolicyTx(c, adminEmail, policy), { admin })
  defaultStore.invalidate()
}

async function readStored(email: string, token: string | null): Promise<unknown> {
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(`SELECT value FROM app_settings WHERE key = $1`, [MODEL_ROUTING_KEY])
    return r.rows[0]?.value
  })
}

export interface RoutingPolicyStore {
  get(email: string, token: string | null): Promise<ModelRoutingPolicy>
  invalidate(): void
}

/** A 30 s cache of the org-wide policy (one entry, not per user). A failed read serves the last good value, else the default. */
export function createRoutingPolicyStore({ read = readStored, now = Date.now }: { read?: (email: string, token: string | null) => Promise<unknown>; now?: () => number } = {}): RoutingPolicyStore {
  let cached: { policy: ModelRoutingPolicy; ts: number } | null = null
  // bumped by invalidate(): a read that started before it must not write its (possibly old) result into the cache
  let generation = 0
  return {
    async get(email, token) {
      if (cached && now() - cached.ts < ROUTING_POLICY_TTL_MS) return cached.policy
      const gen = generation
      let policy: ModelRoutingPolicy
      try {
        policy = normalizeRoutingPolicy(await read(email, token))
      } catch (e) {
        logger.warn('model routing policy read failed', { err: e })
        policy = cached?.policy ?? normalizeRoutingPolicy(undefined)
      }
      if (gen === generation) cached = { policy, ts: now() }
      return policy
    },
    invalidate() {
      generation++
      cached = null
    },
  }
}

const defaultStore = createRoutingPolicyStore()

/** The org policy as the turn path and the routes read it (cached). */
export const getRoutingPolicy = (email: string, token: string | null) => defaultStore.get(email, token)
export const invalidateRoutingPolicy = () => defaultStore.invalidate()
