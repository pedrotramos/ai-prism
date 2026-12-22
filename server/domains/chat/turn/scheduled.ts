import type { FiredRun } from '../../../db/scheduleFire.ts'
import type { StartedTurn, TurnResult } from '../../schedules/fireRuns.ts'
import { randomUUID } from 'node:crypto'
import { ensureReady } from '../../../middleware/ensureReady.ts'
import { offlineGatewayStatus } from '../../schedules/offlineGateway.ts'
import { hasRecordedWebSearch, splitOfflineTools, toTurnRef } from '../../../../shared/schedulesOffline.ts'
import { warmWebSearch } from '../../web/webSearch/index.ts'
import { webSearchEngine } from '../../web/webSearchEngine.ts'
import { turnRunner } from '../turnRunner.ts'
import type { RunnerResponse } from '../turnRunner.ts'
import { addMessage, listMessages } from '../../../db/messages.ts'
import { createSession, deleteSession, updateSession } from '../../../db/sessions.ts'
import { logger } from '../../../log.ts'
import { bufferTurnUsage, currentUsageScope, dropTurnUsage, flushTurnUsage, runWithUsageScope, setUsageSession, turnAnswerCost } from '../../../usage.ts'
import { turnLock } from '../turnLock.ts'
import { indexSessionMessages, updateSessionEmbedding } from '../../../lib/embeddings.ts'
import type { Loose } from './types.ts'
import { turnOptionsFor } from './options.ts'
import { codedError, heartbeatSend, runOutcome, turnRunErrorCode } from './runGlue.ts'
import { createTurnCancel } from './cancel.ts'
import { prepareTurn } from './prepare.ts'
import { runAssistantTurn } from './engine.ts'
import { finishTurn } from './finish.ts'

// ---- the scheduled turn (scheduled tasks, sched-t3; design-schedules-jobs.md 5.4, 14.3 T3) ----
// A scheduled run is an ORDINARY CHAT TURN as the user: the same turnOptionsFor → prepareTurn → runAssistantTurn → finishTurn as /api/chat for a NEW chat, with
// the user's own token (the one the owner's offline grant minted), in her own new chat, titled with the schedule's name. Differences from /api/chat, each
// deliberate: no browser (TurnRunner.start gives the engine a response nobody watches), no attachments, no AI title (the name is the title), no completion hooks
// (a scheduled prompt teaches the memory nothing), and the usage rows carry kind 'scheduled' (still the user's, on her ledger). It never touches the app SP.
// <schedule-turn>
export async function startScheduledTurn(input: { ownerEmail: string; token: string; run: FiredRun }): Promise<StartedTurn> {
  const { ownerEmail, token, run } = input
  const appUrl = String(process.env.DATABRICKS_APP_URL || '')
  const req: Loose = {
    id: `sched-${randomUUID()}`,
    email: ownerEmail,
    token,
    usageScope: null,
    body: {},
    params: {},
    files: [],
    protocol: 'https',
    get: (h: string) => (h.toLowerCase() === 'host' && appUrl ? appUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : undefined),
  }
  await ensureReady(req)
  // the request /api/chat would receive for this prompt: the options come from the SAME function
  // the tools an OFFLINE run may use: what the offline grant can reach (shared/schedulesOffline.ts); the rest is withheld and disclosed, never attempted
  const gateway = offlineGatewayStatus()
  const split = splitOfflineTools(run.tools, gateway)
  // A scheduled turn offers EXACTLY what its schedule recorded (what the card disclosed): native web search only when 'web-search' was recorded and the gateway accepts the
  // offline grant, never from the general default-on availability. A schedule that recorded it must HAVE it: the user is not here to retry a turn that started with a cold
  // availability cache (the decision reads cached state only), so the probe is awaited once, with the owner's token, before the turn decides.
  const webSearchOffered = gateway !== 'denied' && hasRecordedWebSearch(split.kept)
  if (webSearchOffered) {
    await warmWebSearch({ token, email: ownerEmail, env: await webSearchEngine.env(ownerEmail, token) }).catch(() => {})
  }
  // the recorded refs (strings like 'genie-one', or objects) become the refs the turn builds its tools from; an unknown one is ignored
  const payload: Loose = { prompt: run.prompt, enabledTools: split.kept.map(toTurnRef).filter((r) => r !== null) }
  if (run.model) payload.model = run.model
  if (run.language) Object.assign(payload, { responseLang: run.language, uiLang: run.language })
  const opts: Loose = { ...(await turnOptionsFor(req, payload)), noScheduleTool: true, offline: { dropped: split.dropped, webSearch: webSearchOffered } } // an unattended run never proposes another schedule
  // the owner's cap, BEFORE a chat exists: at the cap nothing is created and the caller waits for a slot
  await turnRunner.checkLimit(ownerEmail, token)
  const title = run.name
  const sessionId = String(await createSession(ownerEmail, token, title, opts.auto ? 'auto' : opts.model, opts.systemPrompt, opts.enabledToolRefs, null, false))
  let started
  try {
    started = await turnRunner.start({ ownerEmail, token, sessionId, route: 'schedule', runAs: 'user', skipLimit: true }, (res) => runScheduledBody({ req, res, run, opts, sessionId, title }))
  } catch (e) {
    await deleteSession(ownerEmail, token, sessionId).catch(() => {}) // the run never began: no empty chat is left behind
    throw e
  }
  const done: Promise<TurnResult> = started.done.then((r) => {
    const v = (r.value ?? { status: 'failed', errorCode: 'turn_failed', costUsd: null, unpriced: true }) as Pick<TurnResult, 'status' | 'errorCode' | 'costUsd' | 'unpriced'>
    return { status: v.status, errorCode: v.errorCode, sessionId, turnRunId: started.run.runId, costUsd: v.costUsd, unpriced: v.unpriced }
  })
  return { runId: started.run.runId, done }
}

