// The offline grant's constants and shared types (sched-g-t2, design-schedules-jobs.md §15.4, §15.12 ADR-e).
//
// CONSTANTS ONLY. Every assumption about how Databricks' OIDC endpoints behave lives in this file, so the T0 live probe (which has NOT run) has ONE place to
// confirm or correct; each is listed under "Checked by T0" in the PR that introduced it. Nothing here touches the network, the clock or the database.

/** The exact set of scopes a scheduled turn needs, in the integration's scope vocabulary. T0 Q-d pins the strings: change them here and nowhere else. */
export const OFFLINE_SCOPES: readonly string[] = Object.freeze([
  // The canonical vocabulary (design §15.19.4): the strings on the integration T0 created, and the ones the token echoes back. `dashboards.genie`
  // is dropped: `genie` alone lists and asks Genie spaces, and both scopes allow a PATCH on a space, so the narrower set is the safer one.
  'model-serving',
  'sql',
  'genie',
  'vector-search',
  'ai-gateway',
  // implicit in every app token, so not in `user_api_scopes`; the identity check of a scheduled turn (SCIM Me)
  'iam.current-user:read',
])

/**
 * The bundle's `user_api_scopes` (the Apps vocabulary) onto the canonical one above. FOR COMPARISON ONLY: the callback's "granted ⊇ allowlist" check, after
 * normalizing an echo that came back in the other vocabulary, and the lint of OFFLINE_SCOPES against `databricks.yml`. Never sent to Databricks.
 */
export const SCOPE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'serving.serving-endpoints': 'model-serving',
  'vectorsearch.vector-search-endpoints': 'vector-search',
  'vectorsearch.vector-search-indexes': 'vector-search',
  'dashboards.genie': 'genie',
})

/** A scope in the canonical vocabulary (a scope with no alias is its own). */
export function normalizeScope(scope: string): string {
  return SCOPE_ALIASES[scope] ?? scope
}

/** The integration's refresh-token TTL: 90 days, sliding (the app's keep-alive renews it). The deploy scripts carry this number; a lint keeps them equal. */
export const REFRESH_TTL_MINUTES = 129600
/** The integration's absolute session lifetime: 365 days (D-6′; single-use refresh tokens require it, it is at most 525600, and unset is rejected). Renewed by one click. */
export const SESSION_LIFETIME_MINUTES = 525600

/** What the OIDC flow itself needs: the identity token (`openid email`) and the refresh token (`offline_access`). */
export const BASE_SCOPES: readonly string[] = Object.freeze(['openid', 'email', 'offline_access'])

/**
 * Scopes that can write or run code as the user (D-3, ADR-e). A grant that carries one of these, or a scope under one of them (`jobs.jobs`, `files.files`),
 * is refused at the callback. `files` stays here until T0 Q-i proves it cannot write `/Workspace`.
 */
export const FORBIDDEN_SCOPES: readonly string[] = Object.freeze(['all-apis', 'jobs', 'workspace', 'sandbox', 'files', 'apps', 'clusters', 'pipelines', 'postgres'])

/** A scope is forbidden when it equals a FORBIDDEN_SCOPES entry or sits below one (`jobs.jobs`, `files:read`). */
export function isForbiddenScope(scope: string): boolean {
  return FORBIDDEN_SCOPES.some((f) => scope === f || scope.startsWith(`${f}.`) || scope.startsWith(`${f}:`))
}

// ---- the endpoints: paths on the workspace host (the host itself comes from the deployment) ----------------------------------------------------
export const AUTHORIZE_ENDPOINT_PATH = '/oidc/v1/authorize'
export const TOKEN_ENDPOINT_PATH = '/oidc/v1/token'
export const SCIM_ME_PATH = '/api/2.0/preview/scim/v2/Me'
/** the app's own callback, registered as the integration's redirect URL */
export const GRANT_CALLBACK_PATH = '/api/schedules/grant/callback'

