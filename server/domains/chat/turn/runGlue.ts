import { startSpan } from '../../../telemetry.ts'
import { TurnRunError, runnerEnabled, turnRunner } from '../turnRunner.ts'
import type { RunnerResponse } from '../turnRunner.ts'
import { context, trace } from '@opentelemetry/api'
import { logger } from '../../../log.ts'
import { salvageTurnRun } from '../../../db/turnRuns.ts'
import type { TurnEvent } from '../../../../shared/contracts/turnEvents.ts'
import { makeSend } from '../../../sse.ts'
import { turnLock } from '../turnLock.ts'
import type { Loose } from './types.ts'
import { endTurnSpan } from './span.ts'
import { serverMsg } from './toolDefs.ts'

/** Wraps a turn route handler in its chat.turn span; handler(req, res, t). */
export function turnRoute(route: Loose, handler: Loose) {
  return (req: Loose, res0: Loose) => {
    const span = startSpan('chat.turn', { route, request_id: String(req.id || ''), 'session.id': '', model: '', caps: '' })
    const t: Loose = { span, cancel: null, failed: null, saved: false, messageId: null }
    // TURN_RUNNER=0 keeps today's attached behaviour; otherwise the turn runs DETACHED from this request (server/domains/chat/turnRunner.ts)
    const res: Loose = runnerEnabled() ? turnRunner.response(res0) : res0
    return context
      .with(trace.setSpan(context.active(), span), () => handler(req, res, t))
      .finally(async () => {
        endTurnSpan(t, res)
        await settleRun(t, res)
      })
  }
}

/**
 * The code of a failed user turn. A 401 from the gateway on a turn that runs with the USER's forwarded token means that token expired (design Q4:
 * Apps forward a short-lived access token and never a refresh token), not that the app's service principal was denied a model: `token_expired`.
 */
export function turnRunErrorCode(e: Loose): string {
  if (/\breturned 401\b/.test(String(e?.message || ''))) return 'token_expired'
  return headlessErrorCode(e)
}

/** How a detached run ended, from what the route recorded: a code, never a message. */
export function runOutcome(t: Loose, res: RunnerResponse): { status: 'succeeded' | 'failed' | 'cancelled'; errorCode: string | null } {
  const stopped = res.stopped
  if (stopped?.reason === 'lease_lost') return { status: 'failed', errorCode: 'lease_lost' }
  if (stopped?.reason === 'timeout') return { status: 'failed', errorCode: 'turn_timeout' }
  if (stopped) return { status: 'cancelled', errorCode: null }
  if (t.failed) return { status: 'failed', errorCode: turnRunErrorCode(t.failed) }
  return { status: 'succeeded', errorCode: null }
}

/** Ends the run (if one began): flushes the rest of its events, stores the outcome, tells every subscriber. Never throws into the route. */
async function settleRun(t: Loose, res: Loose) {
  if (!res?.detached || !res.run) return
  try {
    await res.run.finish({ ...runOutcome(t, res), messageId: t.messageId ?? null })
  } catch (e: Loose) {
    logger.warn('turn run could not be finished', { err: e })
  }
}

/**
 * Starts the detached run for a route that already knows its chat: 409 `turn_in_flight` (+ code turn_busy) when another process holds the chat,
 * 429 `turn_limit` past the owner's live runs. Answered BEFORE the stream opens. False = answered. A no-op with TURN_RUNNER=0.
 * `onOpen`: the caller opens the stream right after (openSse); the run is announced then.
 */
