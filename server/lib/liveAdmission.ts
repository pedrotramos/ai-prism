// Admission of a request by the caller's rank on a chat (ui-polish-r3 SH7). The ranks are the ones of server/routeClassification.ts:
// 1 view, 2 edit, 3 manage (a live recipient), 4 the creator of the chat. A project chat has no live rank (`rank` is null): the project's own
// membership decides there, in the SQL of each write, exactly as before.
//
// The answer to a caller below the rank is `403 share_read_only` when she can see the chat (she is a live recipient), and the chat's
// own 404 when she cannot (a stranger learns nothing). Every turn route asks BEFORE the SSE stream opens or the turn lock is taken.
import type { Response } from 'express'
import { getSession } from '../db/sessions.ts'

export const SHARE_READ_ONLY = 'share_read_only'

export type Admission = { ok: true; session: NonNullable<Awaited<ReturnType<typeof getSession>>> } | { ok: false; status: 403 | 404; error: string }

/** Is the caller allowed `min` on the chat? { ok: true, session } or the refusal to send. A project chat is always ok here (its SQL decides). */
export async function admit(email: string, token: string, sessionId: unknown, min: 1 | 2 | 3 | 4, belowCode: string = SHARE_READ_ONLY): Promise<Admission> {
  const session = await getSession(email, token, sessionId)
  if (!session) return { ok: false, status: 404, error: 'sessão não encontrada' }
  if (session.rank != null && session.rank < min) return { ok: false, status: 403, error: belowCode }
  return { ok: true, session }
}

/** Sends the refusal of an admission that said no. Returns true so a route can `if (refuse(res, a)) return`. */
export function sendRefusal(res: Response, a: Admission): boolean {
  if (a.ok) return false
  res.status(a.status).json({ error: a.error })
  return true
}
