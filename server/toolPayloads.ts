// Who may read the raw payload (arguments and result) of a tool call in a shared chat (ui-polish-r3, D84, "minimization").
//
// The payload is data a person fetched with THEIR token. In a chat other people read (a project today, shares in the next PRs) it
// stays with the author of the turn: `chat_messages.sent_by`, stamped by the database from the transaction identity (a client
// cannot set it). A message with no author (written before migration 0009) is its chat's creator's. The admin policy
// `sharing.sharedToolPayloads = 'all'` lifts the rule. The call itself (name, label, status) is always listed.
//
// Application-level on purpose: row-level security cannot hide a column, and the app is the only reader of these tables.
import { readSharingPolicy } from './domains/artifacts/sharingPolicy.ts'

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> // any: pg rows are untyped
}

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase()

/** The author of a message row: its sent_by, else the chat's creator (a row from before 0009). Lowercase. */
export const authorOfMessage = (row: { sent_by?: unknown; session_owner?: unknown }): string => norm(row.sent_by ?? row.session_owner)

/**
 * `(messageId) => boolean`: true when the payload of that message's tool calls is NOT for `me`.
 * The admin policy is read at most ONCE, and only when a message of someone else's actually has tool calls in the thread: a chat
 * of one's own (every personal chat) costs no extra statement.
 */
export async function payloadHiddenFor(
  c: Queryable,
  me: unknown,
  toolMessageIds: Iterable<unknown>,
  authorOf: ReadonlyMap<unknown, string>
): Promise<(messageId: unknown) => boolean> {
  const who = norm(me)
  let foreign = false
  for (const id of toolMessageIds) {
    if (authorOf.get(id) !== who) {
      foreign = true
      break
    }
  }
  if (!foreign) return () => false
  if ((await readSharingPolicy(c)).sharedToolPayloads === 'all') return () => false
  return (messageId) => authorOf.get(messageId) !== who
}
