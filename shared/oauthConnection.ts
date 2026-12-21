// The optional OAuth app connection (D60, runner-t7): the types both sides share, the build flags and the scopes per feature.
//
// One capability, `oauth_connection`, means "a confidential custom OAuth app integration created by the account admin, whose refresh
// tokens AI Prism stores per user". It serves two features: offline schedules and the budget reading. Everything here is data: the
// predicate that decides is server/domains/mcp/oauthConnection.ts, and nothing in it touches the network.

export type Feature = 'offline_schedules' | 'budget_usage'
export type OrgState = 'disabled' | 'not_configured' | 'unreachable' | 'ready'
export type UserState = 'not_consented' | 'consented' | 'refused'
export type FeatureReason =
  | 'ok'
  | 'unsupported'
  | 'disabled'
  | 'feature_off'
  | 'not_configured'
  | 'unreachable'
  | 'not_consented'
  | 'refused'
  | 'scope_missing'

export interface CapabilityView {
  org: OrgState
  /** a fixed code (never text): why the org is not_configured / unreachable, or 'unverified' while ready and never verified */
  orgCode?: string
  user: UserState
  /** a fixed code: the last consent error, why a grant was refused, or 'expires_soon' */
  userCode?: string
  features: Record<Feature, { available: boolean; reason: FeatureReason }>
  /** only for the caller's own grant */
  sessionExpiresAt?: string
}

/** The admin's choice: the switch and, per feature, whether it is wanted. An absent key is `enabled: false`. */
export interface OauthSettings {
  enabled: boolean
  features: { offlineSchedules: boolean; budgetUsage: boolean }
}

export const DEFAULT_OAUTH_SETTINGS: OauthSettings = Object.freeze({ enabled: false, features: Object.freeze({ offlineSchedules: false, budgetUsage: false }) }) as OauthSettings

export type FeatureFlags = { offlineSchedules: boolean; budgetUsage: boolean }

/**
 * Compile-time build flags. Each stays false until its P2 gate passes and its task merges (T9 flips offlineSchedules, B2 budgetUsage), so
 * an unproven feature cannot be switched on by any customer: its admin checkbox is disabled and says why.
 */
export const OAUTH_CONNECTION_SUPPORTED: FeatureFlags = Object.freeze({ offlineSchedules: false, budgetUsage: false })

/**
 * sched-g-t6 (design §15.7): the ADMIN card (one-time account setup status and verify) is back for offline schedules only. The per-user UI
 * and the requests it makes still follow OAUTH_CONNECTION_SUPPORTED above; budget usage stays out of the card.
 */
export const OAUTH_ADMIN_CARD_FEATURES: FeatureFlags = Object.freeze({ offlineSchedules: true, budgetUsage: false })

/** The settings key of the Feature enum (the admin payload uses camelCase, the view snake_case). */
export const FEATURE_FLAG: Record<Feature, keyof FeatureFlags> = { offline_schedules: 'offlineSchedules', budget_usage: 'budgetUsage' }

export const BASE_SCOPES: readonly string[] = Object.freeze(['openid', 'email', 'offline_access'])
// The exact strings are pinned by P2-Q0. Scopes are requested per ENABLED feature so that an integration without `billing` can still
// serve offline schedules.
export const FEATURE_SCOPES: Record<Feature, readonly string[]> = Object.freeze({
  offline_schedules: Object.freeze(['sql', 'dashboards.genie', 'vector-search', 'ai-gateway']),
  budget_usage: Object.freeze(['billing']),
})

/** `openid email offline_access` plus the scopes of the features that are on. */
export function requestedScopes(features: FeatureFlags): string[] {
  const out = [...BASE_SCOPES]
  if (features.offlineSchedules) out.push(...FEATURE_SCOPES.offline_schedules)
  if (features.budgetUsage) out.push(...FEATURE_SCOPES.budget_usage)
  return out
}

/** The path of the redirect URL the account admin registers (T8 serves it). */
export const OAUTH_CALLBACK_PATH = '/api/oauth-connection/callback'

/** Every code the server may put in a view or a health row; anything else is stored as 'internal'. */
export const HEALTH_ERROR_CODES: readonly string[] = Object.freeze(['network', 'timeout', 'http_5xx', 'invalid_client', 'redirect_mismatch', 'internal'])
