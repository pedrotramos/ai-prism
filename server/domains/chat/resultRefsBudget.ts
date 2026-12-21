// The stored size of chat_tool_calls.result_refs (migration 0035): ONE set of numbers for the application and one for the database, so an accepted
// ref can never fail the commit of the answer it belongs to.
//
//   REFS_MAX_BYTES      what the app lets itself store (JSON.stringify bytes): 512 KiB
//   REFS_DB_MAX_BYTES   what the CHECK of 0035 refuses (octet_length(result_refs::text)): 1 MiB. Postgres renders jsonb with a space after every
//                       `:` and `,`, and the shape is fixed (at most 4 items, 1,000 columns each), so the text form is at most a few tens of KiB
//                       longer than JSON.stringify: half a MiB of headroom is far more than it needs.
//
// fitRefsToBudget is the ONE write-time entry point (insertOwnedToolCalls calls it) and it works in three steps, none of which throws:
//   1. every field that counts toward the stored size is capped or dropped, whatever it was handed: only the known keys survive (an unknown key
//      is never copied), a string over its cap is cut (a column name or type) or drops what it belongs to (an id, a SQL, the deep link), the
//      items and the columns have a count cap, and the characters Postgres jsonb refuses (NUL, a lone surrogate) are cleaned;
//   2. what is left is measured against REFS_MAX_BYTES, and the LAST items go until it fits (the first ones are the answer's main results);
//   3. if it STILL does not fit, the deep link goes, and then nothing is stored (null).
// A reason is logged without any SQL. server/domains/chat/resultRefsBudget.test.ts ties the two constants to the migration text and runs the worst inputs.
import { logger } from '../../log.ts'

export const REFS_MAX_BYTES = 512 * 1024
export const REFS_DB_MAX_BYTES = 1024 * 1024
/** items per answer, and the longest SQL kept (the read-only gate and the capture use the same numbers) */
export const REFS_MAX_ITEMS = 4
export const REFS_MAX_SQL_CHARS = 20_000
/** columns kept per item, and the longest column name / type kept */
export const REFS_MAX_COLUMNS = 1000
export const REFS_MAX_NAME_CHARS = 256
export const REFS_MAX_TYPE_CHARS = 64
/** the longest deep link kept (a same-workspace Genie link is a few hundred characters), and the longest id of a conversation, response, item, space... */
export const REFS_MAX_LINK_CHARS = 2048
export const REFS_MAX_ID_CHARS = 512

export const refsBytes = (refs: unknown): number => Buffer.byteLength(JSON.stringify(refs ?? null))

type Loose = Record<string, unknown>
type Column = { name: string; type?: string }

const isObject = (v: unknown): v is Loose => !!v && typeof v === 'object' && !Array.isArray(v)

/** The characters a Postgres jsonb value cannot hold: NUL, and a lone surrogate (JSON.stringify writes it as \udXXX, which jsonb refuses). */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
const clean = (s: string): string => s.replace(/\u0000/g, '').replace(LONE_SURROGATE, '\ufffd')

/** A string within `max` characters, cleaned, or null (not a string, empty after cleaning, or over the cap: it is not cut, it is not trusted). */
function idField(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const out = clean(v)
  return out && out.length <= max ? out : null
}

/**
 * The SQL (I4, provenance): kept EXACTLY as Genie wrote it, or not at all. jsonb cannot hold a NUL or a lone surrogate, and cleaning them would change
 * what runs, so an item whose SQL has one is not exportable (it is dropped, never altered). Not trimmed, not normalised.
 */
function exactSql(v: unknown, max: number): string | null {
  if (typeof v !== 'string' || !v || v.length > max) return null
  return clean(v) === v ? v : null
}

function cutField(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const out = clean(clean(v).slice(0, max)) // cut, then clean again: the cut can split a surrogate pair
  return out || null
}

