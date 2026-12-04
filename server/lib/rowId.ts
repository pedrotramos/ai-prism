// Row ids are BIGSERIAL. The canonical decimal form (no sign, no leading zeros) is THE id at every boundary where a model or a client names a row:
// "7", "007", " 7 " and 7 are the same row, so the owner-scoped getter, the stage key and the commit's `of` all see "7". Anything that is not a BIGINT is
// not one of the caller's rows and never reaches the database (QA r1 #2 of the artifact tools).
const BIGINT_MAX = 9223372036854775807n

export function canonicalRowId(raw?: unknown): string | null {
  const text = typeof raw === 'number' ? (Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : '') : typeof raw === 'string' ? raw.trim() : ''
  if (!/^\d{1,40}$/.test(text)) return null
  const n = BigInt(text)
  return n <= BIGINT_MAX ? n.toString() : null
}
