import { GENIE_CLAIM_LEASE_SECONDS } from '../domains/genie/genie.ts'
import { getOwnedGenieConversationId, claimGenieSeed as claimOwnedGenieSeed, renewGenieSeedClaim as renewOwnedGenieSeedClaim, releaseGenieSeedClaim as releaseOwnedGenieSeedClaim, hasPriorGenieUse as hasOwnedPriorGenieUse, setOwnedGenieConversation, sessionAccessSql } from '../ownerScopedWrites.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import type { Id, Row } from './_internal.ts'

// Genie conversations are per (session, space): both read and write are gated on
// the caller owning the session (a guessed session id must not expose or extend
// another user's Genie thread).
export async function getGenieConversationId(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string) {
  return withTx(userEmail, userToken, async (c: DbClient) => getOwnedGenieConversationId(c, userEmail, sessionId, spaceId))
}

export async function setGenieConversationId(
  userEmail: Ident,
  userToken: Ident,
  sessionId: Id,
  spaceId: string,
  conversationId: string,
  seed?: { source: string; chars: number } | null,
  opts?: { claimToken?: string | null; replaces?: string | null }
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await setOwnedGenieConversation(c, userEmail, sessionId, spaceId, conversationId, seed, opts)
  })
}

export async function claimGenieSeed(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string, opts: { claimToken: string }): Promise<boolean> {
  return withTx(userEmail, userToken, (c: DbClient) => claimOwnedGenieSeed(c, userEmail, sessionId, spaceId, { claimToken: opts.claimToken, leaseSeconds: GENIE_CLAIM_LEASE_SECONDS }))
}
export async function renewGenieSeedClaim(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string, claimToken: string): Promise<boolean> {
  return withTx(userEmail, userToken, (c: DbClient) => renewOwnedGenieSeedClaim(c, userEmail, sessionId, spaceId, claimToken))
}
export async function releaseGenieSeedClaim(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string, claimToken: string): Promise<void> {
  await withTx(userEmail, userToken, (c: DbClient) => releaseOwnedGenieSeedClaim(c, userEmail, sessionId, spaceId, claimToken))
}

// SH2 (the Genie context seed): did the chat already use Genie, and the thread the seed may be built from.
export async function hasPriorGenieUse(userEmail: Ident, userToken: Ident, sessionId: Id): Promise<boolean> {
  return withTx(userEmail, userToken, (c: DbClient) => hasOwnedPriorGenieUse(c, userEmail, sessionId))
}

/**
 * The thread as the Genie seed may see it: role, content, blocks (for the labels) and the author, nothing else. No tool call, no
 * chart candidates, no sources, no reasoning, no attachments are selected or returned. A message with no author (before 0009) is
 * the chat creator's. A chat the caller may not use reads empty.
 */
export async function listSeedThread(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.id, m.role, m.content, m.blocks, m.variant_group, m.active, m.sent_by, s.user_email AS session_owner
         FROM chat_messages m
         JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
        WHERE m.session_id = $1 AND m.active ORDER BY COALESCE(m.variant_group, m.id) ASC, m.id ASC`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      role: x.role,
      content: x.content,
      blocks: x.blocks || null,
      sent_by: String(x.sent_by ?? x.session_owner).trim().toLowerCase(),
    }))
  })
}
