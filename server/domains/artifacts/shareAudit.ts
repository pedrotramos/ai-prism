// The share.* audit events that are not part of a mutation's own transaction (ui-polish-r3 SH5, design §2 "Audit events").
//
// The mutations (create, recipient changes, expiry, revoke, fork, leave) write their row INSIDE the transaction that changes the data
// (server/db/shares.ts, recordAdminAction), so a change never commits without its trail. Two events describe READS, so they are best
// effort and bounded:
//   share.view     once per recipient, share and day (an in-process set: with several instances a view can be written once per instance)
//   share.denied   the caller was refused (a rank too low, a share that does not exist for her): at most DENIED_PER_WINDOW rows per
//                  person per DENIED_WINDOW_MS, so a probing script cannot flood the trail with its own attempts
// Counts and kinds only: the target is `share:<id>` (or `share:none` when the caller has no share to name) and the details a reason.
// Never an address, a token or any content. A failure to write is logged and never reaches the response.
import { withTx } from '../../db/pool.ts'
import type { Ident } from '../../db/pool.ts'
import { recordAdminAction } from '../../audit.ts'
import { logger } from '../../log.ts'

export const DENIED_PER_WINDOW = 5
export const DENIED_WINDOW_MS = 10 * 60 * 1000
const MAX_TRACKED = 20_000

const views = new Map<string, true>()
const denied = new Map<string, { windowStart: number; count: number }>()

const day = (now: number): string => new Date(now).toISOString().slice(0, 10)

/** Test hook: forgets every dedupe and rate-limit counter. */
export function resetShareAuditState(): void {
  views.clear()
  denied.clear()
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value)
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value as string)
}

/** True the first time this recipient views this share today. */
export function firstViewToday(shareId: unknown, email: unknown, now = Date.now()): boolean {
  const key = `${String(shareId)}|${String(email).trim().toLowerCase()}|${day(now)}`
  if (views.has(key)) return false
  remember(views, key, true)
  return true
}

/** True while `email` is under the denial budget of the current window (and counts this one). */
export function withinDeniedBudget(email: unknown, now = Date.now()): boolean {
  const key = String(email).trim().toLowerCase()
  const cur = denied.get(key)
  if (!cur || now - cur.windowStart >= DENIED_WINDOW_MS) {
    remember(denied, key, { windowStart: now, count: 1 })
    return true
  }
  if (cur.count >= DENIED_PER_WINDOW) return false
  cur.count++
  return true
}

async function write(email: Ident, token: Ident, action: string, shareId: unknown, details: Record<string, unknown>): Promise<void> {
  try {
    await withTx(email, token, (c) =>
      recordAdminAction(c, email, { action, target: shareId == null ? 'share:none' : `share:${String(shareId)}`, details })
    )
  } catch (e) {
    logger.warn(`share audit: ${action} not written`, { err: e })
  }
}

/** share.view, once per recipient, share and day. */
export async function auditView(email: Ident, token: Ident, shareId: unknown): Promise<void> {
  if (!firstViewToday(shareId, email)) return
  await write(email, token, 'share.view', shareId, {})
}

/** share.denied (rate-limited): `shareId` is the share the caller can see, or null when there is none to name. */
export async function auditDenied(email: Ident, token: Ident, shareId: unknown, reason: 'rank_too_low' | 'not_found'): Promise<void> {
  if (!withinDeniedBudget(email)) return
  await write(email, token, 'share.denied', shareId, { reason })
}
