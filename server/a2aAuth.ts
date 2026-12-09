// The credential an A2A call carries (design-agents §6.6, D52, T10). A strategy decides two things: WHICH token, and which hosts may see it (`allowUrl`,
// enforced inside createGuardedFetch, so nothing downstream can send it elsewhere).
//
//   databricks-obo   the invoker's own Databricks token, only to this workspace's host, its Apps and `databricks:` hosts of A2A_ALLOWED_HOSTS
//   app-credential   a secret the APP holds for one agent, opted in by an admin and named by the entry's providerId (an app secret resource exposed
//                    as A2A_APP_CRED_<PROVIDER>; the value is never in a request body, the database or a response), sent only to that agent's own
//                    host. The call runs as the app: the remote loses per-user authorization, which is why the catalog shows "runs as the app".
//   oauth2-user      T11 (PKCE, tokens in user_oauth_tokens). Until it lands an agent that needs it answers auth_required.
//
// A Databricks token is never the app-credential, and the user's token is never the fallback of a missing app secret.
import { A2aError, isDatabricksUrl } from './a2aGuard.ts'
import type { a2aConfig } from './a2aGuard.ts'

export type A2aStrategy = 'databricks-obo' | 'oauth2-user' | 'app-credential'
export interface A2aEntryRef {
  slug: string
  cardUrl: string | null
  authStrategy: string
  providerId: string | null
}
export interface Credential {
  /** null when there is nothing to send: the guarded fetch fails closed as no_token before any request */
  token: string | null
  allowUrl: (url: URL) => boolean
  /** exact values to scrub from any text bound for the model, the UI or a log */
  secrets: string[]
  runsAs: 'invoker' | 'app'
}

const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** `A2A_APP_CRED_<PROVIDER>` for an app-credential entry; the provider id is a fixed pattern, so the variable name is never free text. */
export function appCredentialEnvName(entry: Pick<A2aEntryRef, 'providerId'>): string {
  if (!entry.providerId || !PROVIDER_RE.test(entry.providerId)) throw new A2aError('unsupported_auth', 'app-credential precisa de um provedor com nome válido.')
  return `A2A_APP_CRED_${entry.providerId.toUpperCase().replace(/-/g, '_')}`
}

/** True when the app holds the secret of an app-credential entry (a presence check: the value is never read into a response). */
export function appSecretConfigured(entry: Pick<A2aEntryRef, 'providerId'>, env: Record<string, string | undefined> = process.env): boolean {
  try {
    return String(env[appCredentialEnvName(entry)] ?? '').trim() !== ''
  } catch {
    return false
  }
}

export function credentialFor(
  entry: A2aEntryRef,
  { userToken, cfg, env = process.env }: { userToken: string; cfg: ReturnType<typeof a2aConfig>; env?: Record<string, string | undefined> }
): Credential {
  if (entry.authStrategy === 'databricks-obo') {
    const token = typeof userToken === 'string' && userToken ? userToken : null
    return { token, allowUrl: (u) => isDatabricksUrl(u, cfg), secrets: token ? [token] : [], runsAs: 'invoker' }
  }
  if (entry.authStrategy === 'app-credential') {
    const secret = String(env[appCredentialEnvName(entry)] ?? '').trim()
    let host = ''
    try {
      host = new URL(String(entry.cardUrl)).host.toLowerCase()
    } catch {
      /* no usable card URL: no host is allowed */
    }
    return { token: secret || null, allowUrl: (u) => host !== '' && u.host.toLowerCase() === host, secrets: secret ? [secret] : [], runsAs: 'app' }
  }
  if (entry.authStrategy === 'oauth2-user') throw new A2aError('auth_required', 'Este agente exige autorização do usuário no provedor.', { reason: 'oauth_not_connected' })
  throw new A2aError('unsupported_auth', 'Estratégia de autenticação desconhecida.')
}
