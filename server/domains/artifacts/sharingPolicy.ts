// The admin policy of sharing: app_settings['sharing'] (ui-polish-r3, design §2 "Admin policy"; D84).
//
// One jsonb object under one key. The keys are exactly the design's; later PRs add VALUES (snapshot / live / chats / artifacts
// start to be enforced when the share routes land), never keys. Every read is normalized: a missing row, a hand-edited value of
// the wrong type or an unknown key reads as the DEFAULT of that key, so a bad edit can never turn sharing "all on".
//
// Enforced here (P1): `projects` (adding a member and moving a chat into a project) and `sharedToolPayloads` (who sees the
// raw tool payloads of a shared chat). The rest is stored and shown, and applies to the share routes of the next PRs.
export const SHARING_KEY = 'sharing'

export interface SharingPolicy {
  projects: 'on' | 'off'
  snapshot: 'on' | 'off'
  live: 'on' | 'off'
  chats: 'on' | 'off'
  artifacts: 'on' | 'off'
  maxRole: 'view' | 'edit' | 'manage'
  /** "Fazer minha cópia" in both modes; stored now, enforced by the share routes (SH5) */
  allowCopy: boolean
  toolPayloads: 'never' | 'owner_choice'
  sharedToolPayloads: 'author_only' | 'all'
  recipients: 'users_and_groups' | 'users_only'
  maxExpiryDays: number
  /** w1-share: an owner may share with no expiry date (`expiresIn: null`); default true */
  allowNeverExpire: boolean
}

export const SHARING_DEFAULTS: Readonly<SharingPolicy> = Object.freeze({
  projects: 'on',
  snapshot: 'on',
  live: 'off', // P7 turns it on
  chats: 'on',
  artifacts: 'on',
  maxRole: 'manage',
  allowCopy: true,
  toolPayloads: 'never',
  sharedToolPayloads: 'author_only',
  recipients: 'users_and_groups',
  maxExpiryDays: 90,
  allowNeverExpire: true,
})

export const MAX_EXPIRY_DAYS = 365
const ENUMS: Record<string, readonly string[]> = {
  projects: ['on', 'off'],
  snapshot: ['on', 'off'],
  live: ['on', 'off'],
  chats: ['on', 'off'],
  artifacts: ['on', 'off'],
  maxRole: ['view', 'edit', 'manage'],
  toolPayloads: ['never', 'owner_choice'],
  sharedToolPayloads: ['author_only', 'all'],
  recipients: ['users_and_groups', 'users_only'],
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const validExpiry = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_EXPIRY_DAYS

/** The stored value read as a complete policy: each key valid or its default. */
export function normalizeSharing(raw: unknown): SharingPolicy {
  const out: Record<string, unknown> = { ...SHARING_DEFAULTS }
  if (!isObj(raw)) return out as unknown as SharingPolicy
  for (const [k, allowed] of Object.entries(ENUMS)) {
    const v = raw[k]
    if (typeof v === 'string' && allowed.includes(v)) out[k] = v
  }
  if (validExpiry(raw.maxExpiryDays)) out.maxExpiryDays = raw.maxExpiryDays
  if (typeof raw.allowCopy === 'boolean') out.allowCopy = raw.allowCopy
  if (typeof raw.allowNeverExpire === 'boolean') out.allowNeverExpire = raw.allowNeverExpire
  return out as unknown as SharingPolicy
}

/** { patch } with the validated keys, or { error }. A PATCH-style object: only the keys sent change. */
export function validateSharingPatch(body: unknown): { patch: Partial<SharingPolicy>; error?: undefined } | { error: string; patch?: undefined } {
  if (!isObj(body)) return { error: 'sharing must be an object' }
  const patch: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body)) {
    if (k === 'allowCopy' || k === 'allowNeverExpire') {
      if (typeof v !== 'boolean') return { error: `sharing.${k} must be true or false` }
      patch[k] = v
    } else if (k === 'maxExpiryDays') {
      if (!validExpiry(v)) return { error: `sharing.maxExpiryDays must be an integer 1..${MAX_EXPIRY_DAYS}` }
      patch[k] = v
    } else if (k in ENUMS) {
      if (typeof v !== 'string' || !(ENUMS[k] as readonly string[]).includes(v)) return { error: `sharing.${k} must be one of: ${(ENUMS[k] as readonly string[]).join(', ')}` }
      patch[k] = v
    } else {
      return { error: `unknown sharing setting: ${k.slice(0, 40)}` }
    }
  }
  if (!Object.keys(patch).length) return { error: 'sharing: nothing to update' }
  return { patch: patch as Partial<SharingPolicy> }
}

/** The stored policy with a validated patch applied (the result is complete and normalized). */
export function mergeSharing(stored: unknown, patch: Partial<SharingPolicy>): SharingPolicy {
  return normalizeSharing({ ...normalizeSharing(stored), ...patch })
}

/** Reads the policy on an open transaction (any identity may read app_settings). */
export async function readSharingPolicy(c: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }): Promise<SharingPolicy> { // any: pg rows are untyped
  const r = await c.query(`SELECT value FROM app_settings WHERE key = $1`, [SHARING_KEY])
  return normalizeSharing(r.rows[0]?.value)
}
