// The storage of the per-user OAuth of A2A agents (design-agents §6.3, T11).
//   providers   what an admin configures (urls, client id, scopes, hostPatterns, a UC secret REFERENCE): one `app_settings` row per provider
//               (`a2a_oauth_provider:<id>`), which everyone reads and only an admin writes (RLS of 0007). No secret value is ever a column or a field.
//               Each write is ONE transaction with its admin_audit row (a2a_oauth_provider.upsert / .delete).
//   tokens      the user's own rows of user_oauth_tokens (AES-256-GCM, db/agentCatalog.ts), owner-only under RLS; every statement names its owner.
import { realTx } from './studioAgentsApi.ts'
import type { Tx, Who } from './studioAgentsApi.ts'
import { consumeOAuthState, deleteOAuthToken, getOAuthToken, listOAuthConnections, saveOAuthToken } from './agentCatalog.ts'
import { recordAdminAction, actorHash } from '../audit.ts'
import { createOAuthService, parseProviderInput } from '../domains/agents/a2aOauth.ts'
import type { OAuthProvider, OAuthService, OAuthStore } from '../domains/agents/a2aOauth.ts'

const PREFIX = 'a2a_oauth_provider:'

export interface ProviderStore {
  list(who: Who): Promise<OAuthProvider[]>
  get(who: Who, id: string): Promise<OAuthProvider | null>
  /** admin only */
  put(who: Who, p: OAuthProvider): Promise<void>
  /** admin only; false when there was none */
  remove(who: Who, id: string): Promise<boolean>
}

/** A stored value that no longer passes the validation (edited by hand, or written by an older shape) is not a provider: it is skipped, never trusted. */
function shape(key: string, value: unknown): OAuthProvider | null {
  const r = parseProviderInput(key.slice(PREFIX.length), value)
  return r.ok ? r.provider : null
}

export function createProviderStore(tx: Tx = realTx): ProviderStore {
  const body = ({ id: _id, ...rest }: OAuthProvider) => rest
  return {
    list: (who) =>
      tx(who, async (c) => {
        const r = await c.query(`SELECT key, value FROM app_settings WHERE key LIKE $1 ORDER BY key`, [`${PREFIX.replace(/_/g, '\\_')}%`])
        return r.rows.map((x: any) => shape(x.key, x.value)).filter((p: OAuthProvider | null): p is OAuthProvider => p !== null)
      }),
    get: (who, id) =>
      tx(who, async (c) => {
        const r = await c.query(`SELECT key, value FROM app_settings WHERE key = $1`, [`${PREFIX}${id}`])
        return r.rows[0] ? shape(r.rows[0].key, r.rows[0].value) : null
      }),
    put: (who, p) =>
      tx(who, async (c) => {
        await c.query(
          `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
          [`${PREFIX}${p.id}`, JSON.stringify(body(p)), actorHash(who.email)]
        )
        await recordAdminAction(c, who.email, { action: 'a2a_oauth_provider.upsert', target: p.id, details: { clientAuth: p.clientAuth, hasSecretRef: p.clientSecretRef !== null, hosts: p.hostPatterns.length, scopes: p.scopes.length } })
      }, { admin: true }),
    remove: (who, id) =>
      tx(who, async (c) => {
        const r = await c.query(`DELETE FROM app_settings WHERE key = $1`, [`${PREFIX}${id}`])
        if (!r.rowCount) return false
        await recordAdminAction(c, who.email, { action: 'a2a_oauth_provider.delete', target: id, details: {} })
        return true
      }, { admin: true }),
  }
}

/** The OAuth service's store: providers read as the caller, tokens only ever her own. */
export function createOAuthStore(tx: Tx = realTx, providers: ProviderStore = createProviderStore(tx)): OAuthStore {
  return {
    provider: (who, id) => providers.get(who, id),
    providers: (who) => providers.list(who),
    getToken: (who, id) => tx(who, (c) => getOAuthToken(c, who.email, id)),
    saveToken: (who, id, t) => tx(who, (c) => saveOAuthToken(c, who.email, id, t)),
    deleteToken: (who, id, opts) => tx(who, (c) => deleteOAuthToken(c, who.email, id, opts)),
    consumeState: (who, stateId, expiresAt) => tx(who, (c) => consumeOAuthState(c, stateId, expiresAt)),
    connections: (who) => tx(who, (c) => listOAuthConnections(c, who.email)),
  }
}

let shared: OAuthService | null = null
/** The process's OAuth service: the routes and the A2A source share it, so a refresh in flight and a used state are seen by both. */
export function sharedOAuthService(): OAuthService {
  return (shared ??= createOAuthService({ store: createOAuthStore() }))
}
