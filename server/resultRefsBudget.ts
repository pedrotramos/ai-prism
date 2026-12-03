// The stored size of chat_tool_calls.result_refs (migration 0035): ONE number for the application and one for the database, so an accepted
// ref can never fail the commit of the answer it belongs to.
//
//   REFS_MAX_BYTES      what the app lets itself store (JSON.stringify bytes): 512 KiB
//   REFS_DB_MAX_BYTES   what the CHECK of 0035 refuses (octet_length(result_refs::text)): 1 MiB. Postgres renders jsonb with a space after every
//                       `:` and `,`, and our shape is fixed (at most 4 items, 1,000 columns each, names capped), so the text form is at most a few
//                       tens of KiB longer than JSON.stringify: half a MiB of headroom is far more than it needs.
//
// Over the budget the LAST items are dropped (the first ones are the answer's main results) and the reason is logged without any SQL; with no
// item left only the deep link stays. This runs at WRITE time (insertOwnedToolCalls), so a ref can be trimmed but never throws and never
// fails the turn. server/resultRefsBudget.test.ts ties the two constants to the migration text.
import { logger } from './log.ts'

export const REFS_MAX_BYTES = 512 * 1024
export const REFS_DB_MAX_BYTES = 1024 * 1024
/** columns kept per item, and the length of a column name / type kept (capture-time caps; they keep the text form close to the JSON form) */
export const REFS_MAX_COLUMNS = 1000
export const REFS_MAX_NAME_CHARS = 256

interface RefsShape {
  deepLink: string | null
  items: unknown[]
}

export const refsBytes = (refs: unknown): number => Buffer.byteLength(JSON.stringify(refs ?? null))

const isRefs = (v: unknown): v is RefsShape => !!v && typeof v === 'object' && Array.isArray((v as RefsShape).items) && ((v as RefsShape).deepLink == null || typeof (v as RefsShape).deepLink === 'string')

/** The refs to store: as they are when inside the budget, trimmed when over it, null when they are not refs at all. Never throws. */
export function fitRefsToBudget<T>(refs: T, { log = (m: string, f: Record<string, unknown>) => logger.warn(m, f) }: { log?: (message: string, fields: Record<string, unknown>) => void } = {}): T | null {
  if (!isRefs(refs)) return null
  if (refsBytes(refs) <= REFS_MAX_BYTES) return refs
  const original = refs.items.length
  const kept = { deepLink: refs.deepLink ?? null, items: [...refs.items] }
  while (kept.items.length && refsBytes(kept) > REFS_MAX_BYTES) kept.items.pop()
  log('genie_refs_over_budget', { reason: 'result_refs over the storage budget', items: original, kept: kept.items.length, dropped: original - kept.items.length, budgetBytes: REFS_MAX_BYTES })
  if (!kept.items.length && !kept.deepLink) return null
  return kept as unknown as T
}