async function runScheduledBody(a: { req: Loose; res: RunnerResponse; run: FiredRun; opts: Loose; sessionId: string; title: string }): Promise<Pick<TurnResult, 'status' | 'errorCode' | 'costUsd' | 'unpriced'>> {
  const { req, res, run, opts, sessionId, title } = a
  const t: Loose = { failed: null, messageId: null }
  const outcome = async (costUsd: number | null) => {
    try {
      await res.run?.finish({ ...runOutcome(t, res), messageId: t.messageId ?? null })
    } catch (e: Loose) {
      logger.warn('turn run could not be finished', { err: e })
    }
    const o = runOutcome(t, res)
    return { status: o.status === 'succeeded' ? ('succeeded' as const) : o.status === 'cancelled' ? ('cancelled' as const) : ('failed' as const), errorCode: o.errorCode, costUsd, unpriced: costUsd == null }
  }
  let cost: number | null = null
  await runWithUsageScope({ email: req.email, token: req.token, kind: 'scheduled', sessionId }, async () => {
    const store = currentUsageScope()
    req.usageScope = store
    let release: Loose = null
    const send: Loose = heartbeatSend(res, () => release)
    const cancel: Loose = createTurnCancel(res, () => release, () => sessionId)
    try {
      release = turnLock.acquire(sessionId, { by: req.email })
      if (!release) throw codedError('turn_in_flight')
      setUsageSession(sessionId)
      bufferTurnUsage(store)
      await addMessage(req.email, req.token, { sessionId, role: 'user', content: run.prompt, attachments: null })
      send({ type: 'meta', sessionId: String(sessionId), isNew: true, title, request_id: String(req.id || '') })
      const history = await listMessages(req.email, req.token, sessionId)
      const ctx = await prepareTurn({ route: 'chat', interactive: false, req, res, send, sessionId, history, userText: run.prompt, opts, chartState: { nextId: 1, items: [] }, signal: cancel.signal, cancel })
      const result = await runAssistantTurn(ctx)
      if (result.error) t.failed = result.error
      const finished = await finishTurn(ctx, result, { cancel, blocksEvent: { sessionId: String(sessionId) } })
      t.messageId = finished.assistantMsg?.id ?? null
      cost = turnAnswerCost(store)
      if (!cancel.gone && finished.assistantMsg) {
        // the chat is the user's: it is searchable like any other (best effort, never fatal to the run)
        const quiet = (what: string) => (e: Loose) => {
          if (!cancel.signal.aborted) logger.warn(what, { err: e })
        }
        await Promise.all([
          updateSessionEmbedding(req, sessionId, history, { signal: cancel.signal }).catch(quiet('embedding update failed')),
          indexSessionMessages(req, sessionId, { signal: cancel.signal }).catch(quiet('message embedding index failed')),
          cancel.guard(() => updateSession(req.email, req.token, sessionId, {})).catch(quiet('session update failed')),
        ])
      }
      send({ type: 'done' })
      res.end()
    } catch (e: Loose) {
      t.failed = e
      logger.warn('scheduled turn failed', { run_id: run.runId, code: turnRunErrorCode(e) })
      try {
        send({ type: 'error', error: turnRunErrorCode(e), code: turnRunErrorCode(e) })
        send({ type: 'done' })
      } catch {
        // a run that cannot say so is still ended below
      }
      res.end()
    } finally {
      if (cancel.gone) dropTurnUsage(store)
      else flushTurnUsage(store)
      release?.()
    }
  })
  return outcome(cost)
}
// </schedule-turn>
