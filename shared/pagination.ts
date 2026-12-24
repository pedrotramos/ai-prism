// Shared page arithmetic for the offset pagers (schedule run history, 10 per page). The server clamps what a client sends; the client reads the page count.
const OFFSET_MAX = 100_000

const toInt = (v: unknown): number | null => {
  if (typeof v !== 'string' || !v.trim()) return null
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) ? n : null
}

/** limit/offset from a query string: limit in 1..max (a missing, non-numeric or zero value falls back to `def`), offset in 0..OFFSET_MAX. */
export function pageBounds(q: { limit?: unknown; offset?: unknown }, { def, max }: { def: number; max: number }): { limit: number; offset: number } {
  const l = toInt(q.limit)
  const o = toInt(q.offset)
  return { limit: l === null || l === 0 ? def : Math.min(Math.max(l, 1), max), offset: o === null ? 0 : Math.min(Math.max(o, 0), OFFSET_MAX) }
}

/** Pages needed for `total` rows (never fewer than one). */
export const pageCount = (total: number, size: number): number => Math.max(1, Math.ceil(total / size))
