// The credential an A2A call carries (design-agents §6.6, D52, T10). A strategy decides two things: WHICH token, and which hosts may see it (`allowUrl`,
// enforced inside createGuardedFetch, so nothing downstream can send it elsewhere).
//
//   databricks-obo   the invoker's own Databricks token, only to this workspace's host, its Apps and `databricks:` hosts of A2A_ALLOWED_HOSTS
//   app-credential   a Unity Catalog secret REFERENCE (catalog.schema.secret) the app's own service principal reads at call time (D112; a short in-memory
//                    cache, see a2aSecrets.ts). Governed in UC: the admin grants READ SECRET to the app SP. The value is never in a request body, the
//                    database or a response, and is sent only to that agent's own host. The call runs as the app: the remote loses per-user
//                    authorization, which is why the catalog shows "runs as the app".
//   oauth2-user      the invoker's OWN OAuth token for the agent's provider (PKCE, stored AES-256-GCM in user_oauth_tokens, refreshed before it expires;
//                    a2aOauth.ts), sent only to that provider's `hostPatterns`. With no connection the call answers auth_required (reason
//                    oauth_not_connected, oauth_expired, ...) and nothing is sent: the Databricks token is never the fallback.
//
// A Databricks token is never the app-credential, and the user's token is never used to read it nor the fallback of an unreadable one.
import { A2aError, isDatabricksUrl } from './a2aGuard.ts'
import type { a2aConfig } from './a2aGuard.ts'
import { parseSecretRef, sharedSecretReader } from './a2aSecrets.ts'
import type { SecretReader } from './a2aSecrets.ts'

export type A2aStrategy = 'databricks-obo' | 'oauth2-user' | 'app-credential'
export interface A2aEntryRef {
  slug: string
  cardUrl: string | null
  authStrategy: string
  providerId: string | null
  /** app-credential: the Unity Catalog secret reference */
  secretRef?: string | null
}
/** The invoker's OAuth token for one provider, as a2aOauth's service answers it (already bound to the user). Throws auth_required with a `reason`. */
export interface OAuthAccessor {
  accessFor(providerId: string): Promise<{ token: string; allowUrl: (url: URL) => boolean; secrets: string[] }>
}
export interface Credential {
  /** null when there is nothing to send: the guarded fetch fails closed as no_token before any request */
  token: string | null
  allowUrl: (url: URL) => boolean
  /** exact values to scrub from any text bound for the model, the UI or a log */
  secrets: string[]
  runsAs: 'invoker' | 'app'
}

export async function credentialFor(
  entry: A2aEntryRef,
  { userToken, cfg, secrets, oauth }: { userToken: string; cfg: ReturnType<typeof a2aConfig>; secrets?: SecretReader; oauth?: OAuthAccessor }
): Promise<Credential> {
  if (entry.authStrategy === 'databricks-obo') {
    const token = typeof userToken === 'string' && userToken ? userToken : null
    return { token, allowUrl: (u) => isDatabricksUrl(u, cfg), secrets: token ? [token] : [], runsAs: 'invoker' }
  }
  if (entry.authStrategy === 'app-credential') {
    const ref = parseSecretRef(entry.secretRef)
    if (!ref) throw new A2aError('unsupported_auth', 'app-credential precisa de uma referência de segredo do Unity Catalog válida.')
    // the app SP reads it (never userToken); a failure carries the reader's code and nothing else
    const secret = await (secrets ?? sharedSecretReader()).read(ref)
    let host = ''
    try {
      host = new URL(String(entry.cardUrl)).host.toLowerCase()
    } catch {
      /* no usable card URL: no host is allowed */
    }
    return { token: secret, allowUrl: (u) => host !== '' && u.host.toLowerCase() === host, secrets: [secret], runsAs: 'app' }
  }
  if (entry.authStrategy === 'oauth2-user') {
    if (!entry.providerId) throw new A2aError('unsupported_auth', 'oauth2-user precisa de um provedor configurado.')
    if (!oauth) throw new A2aError('auth_required', 'Este agente exige autorização do usuário no provedor.', { reason: 'oauth_not_connected' })
    const a = await oauth.accessFor(entry.providerId) // its own auth_required (reason) and unavailable pass through; the Databricks token is never the answer
    return { token: a.token, allowUrl: a.allowUrl, secrets: a.secrets, runsAs: 'invoker' }
  }
  throw new A2aError('unsupported_auth', 'Estratégia de autenticação desconhecida.')
}