export async function beginRun(res: Loose, req: Loose, route: 'chat' | 'continue' | 'regenerate', sessionId: Loose, { onOpen = true, skipLimit = false, lang = 'pt', preamble = [] }: { onOpen?: boolean; skipLimit?: boolean; lang?: string; preamble?: Loose[] } = {}) {
  if (!res.detached) return true
  try {
    await res.begin({ ownerEmail: req.email, token: req.token, sessionId, route, lang }, { onOpen, skipLimit })
    return true
  } catch (e: Loose) {
    const refusal = e instanceof TurnRunError ? e.code : 'turn_storage_unavailable'
    if (!(e instanceof TurnRunError)) {
      // FAIL CLOSED: without durable run storage the answer could not be replayed or recovered after a disconnect, so the turn is refused BEFORE any
      // model call (retriable), never run untracked. A code and a localized message, never the database error.
      logger.warn('turn run could not be started: refusing the turn', { err: e })
    }
    const message = serverMsg(lang, 'turnStorageUnavailable')
    if (res.headersSent) {
      // a NEW chat begins after its stream opened (and its user message is saved): the preamble (meta) then an error event and the end;
      // /continue answers the saved message once storage is back
      for (const p of preamble) res.write(`data: ${JSON.stringify(p)}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'error', error: refusal === 'turn_storage_unavailable' ? message : refusal === 'turn_busy' ? 'turn_in_flight' : 'turn_limit', code: refusal })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`)
      res.end()
      return false
    }
    if (refusal === 'turn_busy') res.status(409).json({ error: 'turn_in_flight', code: 'turn_busy' })
    else if (refusal === 'turn_limit') res.status(429).json({ error: 'turn_limit' })
    else {
      res.setHeader?.('Retry-After', '5')
      res.status(503).json({ error: 'turn_storage_unavailable', message, retryable: true })
    }
    return false
  }
}

/** The notice a stopped turn carries in its saved answer (a user stop, the run-time ceiling, a restart), in the turn's language. */
export function applyStoppedByRunnerNotice(stopped: Loose, content: Loose, lang = 'pt') {
  if (!stopped?.keep) return content
  const key = stopped.reason === 'timeout' ? 'turnTimeout' : stopped.reason === 'shutdown' ? 'turnShutdown' : 'turnStopped'
  const notice = serverMsg(lang, key)
  return content ? `${content}\n\n${notice}` : notice
}

// The drain deadline's last resort (server/domains/chat/turnRunner.ts drain): a run whose engine never finished by itself keeps what it had streamed, as
// the same stopped-by-shutdown answer the engine would have saved.
turnRunner.setSalvage(async (run: Loose) => {
  const partial = run.events
    .filter((e: Loose) => e?.type === 'token')
    .map((e: Loose) => String(e.value ?? ''))
    .join('')
  const content = applyStoppedByRunnerNotice({ keep: true, reason: 'shutdown' }, partial, run.lang)
  // one assistant row per run, guarded in SQL by the run id (server/db/turnRuns.ts salvageTurnRunTx)
  const out = await salvageTurnRun(run.ownerEmail, run.userToken, run.runId, turnRunner.instanceId, { content })
  return out.messageId
})

// makeSend plus a heartbeat on the session's turn lock: every event a turn
// sends (tokens, tool progress, deck slides) marks it live, so only a turn
// silent for the lock's stale window can be taken over (server/domains/chat/turnLock.ts).
export function heartbeatSend(res: Loose, getRelease: Loose) {
  const send = makeSend(res)
  return (obj: TurnEvent) => {
    getRelease()?.touch?.()
    send(obj)
  }
}

// Takes the per-session turn lock, or answers 409 turn_in_flight and returns
// null. Call only once the caller is known to be able to use the session (her
// own, or a project chat she is a member of): taking the lock on anyone else's
// id would hold their session, and the status would reveal that it is busy.
// `by` (the sender's e-mail) is what GET /api/sessions/:id shows as busy.by.
export function lockSession(res: Loose, sessionId: Loose, by: Loose) {
  const release = turnLock.acquire(sessionId, { by })
  if (!release) res.status(409).json({ error: 'turn_in_flight' })
  return release
}

export const codedError = (code: string) => Object.assign(new Error(code), { code })

/** The stable code of a failure inside a headless turn: a code, never the message (it can carry tool or model text). */
export function headlessErrorCode(e: Loose): string {
  const code = typeof e?.code === 'string' ? e.code : ''
  if (/^[a-z][a-z0-9_]*$/.test(code)) return code
  if (/^[0-9A-Z]{5}$/.test(code) || /\b(ECONNREFUSED|ETIMEDOUT|connection terminated)\b/i.test(String(e?.message))) return 'db_error'
  const status = /\breturned (\d{3})\b/.exec(String(e?.message || ''))?.[1]
  if (status === '401' || status === '403') return 'sp_model_denied'
  if (/PERMISSION_DENIED|permission denied/i.test(String(e?.message || ''))) return 'owner_permission_denied'
  return 'gateway_error'
}
