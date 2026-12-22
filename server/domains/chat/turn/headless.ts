import { currentRunAs } from '../../../runIdentity.ts'
import { bufferTurnUsage, currentUsageScope, flushTurnUsage, runWithUsageScope, setUsageSession } from '../../../usage.ts'
import { turnLock } from '../turnLock.ts'
import { createHeadlessRequest, createHeadlessResponse } from '../../schedules/headlessResponse.ts'
import { makeSend } from '../../../sse.ts'
import { getUserModels, resolveModelId } from '../../../models.ts'
import { parseTurnToolRefs } from '../../schedules/admission.ts'
import { getSessionChartCandidates } from '../../../db/chartCandidates.ts'
import { listMessages } from '../../../db/messages.ts'
import { updateSession } from '../../../db/sessions.ts'
import { supportsReasoning } from '../../../llm.ts'
import { logger } from '../../../log.ts'
import type { Loose } from './types.ts'
import { codedError, headlessErrorCode } from './runGlue.ts'
import { awaitSessionDrain } from './cancel.ts'
import { prepareTurn } from './prepare.ts'
import { runAssistantTurn, runCompletionHooks } from './engine.ts'
import { finishTurn } from './finish.ts'

// ---- the headless turn (scheduled agents, W4-4b) ----
//
// The same prepareTurn → runAssistantTurn → finishTurn the three routes run, driven by a synthetic request and
// response (server/domains/schedules/headlessResponse.ts) instead of an Express one. It acts as the agent's OWNER (C-09, ADR-0031:
// `req.token` is the owner's offline-grant token; the caller opened withRunIdentity({ runAs: 'user' }) around the whole run), on
// the owner's rows (`req.email`, the RLS identity). Differences from a route, each deliberate:
//   - the model's tools are exactly the agent's admitted refs (no Python, no adopted connections, no web search
//     unless listed), the capabilities are the granted ones whatever the prompt says, and no intent classifier,
//     authored skill, history retrieval or context provider runs (providers/hooks only with { headless: true });
//   - an abort (timeout, cost cap, shutdown) is not a client cancel: the spend happened, so the turn's ledger rows
//     are FLUSHED (never dropTurnUsage) and the partial answer is committed with a notice;
//   - no title, no embedding: the session already has its title, and an unattended chat is not indexed.
export interface HeadlessTurnInput {
  email: string
  token: string
  requestId: string
  sessionId: string
  userText: string
  opts: { model: string; systemPrompt: string; reasoningEffort: 'low' | 'medium' | 'high' | null; toolRefs: string[]; lang: 'en' | 'pt' | 'es' }
  signal: AbortSignal
  onEvent?: (e: { type: string }) => void
}

export interface HeadlessTurnResult {
  status: 'ok' | 'error' | 'aborted'
  messageId: string | null
  finishReason: string | null
  stoppedEarly: 'loop' | 'ceiling' | null
  toolNames: string[]
  errorCode: string | null
}

const HEADLESS_ABORT_NOTICE: Record<string, string> = {
  en: '\n\n_This scheduled run was stopped before it finished (time or cost limit); the answer above is partial._',
  pt: '\n\n_Esta execução agendada foi interrompida antes de terminar (limite de tempo ou de custo); a resposta acima está parcial._',
  es: '\n\n_Esta ejecución programada se detuvo antes de terminar (límite de tiempo o de costo); la respuesta anterior es parcial._',
}

function headlessToolId(resolver: Loose): string | null {
  if (!resolver) return null // a name the model made up has no resolver
  if (resolver.kind === 'mcp-external' && resolver.ref?.connectionName) return `mcp:${resolver.ref.connectionName}`
  if (resolver.kind === 'mcp-external-error' && resolver.connectionName) return `mcp:${resolver.connectionName}`
  if (resolver.kind === 'agent' && typeof resolver.key === 'string') return `agent:${resolver.key}` // the catalog key the server resolved, never the model's text
  return typeof resolver.toolName === 'string' ? resolver.toolName : null // set by buildToolDefs from the server's own tool names
}

