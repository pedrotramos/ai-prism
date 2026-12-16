// D67: whether the client shows anything about the OAuth app connection. It follows the build flag (OAUTH_CONNECTION_SUPPORTED): while no
// feature is supported (2.0.0), the admin card, the account-menu rows and the budget notice do not render and /api/oauth-connection* is
// never called. The server routes stay registered and answer `unsupported`. No runtime setting: the e2e specs of the connection force the
// UI on with `globalThis.__AI_PRISM_OAUTH_UI__ = true` (an init script), which only reveals UI whose server side still answers `unsupported`.
import { OAUTH_ADMIN_CARD_FEATURES, OAUTH_CONNECTION_SUPPORTED, type FeatureFlags } from '../../../shared/oauthConnection.ts'

export function oauthConnectionUiEnabled(supported: Record<string, boolean> = OAUTH_CONNECTION_SUPPORTED, force: unknown = (globalThis as Record<string, unknown>).__AI_PRISM_OAUTH_UI__): boolean {
  return force === true || Object.values(supported).some(Boolean)
}

/** sched-g-t6: the admin card alone, for the features in OAUTH_ADMIN_CARD_FEATURES (offline schedules). It makes no per-user request. */
export function oauthAdminCardEnabled(features: FeatureFlags = OAUTH_ADMIN_CARD_FEATURES): boolean {
  return Object.values(features).some((v) => v === true)
}

/** The features the admin card shows a row for. */
export function adminCardFeatures(features: FeatureFlags = OAUTH_ADMIN_CARD_FEATURES): (keyof FeatureFlags)[] {
  return (Object.keys(features) as (keyof FeatureFlags)[]).filter((k) => features[k] === true)
}
