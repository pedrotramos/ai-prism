import { SpanStatusCode } from '@opentelemetry/api'
import type { Loose } from './types.ts'

// ---- chat.turn: the root span of a turn ----
//
// chat.turn{session.id, route, model, caps, status, request_id} wraps the whole
// route handler and is the ACTIVE span while it runs, so every llm.call and
// tool.call of the turn (and the intent, embedding and title calls) is its
// child. `status`: ok | error (the turn failed) | cancelled (the client left) |
// rejected (answered 4xx before streaming: 409 turn_in_flight, 403, 404, 400).
// A cancelled turn also records `saved`: true exactly when the answer's commit
// resolved (the cancel came after COMMIT); false when it was dropped or rolled
// back (see createTurnCancel).
// `caps` lists the capabilities gated on for the turn (e.g. "deck,document").
// Like llm.call/tool.call it never carries prompt text or e-mails.
export function capsAttr(caps: Loose) {
  return Object.keys(caps || {})
    .filter((k) => caps[k] === true)
    .sort()
    .join(',')
}

export function endTurnSpan(t: Loose, res: Loose) {
  try {
    const status = t.cancel?.gone || t.cancel?.stopped ? 'cancelled' : t.failed ? 'error' : res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'rejected' : 'ok'
    t.span.setAttribute('status', status)
    if (status === 'cancelled') t.span.setAttribute('saved', !!t.saved)
    if (status === 'error') t.span.setStatus({ code: SpanStatusCode.ERROR, message: t.failed?.name || 'Error' })
    else if (status === 'ok') t.span.setStatus({ code: SpanStatusCode.OK })
    t.span.end()
  } catch {
    // telemetry never breaks the turn it observes
  }
}
