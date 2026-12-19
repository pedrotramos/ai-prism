import './zodJitless.ts' // before the schemas: no `new Function` probe under the enforced CSP
import { turnEventSchema, type TurnEvent } from '../../../shared/contracts/turnEvents.ts'

// Strict under the test runner (a frame off the contract fails the test); log-and-pass in the browser, so a server newer than the client never drops a frame.
const STRICT = typeof process !== 'undefined' && !!process.env?.NODE_TEST_CONTEXT

/** Validate one parsed SSE frame against the turn contract. Returns the frame (typed) either way; reports only paths and codes, never values. */
export function checkTurnEvent(raw: unknown, strict: boolean = STRICT): TurnEvent {
  const r = turnEventSchema.safeParse(raw)
  if (r.success) return r.data
  const summary = r.error.issues.map((i) => `${i.path.map(String).join('.') || '(frame)'}:${i.code}`).join(', ')
  const type = typeof (raw as { type?: unknown } | null)?.type === 'string' ? (raw as { type: string }).type : '?'
  if (strict) throw new Error(`turn event off contract (${type}): ${summary}`)
  console.warn(`[turn-events] frame off contract (${type}): ${summary}`)
  return raw as TurnEvent
}
