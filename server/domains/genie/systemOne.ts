// Thin client for the Databricks AI Gateway "System One" typesafe endpoint
// (POST /ai-gateway/typesafe/v1/systemone): one request, N typed questions, answers + usage.
//
// Never throws. Every failure is a typed `{ ok: false, reason }` (callSystemOne flattens it to null):
//   timeout      our own timer fired
//   cancelled    the caller's signal aborted (a client cancel is not an endpoint failure)
//   unavailable  the endpoint does not exist in this workspace (HTTP 404): parked for 10 minutes,
//                logged once, so a workspace without it makes no further requests
//   error        HTTP != 200/404, 422 (schema drift), invalid JSON, no answers, a network error
//
// intentRouter.ts keeps its own client in 2.0.0 (the intent router is untouched, D5). The caller
// owns the ledger row (usage is returned, not reported) and the user's own token is the credential.
import { fetchTagged, host } from '../../llm.ts'
import { logger } from '../../log.ts'
import { withSpan } from '../../telemetry.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped gateway payload
type Loose = any

export const SYSTEM_ONE_DEFAULT_TIMEOUT_MS = 1500
const UNAVAILABLE_MS = 10 * 60 * 1000
const LOG_WINDOW_MS = 10 * 60 * 1000

export interface SystemOneOk {
  ok: true
  answers: Record<string, Loose>
  usage: { input_tokens: number; output_tokens: number } | null
  model: string | null
  ms: number
}
export type SystemOneFailure = 'timeout' | 'cancelled' | 'unavailable' | 'error'
export type SystemOneResult = SystemOneOk | { ok: false; reason: SystemOneFailure }
export interface SystemOneOpts {
  timeoutMs?: number
  signal?: AbortSignal
}

const parkedUntil = new Map<string, number>()
const loggedOnce = new Set<string>()
const lastLogged = new Map<string, number>()

export function resetSystemOneForTests(): void {
  parkedUntil.clear()
  loggedOnce.clear()
  lastLogged.clear()
}

// one structured warn per failure kind per window, so a flapping endpoint cannot flood the log
function logFailure(model: string, kind: string): void {
  const key = `${model}|${kind}`
  const now = Date.now()
  const prev = lastLogged.get(key)
  if (prev !== undefined && now - prev < LOG_WINDOW_MS) return
  lastLogged.set(key, now)
  logger.warn(`system one: ${model} ${kind}`)
}

/** One request; resolves with a typed result and never rejects. */
export async function systemOneRequest(token: string, model: string, state: Record<string, unknown>, questions: Record<string, unknown>, opts: SystemOneOpts = {}): Promise<SystemOneResult> {
  try {
    if (opts.signal?.aborted) return { ok: false, reason: 'cancelled' }
    if (Date.now() < (parkedUntil.get(model) ?? 0)) return { ok: false, reason: 'unavailable' }
    return await withSpan('llm.call', { 'gen_ai.request.model': model }, () => raw(token, model, state, questions, opts))
  } catch {
    return { ok: false, reason: 'error' }
  }
}

/** The documented shape: `{ answers, usage, model, ms }`, or null on any failure. */
export async function callSystemOne(token: string, model: string, state: Record<string, unknown>, questions: Record<string, unknown>, opts: SystemOneOpts = {}): Promise<{ answers: Record<string, Loose>; usage: SystemOneOk['usage']; model: string | null; ms: number } | null> {
  const r = await systemOneRequest(token, model, state, questions, opts)
  return r.ok ? { answers: r.answers, usage: r.usage, model: r.model, ms: r.ms } : null
}

async function raw(token: string, model: string, state: Record<string, unknown>, questions: Record<string, unknown>, opts: SystemOneOpts): Promise<SystemOneResult> {
  const started = performance.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? SYSTEM_ONE_DEFAULT_TIMEOUT_MS)
  try {
    const res = await fetchTagged(
      `${host()}/ai-gateway/typesafe/v1/systemone`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal },
      { model, state, questions }
    ) // usage_context: the call is AI Prism's spend
    if (res.status === 404) {
      parkedUntil.set(model, Date.now() + UNAVAILABLE_MS)
      if (!loggedOnce.has(model)) {
        loggedOnce.add(model)
        logger.warn(`system one: endpoint ${model} not found in this workspace; parked for 10 minutes`)
      }
      return { ok: false, reason: 'unavailable' }
    }
    if (!res.ok) {
      logFailure(model, `HTTP ${res.status}`)
      return { ok: false, reason: 'error' }
    }
    const json: Loose = await res.json()
    const answers = json?.answers
    if (!answers || typeof answers !== 'object') {
      logFailure(model, 'invalid response')
      return { ok: false, reason: 'error' }
    }
    const input = Number(json.usage?.input_tokens ?? json.usage?.prompt_tokens)
    const output = Number(json.usage?.output_tokens ?? json.usage?.completion_tokens ?? 0)
    const usage = Number.isFinite(input) ? { input_tokens: input, output_tokens: Number.isFinite(output) ? output : 0 } : null
    return { ok: true, answers, usage, model: typeof json.model === 'string' ? json.model : null, ms: Math.round(performance.now() - started) }
  } catch (e) {
    if (opts.signal?.aborted) return { ok: false, reason: 'cancelled' }
    if (ctrl.signal.aborted) {
      logFailure(model, 'timeout')
      return { ok: false, reason: 'timeout' }
    }
    logFailure(model, e instanceof SyntaxError ? 'invalid response' : 'network error')
    return { ok: false, reason: 'error' }
  } finally {
    clearTimeout(timer)
  }
}
