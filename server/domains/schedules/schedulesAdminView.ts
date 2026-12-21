// The `schedules` block of GET /api/admin/oauth-connection (design-schedules-jobs.md §15.15.4 "Admin UI"): what the zero-ops card shows. The integration (public
// client: its id is not a secret), the key ring's state from the ring dependency (its primary id, age and next rotation: never a key), and the possible-reuse
// counter. No key bytes, no token and no secret ever enter it: the ring object is read for its id only and is never put in the view.
import { ROTATE_AFTER_MS } from './keyRotation.ts'
import type { TokenKeyRing } from '../../tokenKeys.ts'
import type { KeyStoreStatus } from '../../tokenKeyStore.ts'

export type KeyRingState = 'ok' | 'key_unavailable' | 'uc_secrets_unavailable' | 'key_store_unavailable' | 'not_configured'

export interface SchedulesAdminView {
  /** the deploy config is complete: client id, workspace host and app origin */
  integration: boolean
  clientId?: string
  /** false: Unity Catalog secrets are not available to the app, so schedules are disabled (D-7) */
  ucSecrets: boolean
  keyRingState: KeyRingState
  keyRing?: { primary: string; createdAt: number; nextRotationAt: number; lastResult: string }
  /** where the keys live (sched-k-secret-scope, design §15.20.3): the backend and location, why, how many old keys are draining, and the warnings (never a key or a value) */
  keyStore?: KeyStoreStatus
  /** `invalid_grant` on a recently refreshed grant, counted by this process (T4 sums replicas) */
  possibleReuse: number
}

export interface SchedulesAdminDeps {
  /** the deploy config verdict (the route passes server/domains/mcp/oauthConnection.ts orgFromConfig: only the routes import the capability) and the client id (not a secret: a public client) */
  integration(): { configured: boolean; clientId: string }
  ring(): Promise<TokenKeyRing>
  /** the key store as the provider last saw it; absent for an older caller */
  keyStore?(): KeyStoreStatus | null
  /** when the leader created this key (ms), or null when unknown; read under the admin's identity */
  keyCreatedAt(id: string, who: { email: string; token: string | null }): Promise<number | null>
  counters(): { possibleReuse: number }
}

export function createSchedulesAdminView(deps: SchedulesAdminDeps): (who: { email: string; token: string | null }) => Promise<SchedulesAdminView> {
  return async (who) => {
    const cfg = deps.integration()
    const integration = cfg.configured
    const view: SchedulesAdminView = { integration, ucSecrets: true, keyRingState: 'ok', possibleReuse: deps.counters().possibleReuse }
    if (integration) view.clientId = cfg.clientId
    let ring: TokenKeyRing | null = null
    try {
      ring = await deps.ring()
    } catch (e) {
      const code = (e as { code?: unknown })?.code
      view.keyRingState = code === 'key_unavailable' ? 'key_unavailable' : code === 'uc_secrets_unavailable' ? 'uc_secrets_unavailable' : code === 'key_store_unavailable' ? 'key_store_unavailable' : 'not_configured'
      if (code === 'uc_secrets_unavailable') view.ucSecrets = false
    }
    if (ring) {
      const primary = ring.primaryId
      let created: number | null = null
      try {
        created = await deps.keyCreatedAt(primary, who)
      } catch {
        created = null // the key table failing never costs the card its ring
      }
      view.keyRing = { primary, createdAt: created ?? 0, nextRotationAt: created === null ? 0 : created + ROTATE_AFTER_MS, lastResult: 'ok' }
    }
    try {
      const ks = deps.keyStore?.()
      if (ks) view.keyStore = ks
    } catch {
      // the key store status failing never costs the card its ring
    }
    return view
  }
}

/** The production wiring: the shared provider, the admin read of schedule_token_keys (migration 0056), the grant service's counters. */
export async function realSchedulesAdminView(integration: SchedulesAdminDeps['integration']): Promise<(who: { email: string; token: string | null }) => Promise<SchedulesAdminView>> {
  const [{ sharedTokenKeyProvider }, { sharedOfflineGrant }, { withTx }] = await Promise.all([import('./sharedKeyProvider.ts'), import('./offlineGrant.ts'), import('../../db/pool.ts')])
  return createSchedulesAdminView({
    integration,
    ring: () => sharedTokenKeyProvider().ring(),
    keyStore: () => sharedTokenKeyProvider().status(),
    counters: () => sharedOfflineGrant().counters(),
    keyCreatedAt: async (id, who) => {
      const rows = await withTx(who.email, who.token, (c) => c.query(`SELECT created_at FROM schedule_token_keys WHERE key_id = $1`, [id]), { admin: true })
      const r = rows.rows[0]
      return r ? new Date(r.created_at).getTime() : null
    }
  })
}
