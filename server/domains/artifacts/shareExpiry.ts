// Share expiry (w1-share): the request is `expiresIn: { value, unit: 'hours' | 'days' } | null` (null = never expires) or the legacy
// `expiresInDays`. It is checked against the admin policy: the custom maximum is `maxExpiryDays`, and "never" needs `allowNeverExpire`.
// Pure (no database): the create and the PATCH route share it, and the database stores `expires_at` NULL for never (migration 0031).
export const DEFAULT_EXPIRY_DAYS = 30

export type ExpiryUnit = 'hours' | 'days'
export interface ExpiryLabel {
  value: number
  unit: ExpiryUnit
}
export interface ExpiryPolicy {
  maxExpiryDays: number
  allowNeverExpire: boolean
}
export type ResolvedExpiry =
  | { ok: true; hours: number; never: false; label: ExpiryLabel }
  | { ok: true; hours: null; never: true; label: null }
  | { ok: false; error: 'expiry_out_of_range' | 'never_expire_disabled' }

const OUT: ResolvedExpiry = { ok: false, error: 'expiry_out_of_range' }
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)

/** `body` is the request object (only `expiresIn` and `expiresInDays` are read). `expiresIn` wins; nothing sent = the default window. */
export function resolveExpiry(body: { expiresIn?: unknown; expiresInDays?: unknown }, policy: ExpiryPolicy): ResolvedExpiry {
  const maxHours = policy.maxExpiryDays * 24
  const interval = (value: unknown, unit: unknown): ResolvedExpiry => {
    if (!isInt(value) || value < 1 || (unit !== 'hours' && unit !== 'days')) return OUT
    const hours = unit === 'days' ? value * 24 : value
    if (hours > maxHours) return OUT
    return { ok: true, hours, never: false, label: { value, unit } }
  }
  if ('expiresIn' in body && body.expiresIn !== undefined) {
    const e = body.expiresIn
    if (e === null) return policy.allowNeverExpire ? { ok: true, hours: null, never: true, label: null } : { ok: false, error: 'never_expire_disabled' }
    if (typeof e !== 'object' || Array.isArray(e)) return OUT
    return interval((e as Record<string, unknown>).value, (e as Record<string, unknown>).unit)
  }
  if (body.expiresInDays !== undefined) return interval(body.expiresInDays, 'days')
  return interval(Math.min(DEFAULT_EXPIRY_DAYS, policy.maxExpiryDays), 'days')
}

/** The audit detail of a choice: `{ value, unit }` or the word `never`. */
export function expiryLabel(r: Extract<ResolvedExpiry, { ok: true }>): ExpiryLabel | 'never' {
  return r.never ? 'never' : r.label
}
