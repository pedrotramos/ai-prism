// Pure helpers of the A2A catalog card in Settings → Agents (T10): what each code says, what the form may send. No I/O.

export type CatalogStrategy = 'databricks-obo' | 'app-credential' | 'oauth2-user'
export interface CatalogEntry {
  id: number
  slug: string
  displayName: string
  description: string
  cardUrl: string | null
  authStrategy: CatalogStrategy
  providerId: string | null
  configStatus: string
  configErrorCode: string | null
  enabled: boolean
  streaming: boolean
  skills: { id: string; name: string; description: string }[]
  runsAs: 'invoker' | 'app'
  /** app-credential only: whether the app holds the secret (a presence flag; the value never reaches the browser) */
  secretConfigured: boolean | null
  createdAt: number
  updatedAt: number
}
export interface CatalogForm {
  cardUrl: string
  authStrategy: CatalogStrategy
  providerId: string
  displayName: string
}

export const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const STRATEGIES: readonly CatalogStrategy[] = ['databricks-obo', 'app-credential', 'oauth2-user']

const ERROR_CODES = new Set([
  'invalid_card_url', 'invalid_strategy', 'invalid_provider', 'provider_required', 'invalid_name', 'invalid_id', 'invalid_enabled',
  'blocked_url', 'invalid_card', 'unsupported_auth', 'auth_required', 'no_access', 'unavailable', 'not_ready', 'not_found', 'forbidden', 'network',
])
/** The catalog key of an error code: only a code this card knows is shown, anything else is the generic message. */
export const catalogErrorKey = (code: string): string => `agents.catalog.error.${ERROR_CODES.has(code) ? code : 'internal_error'}`

const STATUSES = new Set(['ok', 'needs_secret', 'invalid_card', 'card_not_public', 'unreachable', 'pending'])
export const catalogStatusKey = (status: string): string => `agents.catalog.status.${STATUSES.has(status) ? status : 'pending'}`
export const strategyKey = (s: CatalogStrategy): string => `agents.catalog.strategy.${s === 'databricks-obo' ? 'obo' : s === 'app-credential' ? 'app' : 'oauth'}`

/** The environment variable that must hold an app-credential secret (the server's rule: A2A_APP_CRED_<PROVIDER>). */
export const secretEnvName = (providerId: string): string => `A2A_APP_CRED_${providerId.toUpperCase().replace(/-/g, '_')}`

/** The first problem of a form, as the code the server would answer, or null: the browser never sends what the server refuses. */
export function formProblem(f: CatalogForm): string | null {
  const url = f.cardUrl.trim()
  if (!url || url.length > 2048) return 'invalid_card_url'
  if (!STRATEGIES.includes(f.authStrategy)) return 'invalid_strategy'
  const provider = f.providerId.trim()
  if (f.authStrategy !== 'databricks-obo' && !provider) return 'provider_required'
  if (provider && !PROVIDER_RE.test(provider)) return 'invalid_provider'
  return null
}

/** What a card can do for its row: an entry is turned on only when ready, and turning off is always possible. */
export const canEnable = (e: CatalogEntry): boolean => e.configStatus === 'ok' && (e.authStrategy !== 'app-credential' || e.secretConfigured === true)
