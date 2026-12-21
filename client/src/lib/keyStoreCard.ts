// The key store block of the admin card (sched-k4 QA r1; the view is server/domains/schedules/schedulesAdminView.ts, the field names are the docs' of PR #384): where the keys live
// (keyStore.backend and .location: a scope or schema NAME, never a key), why (keyStore.reason) and what the ring's state means with the action for it. Pure, so it is tested
// without a browser; the card only renders it.

export type KeyRingState = 'ok' | 'key_unavailable' | 'uc_secrets_unavailable' | 'key_store_unavailable' | 'not_configured'
export interface KeyStoreView {
  backend: 'uc' | 'secret_scope'
  location: string
  reason: string | null
  draining: number
  warnings: string[]
  unreadable?: string[]
  exposedPrincipals?: string[]
}

export type KeyStoreCardState = 'ok' | 'draining' | 'exposed' | 'missing' | 'unavailable' | 'not_configured'
export interface KeyStoreCard {
  backend: 'uc' | 'secret_scope'
  location: string
  /** only a reason the app knows; anything else is not echoed */
  reason: 'privilege_model_1_0' | 'operator' | null
  /** the i18n key of the reason's sentence: it depends on the backend (a 1.0 metastore with the owned-schema rung keeps its keys in a SCHEMA, not a scope) */
  reasonKey: string | null
  state: KeyStoreCardState
  draining: number
  unreadable: number
  /** the extra ACL principals (display names or ids; at most 10, each trimmed): never key material */
  exposedPrincipals: string[]
  /** how many more than the ten shown */
  exposedMore: number
  /** a secret scope can be read by every workspace admin: the card says so once, quietly, and points at the audit query */
  scopeAuditNote: boolean
  /** i18n key of what the administrator does about it; null when nothing is to be done */
  actionKey: string | null
}

const P = 'admin.oauthConnection.keyStore.action.'
const MAX_PRINCIPALS = 10
const MAX_PRINCIPAL_LEN = 128

function reasonKeyOf(reason: KeyStoreCard['reason'], backend: KeyStoreCard['backend']): string | null {
  if (reason === 'operator') return 'admin.oauthConnection.keyStore.reason.operator'
  if (reason === 'privilege_model_1_0') return `admin.oauthConnection.keyStore.reason.privilege_model_1_0.${backend === 'uc' ? 'uc' : 'secret_scope'}`
  return null
}

/** null when the server sent no keyStore block (an older server). Exposed beats draining; a missing primary key beats both. */
export function keyStoreCard(s: { keyRingState: KeyRingState; keyStore?: KeyStoreView | null }): KeyStoreCard | null {
  const k = s.keyStore
  if (!k) return null
  const reason = k.reason === 'privilege_model_1_0' || k.reason === 'operator' ? k.reason : null
  let state: KeyStoreCardState
  let actionKey: string | null
  if (s.keyRingState === 'key_unavailable') [state, actionKey] = ['missing', `${P}missing`]
  else if (s.keyRingState === 'uc_secrets_unavailable' || s.keyRingState === 'key_store_unavailable') [state, actionKey] = ['unavailable', `${P}unavailable`]
  else if (s.keyRingState === 'not_configured') [state, actionKey] = ['not_configured', `${P}notConfigured`]
  else if (k.warnings.includes('key_store_exposed')) [state, actionKey] = ['exposed', `${P}exposed`]
  else if (k.draining > 0) [state, actionKey] = ['draining', `${P}draining`]
  else [state, actionKey] = ['ok', null]
  const principals = (k.exposedPrincipals ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0).map((x) => x.slice(0, MAX_PRINCIPAL_LEN))
  return {
    backend: k.backend,
    location: k.location,
    reason,
    reasonKey: reasonKeyOf(reason, k.backend),
    state,
    draining: k.draining,
    unreadable: k.unreadable?.length ?? 0,
    exposedPrincipals: principals.slice(0, MAX_PRINCIPALS),
    exposedMore: Math.max(0, principals.length - MAX_PRINCIPALS),
    scopeAuditNote: k.backend === 'secret_scope',
    actionKey,
  }
}