export async function runTurnHeadless(input: HeadlessTurnInput): Promise<HeadlessTurnResult> {
  if (currentRunAs() !== 'user') throw new Error('runTurnHeadless runs only as the agent\'s owner (withRunIdentity({ runAs: "user" }) with the owner\'s offline-grant token); there is no app-SP run')
  // the ledger rows go through a usage scope; open one when the caller (executeAgentRun) did not
  if (!currentUsageScope()) return runWithUsageScope({ email: input.email, token: input.token, kind: 'scheduled', sessionId: input.sessionId }, () => runTurnHeadless(input))
  const { email, token, requestId, sessionId, userText, opts, signal, onEvent } = input
  const store = currentUsageScope()
  const release = turnLock.acquire(sessionId, { by: email })
  if (!release) throw codedError('turn_in_flight')
  const res = createHeadlessResponse(onEvent)
  const rawSend = makeSend(res)
  const send = (obj: Loose) => {
    release.touch?.()
    rawSend(obj)
  }
  const req = createHeadlessRequest({ email, token, requestId, usageScope: store })
  const out: HeadlessTurnResult = { status: 'error', messageId: null, finishReason: null, stoppedEarly: null, toolNames: [], errorCode: null }
  try {
    await awaitSessionDrain(sessionId)
    setUsageSession(sessionId)
    bufferTurnUsage(store)
    await getUserModels(req)
    const model = resolveModelId(opts.model)
    if (model !== opts.model) throw codedError('model_not_allowed') // an unattended run never swaps the approved model
    const parsed = parseTurnToolRefs(opts.toolRefs)
    const history = await listMessages(email, token, sessionId)
    if (history[history.length - 1]?.role !== 'user') throw codedError('session_not_ready')
    const turnOpts = {
      model,
      temperature: 0.7,
      systemPrompt: (opts.systemPrompt || '').trim(),
      reasoningEffort: opts.reasoningEffort && supportsReasoning(model, opts.reasoningEffort) ? opts.reasoningEffort : null,
      responseLang: opts.lang,
      uiLang: opts.lang,
      enabledToolRefs: parsed.refs,
      skills: undefined,
      imageModel: undefined,
    }
    // commits what it has even when aborted (finishTurn: keepOnAbort); `gone` is never set, so nothing is dropped
    const cancel = {
      gone: false,
      signal,
      keepOnAbort: true,
      commit: async (fn: Loose) => ({ committed: true, value: await fn() }),
      guard: (fn: Loose) => fn(),
    }
    const ctx = await prepareTurn({
      interactive: false, // a headless run: nobody is there to approve
      req,
      res,
      send,
      sessionId,
      history,
      userText,
      opts: turnOpts,
      chartState: await getSessionChartCandidates(email, token, sessionId),
      signal,
      cancel,
      headless: { caps: parsed.caps, webSearch: parsed.webSearch },
    })
    const result = await runAssistantTurn(ctx)
    if (signal.aborted) result.answer += HEADLESS_ABORT_NOTICE[opts.lang] || HEADLESS_ABORT_NOTICE.en
    const finished = await finishTurn(ctx, result, { cancel })
    await updateSession(email, token, sessionId, {}).catch(() => {})
    send({ type: 'done' })
    res.end()
    out.messageId = finished.assistantMsg?.id != null ? String(finished.assistantMsg.id) : null
    out.finishReason = result.finishReason ?? null
    out.stoppedEarly = result.stoppedEarly === 'loop' ? 'loop' : result.stoppedEarly ? 'ceiling' : null // 'time' reports as the ceiling it is
    // identifiers the SERVER assigned, never the model's or a remote server's text: a fixed tool name, or `mcp:<service>`
    // for any tool of an admitted catalog service (its remote tool names are metadata we do not store)
    out.toolNames = [...new Set<string>((result.toolTrace || []).map((t: Loose) => headlessToolId(ctx.toolResolvers?.get(t.name))).filter((n: Loose): n is string => !!n))]
    if (signal.aborted) out.status = 'aborted'
    else if (result.error) Object.assign(out, { status: 'error', errorCode: headlessErrorCode(result.error) })
    else out.status = 'ok'
    if (out.status === 'ok' && finished.assistantMsg) runCompletionHooks({ req, sessionId: String(sessionId), route: 'headless', userText }, { headless: true })
  } catch (e: Loose) {
    if (signal.aborted) out.status = 'aborted'
    else Object.assign(out, { status: 'error', errorCode: headlessErrorCode(e) })
    logger.warn('headless turn failed', { request_id: requestId, code: out.errorCode, status: out.status })
  } finally {
    // never dropTurnUsage here: an aborted unattended turn still spent
    flushTurnUsage(store)
    release()
  }
  return out
}