// ---- assumptions about the platform's behavior (each one is a T0 question) -------------------------------------------------------------------------
/**
 * T0 Q-c: a refresh token is SINGLE USE and every refresh returns a new one (rotation). If it were reusable the row lock would still be correct, merely
 * unnecessary; if it rotated WITHOUT a grace window, the "persist the rotated token before using the access token" rule is what keeps a crash from
 * losing the grant.
 */
export const REFRESH_TOKEN_ROTATES = true
/** T0 Q-c/Q-f: the OAuth error that means "this grant is over" (expired, revoked, already used, user deactivated). */
export const INVALID_GRANT_ERROR = 'invalid_grant'
/** T0 Q-c: the error that means the client (integration) credentials are no longer accepted (secret rotated, integration deleted). */
export const INVALID_CLIENT_ERROR = 'invalid_client'
/** T0 Q-c: an `invalid_grant` whose `error_description` matches this is classed `grant_revoked`, any other `grant_expired`. The description is never stored or logged. */
export const REVOKED_HINT = /revok/i
/** T0 Q-d: a token reply that carries no `scope` is taken to have granted exactly the scopes requested. */
export const ASSUME_REQUESTED_SCOPES_WHEN_NOT_ECHOED = true
/** T0 Q-d: the access token's lifetime when the reply carries no `expires_in` (the platform documents one hour). */
export const DEFAULT_ACCESS_TTL_SECONDS = 3600
/** The Beta field that tells the absolute cap of a grant is not relied on (T0): `schedule_grants.session_expires_at` stays null until it is confirmed. */
export const SESSION_CAP_FIELD: string | null = null
/** D-2: the grant is shown as `expiring` this long before its absolute cap. */
export const EXPIRING_WINDOW_DAYS = 14

// ---- the zero-ops deltas (§15.15, D-5/D-6/D-7): a PUBLIC client, nothing to rotate ------------------------------------------------------------------
/** T0 Q-j: a public custom integration (`confidential: false`, PKCE S256) returns a refresh token for `offline_access` and rotates it on every use. No-go: fall back to a confidential client. */
export const PUBLIC_CLIENT_RETURNS_REFRESH_TOKEN = true
/** T0 Q-p: once the integration is deleted or disabled the token endpoint answers `invalid_client` (not `invalid_grant`). It is the ADMIN's problem: never a user's grant state. */
export const DELETED_INTEGRATION_ERROR = INVALID_CLIENT_ERROR
/** T0 Q-k: the refresh-token TTL of the integration's policy (129600 min = 90 days, sliding). An `invalid_grant` on a grant younger than this is counted as a possible reuse (a stolen token used first, or a crash before commit). */
export const REFRESH_TTL_DAYS = 90
/** The keep-alive: a grant not refreshed for this long is minted once (and the token discarded) so its sliding refresh TTL never lapses. */
export const KEEP_ALIVE_AFTER_DAYS = 7

export const TOKEN_TIMEOUT_MS = 10_000
export const SCIM_TIMEOUT_MS = 10_000

// ---- the view the client reads -------------------------------------------------------------------------------------------------------------------
export type GrantCode =
  | 'not_authorized'
  | 'grant_expired'
  | 'grant_revoked'
  | 'owner_inactive'
  | 'app_access_revoked'
  | 'grant_identity_mismatch'
  | 'grant_scope_invalid'
  | 'grant_undecryptable'
  | 'oauth_not_configured'
  | 'token_endpoint_unavailable' // transient
  | 'key_unavailable' // transient: the key ring could not be had (the UC secrets API is unreachable and nothing is cached); never the user's fault
  | 'lease_lost' // transient: the per-owner lock was lost, or another holder rotated the grant first; the next slot re-reads

export interface GrantView {
  state: 'none' | 'active' | 'expiring' | 'invalid'
  code?: GrantCode
  /** the absolute cap (Beta field), when known */
  sessionExpiresAt?: string
  /** not_configured = no integration secrets (D63 hover) */
  capability: 'ok' | 'feature_off' | 'admin_off' | 'not_configured'
}
