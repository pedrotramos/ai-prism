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
  /** app-credential only: the Unity Catalog secret reference, and the SQL that lets the app's service principal read it (never a value) */
  secretRef: string | null
  grant: string | null
  createdAt: number
  updatedAt: number
}
export interface CatalogForm {
  cardUrl: string
  authStrategy: CatalogStrategy
  providerId: string
  secretRef: string
  displayName: string
}

export const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const PART = '[A-Za-z0-9_][A-Za-z0-9_-]{0,254}'
/** catalog.schema.secret, as the server checks it */
export const SECRET_REF_RE = new RegExp(`^${PART}\\.${PART}\\.${PART}$`)
export const STRATEGIES: readonly CatalogStrategy[] = ['databricks-obo', 'app-credential', 'oauth2-user']

const ERROR_CODES = new Set([
  'invalid_card_url', 'invalid_strategy', 'secret_ref_required', 'invalid_secret_ref', 'invalid_provider', 'provider_required', 'invalid_name', 'invalid_id', 'invalid_enabled',
  'blocked_url', 'invalid_card', 'unsupported_auth', 'auth_required', 'no_access', 'unavailable', 'not_ready', 'not_found', 'forbidden', 'network',
  'unknown_provider', 'provider_host_mismatch',
])
/** The catalog key of an error code: only a code this card knows is shown, anything else is the generic message. */
export const catalogErrorKey = (code: string): string => `agents.catalog.error.${ERROR_CODES.has(code) ? code : 'internal_error'}`

const STATUSES = new Set(['ok', 'needs_secret', 'secret_forbidden', 'secret_not_found', 'invalid_card', 'card_not_public', 'unreachable', 'pending', 'provider_missing'])
export const catalogStatusKey = (status: string): string => `agents.catalog.status.${STATUSES.has(status) ? status : 'pending'}`
export const strategyKey = (s: CatalogStrategy): string => `agents.catalog.strategy.${s === 'databricks-obo' ? 'obo' : s === 'app-credential' ? 'app' : 'oauth'}`

/** The first problem of a form, as the code the server would answer, or null: the browser never sends what the server refuses. */
export function formProblem(f: CatalogForm): string | null {
  const url = f.cardUrl.trim()
  if (!url || url.length > 2048) return 'invalid_card_url'
  if (!STRATEGIES.includes(f.authStrategy)) return 'invalid_strategy'
  const provider = f.providerId.trim()
  if (f.authStrategy === 'app-credential') {
    if (!f.secretRef.trim()) return 'secret_ref_required'
    if (!SECRET_REF_RE.test(f.secretRef.trim())) return 'invalid_secret_ref'
  }
  if (f.authStrategy === 'oauth2-user' && !provider) return 'provider_required'
  if (f.authStrategy === 'oauth2-user' && !PROVIDER_RE.test(provider)) return 'invalid_provider'
  return null
}

/** An entry is turned on only when its card and (for app-credential) its secret were checked ok; turning off is always possible. */
export const canEnable = (e: CatalogEntry): boolean => e.configStatus === 'ok'

/** The catalog key of what is wrong with an app-credential secret, or null when nothing is. */
export const secretIssueKey = (e: CatalogEntry): string | null => (e.authStrategy === 'app-credential' && ['needs_secret', 'secret_forbidden', 'secret_not_found'].includes(e.configStatus) ? `agents.catalog.secretIssue.${e.configStatus}` : null)

// ---- OAuth providers (agents-t11) -----------------------------------------------------------------------------------------------------------------

const PROVIDER_ERRORS = new Set([
  'invalid_provider_id', 'invalid_display_name', 'invalid_authorize_url', 'invalid_token_url', 'invalid_client_id', 'invalid_scopes', 'invalid_host_patterns', 'invalid_secret_ref',
  'invalid_client_auth', 'secret_value_refused', 'invalid_body', 'forbidden', 'network', 'not_found',
])
/** The catalog key of a provider-form error code (anything unknown is the generic message). */
export const providerErrorKey = (code: string): string => `agents.a2aOauth.admin.error.${PROVIDER_ERRORS.has(code) ? code : 'internal_error'}`
/** A textarea or a line of words → a clean list: split on whitespace or commas, trimmed, no blanks, no duplicates. */
export const splitList = (text: string): string[] => [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))]