function sanitizeColumns(v: unknown): Column[] {
  if (!Array.isArray(v)) return []
  const out: Column[] = []
  for (const c of v.slice(0, REFS_MAX_COLUMNS)) {
    const name = isObject(c) ? cutField(c.name, REFS_MAX_NAME_CHARS) : null
    if (!name) continue // a column with no name is of no use to the file
    const type = isObject(c) ? cutField(c.type, REFS_MAX_TYPE_CHARS) : null
    out.push(type ? { name, type } : { name })
  }
  return out
}

/** One item with ONLY its known keys, every one inside its cap; null when a field that cannot be cut is missing or over its cap. */
function sanitizeItem(v: unknown): Loose | null {
  if (!isObject(v)) return null
  const common = { columns: sanitizeColumns(v.columns), inlineRows: Number.isFinite(v.inlineRows) ? Math.max(0, Math.floor(v.inlineRows as number)) : 0, truncated: v.truncated === true }
  if (v.kind === 'genie-one') {
    const [conversationId, responseId, itemId] = [v.conversationId, v.responseId, v.itemId].map((x) => idField(x, REFS_MAX_ID_CHARS))
    const sql = exactSql(v.sql, REFS_MAX_SQL_CHARS)
    // I5: exportable only if Genie's OWN statement succeeded (the capture records it, typed, from genie_get_query_result); nothing else is stored
    if (!conversationId || !responseId || !itemId || !sql || v.genieState !== 'SUCCEEDED') return null
    return { kind: 'genie-one', conversationId, responseId, itemId, sql, genieState: 'SUCCEEDED', ...common }
  }
  if (v.kind === 'genie-space') {
    const [spaceId, conversationId, messageId, attachmentId] = [v.spaceId, v.conversationId, v.messageId, v.attachmentId].map((x) => idField(x, REFS_MAX_ID_CHARS))
    if (!spaceId || !conversationId || !messageId || !attachmentId) return null
    return { kind: 'genie-space', spaceId, conversationId, messageId, attachmentId, ...common }
  }
  return null // a kind this version does not know is not stored
}

/** The refs to store: capped field by field, then trimmed to the budget; null when nothing is left or the value is not refs at all. Never throws. */
export function fitRefsToBudget<T>(
  refs: T,
  { log = (m: string, f: Record<string, unknown>) => logger.warn(`${m}: ${String(f.reason)} (items ${String(f.items)}, kept ${String(f.kept)})`) }: { log?: (message: string, fields: Record<string, unknown>) => void } = {}
): T | null {
  if (!isObject(refs) || !Array.isArray(refs.items)) return null
  if (refs.deepLink != null && typeof refs.deepLink !== 'string') return null
  const original = refs.items.length
  const reasons: string[] = []

  let deepLink: string | null = null
  if (typeof refs.deepLink === 'string' && refs.deepLink) {
    deepLink = idField(refs.deepLink, REFS_MAX_LINK_CHARS)
    if (!deepLink) reasons.push('deep link over its cap')
  }
  const items: Loose[] = []
  for (const raw of refs.items.slice(0, REFS_MAX_ITEMS)) {
    const item = sanitizeItem(raw)
    if (item) items.push(item)
    else reasons.push('an item that is not exportable (a missing or oversized field, or Genie\'s statement did not succeed)')
  }
  if (original > REFS_MAX_ITEMS) reasons.push('more items than the cap')

  let kept: { deepLink: string | null; items: Loose[] } = { deepLink, items }
  while (kept.items.length && refsBytes(kept) > REFS_MAX_BYTES) {
    kept.items.pop()
    if (!reasons.includes('over the storage budget')) reasons.push('over the storage budget')
  }
  if (refsBytes(kept) > REFS_MAX_BYTES) kept = { deepLink: null, items: [] } // unreachable with the caps above; the budget is the last word
  if (reasons.length) {
    log('genie_refs_over_budget', { reason: reasons.join('; '), items: original, kept: kept.items.length, dropped: original - kept.items.length, budgetBytes: REFS_MAX_BYTES })
  }
  if (!kept.items.length && !kept.deepLink) return null
  // an input that was already inside every cap and the budget comes back unchanged (same values, same order)
  return kept as unknown as T
}
