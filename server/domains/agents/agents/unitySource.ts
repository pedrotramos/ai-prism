// The Unity Gateway source of the agent catalog and of the chat tool (design-agents §6.1/§8 T9, D3, items 13/14).
//
// SERVING AGENTS. A Model Serving endpoint whose `task` marks an agent is a catalog card. Everything runs with the CALLER's OBO token against the
// workspace host and nowhere else: the endpoint list is filtered by the platform (an endpoint the user cannot see is absent, T0 question 1) and
// `/serving-endpoints/responses` enforces CAN_QUERY with the same token (T0 question 2), so D3 holds without this module deciding anything. A 403
// is the second line of defence: the card is hidden for THAT user for UNITY_HIDE_MS (a per-user, in-process cache; never shared across users).
// The app's service-principal token is never used here (a call without a user token offers nothing), a redirect is never followed (so a token cannot
// leave the host), and an upstream body or error text is never forwarded to the model or the log: only our own text and an allowlisted code.
//
// UC AGENT SERVICES. T0 found the list works (empty) but "runtime invocation is not available" and no route resolves an agent service by name
// (/ai-gateway/agent-services is "unmanaged", `:invoke` is a 404). The capability probe is therefore the constant below: no invocation path is known,
// so `unity:service:*` cards are never listed, resolved or invoked in 2.0.0, and the workspace is not even asked. The day a probe finds an
// invocation route, set it in AGENT_SERVICE_INVOCATION and add the adapter; the key shape and the tool name are already in place.
import { workspaceHostOf } from '../../chat/citations.ts'
import { logger } from '../../../log.ts'
import { fetchTagged } from '../../../llm.ts'
import { errCode } from './sources.ts'
import { AGENT_RESULT_CAP, agentToolFnName } from '../../../../shared/agents.ts'
import type { AgentCard, AgentKey, AgentToolResult } from '../../../../shared/agents.ts'
import type { AgentSourceAdapter, Lang, UserCtx } from './sources.ts'

/**
 * Which endpoint `task` values mark an agent. CAVEAT (T0, docs/spikes/unity-agents.md): no `agent/*` endpoint existed in either probed workspace, so
 * the exact task string of a Knowledge Assistant or a Supervisor agent was never OBSERVED; the docs only say agents are queried with the Responses
 * API. `agent/v1/*` and `agent/v2/*` (responses and chat-agent variants) come from the earlier docs research. This is the one place to edit when the
 * live test with a real agent endpoint says otherwise. A prefix, not a substring: `llm/v1/chat` must never match.
 */
export const AGENT_TASK_PREFIXES: readonly string[] = ['agent/v1/', 'agent/v2/']
export const isUnityAgentTask = (task: unknown): boolean => typeof task === 'string' && AGENT_TASK_PREFIXES.some((p) => task.startsWith(p) && task.length > p.length)

/** The probe result for UC agent services (T0 questions 3 and 4): no invocation path is known, so they are not offered. */
export const AGENT_SERVICE_INVOCATION: string | null = null

export const UNITY_LIST_TIMEOUT_MS = 3500 // under the registry's 4 s budget, so the source answers (as an error) rather than being cut
export const UNITY_HIDE_MS = 10 * 60 * 1000
const MAX_CARDS = 200
const MAX_HIDDEN = 200_000
const MAX_HIDDEN_PER_USER = 200
const MAX_STREAM_BYTES = 4 * 1024 * 1024
const MAX_STEP_NAME = 60

export interface UnitySourceDeps {
  /** the workspace origin; tests inject a loopback fake. Production derives `https://<DATABRICKS_HOST>` and has no other source of a host. */
  baseUrl?: string
  fetchImpl?: typeof fetch
  /** the clock of the hide cache (ms) */
  now?: () => number
  listTimeoutMs?: number
}

const coded = (code: string) => Object.assign(new Error(code), { code })
const plain = (s: unknown, n: number) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n)
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/
const validName = (n: unknown): n is string => typeof n === 'string' && NAME_RE.test(n) && !n.includes('..')
const servingName = (key: AgentKey): string | null => {
  if (!key.startsWith('unity:serving:')) return null
  const n = key.slice('unity:serving:'.length)
  return validName(n) ? n : null
}

const TEXT: Record<'no_access' | 'unavailable', Record<Lang, string>> = {
  no_access: {
    pt: 'Você não tem acesso a este agente no Databricks. Peça a permissão de consulta (CAN QUERY) ao responsável pelo endpoint.',
    en: 'You do not have access to this agent in Databricks. Ask the endpoint owner for query permission (CAN QUERY).',
    es: 'No tienes acceso a este agente en Databricks. Pide el permiso de consulta (CAN QUERY) al responsable del endpoint.',
  },
  unavailable: {
    pt: 'O agente do Databricks não está disponível agora.',
    en: 'The Databricks agent is not available right now.',
    es: 'El agente de Databricks no está disponible ahora.',
  },
}

export function createUnitySource(deps: UnitySourceDeps = {}): AgentSourceAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const listTimeoutMs = deps.listTimeoutMs ?? UNITY_LIST_TIMEOUT_MS
  const base = (): string | null => {
    if (deps.baseUrl) return deps.baseUrl.replace(/\/+$/, '')
    const host = workspaceHostOf()
    return host ? `https://${host}` : null
  }

  // per-user: email -> (agent key -> epoch ms until which the card stays hidden for that user). A user's entries can only push out that user's own
  // oldest entry (MAX_HIDDEN_PER_USER); the global bound first drops EXPIRED entries and, if every entry is still active, stores nothing new (the
  // platform still answers 403 for the newcomer): another user's active hide is never evicted.
  const hidden = new Map<string, Map<string, number>>()
  let hiddenCount = 0
  const who = (c: UserCtx) => c.email.toLowerCase()
  const isHidden = (c: UserCtx, key: string): boolean => {
    const mine = hidden.get(who(c))
    const until = mine?.get(key)
    if (until === undefined) return false
    if (until > now()) return true
    mine!.delete(key)
    hiddenCount--
    if (!mine!.size) hidden.delete(who(c))
    return false
  }
  const purgeExpired = () => {
    for (const [email, mine] of hidden) {
      for (const [k, until] of mine) if (until <= now()) (mine.delete(k), hiddenCount--)
      if (!mine.size) hidden.delete(email)
    }
  }
  const hide = (c: UserCtx, key: string) => {
    let mine = hidden.get(who(c))
    if (!mine?.has(key)) {
      if (hiddenCount >= MAX_HIDDEN) purgeExpired()
      if (hiddenCount >= MAX_HIDDEN) return
      if (mine && mine.size >= MAX_HIDDEN_PER_USER) {
        for (const [k, until] of mine) if (until <= now()) (mine.delete(k), hiddenCount--)
        if (mine.size >= MAX_HIDDEN_PER_USER) (mine.delete(mine.keys().next().value as string), hiddenCount--) // her own oldest, never another user's
      }
      if (!mine) hidden.set(who(c), (mine = new Map()))
      hiddenCount++
    }
    mine.set(key, now() + UNITY_HIDE_MS)
  }

  // The only HTTP calls of this module: the caller's token, the workspace origin, no redirect. Never throws on a status; throws on a network error.
  // Two shapes, and the guard (server/gatewayUsageContext.test.ts) pins both: a GET of the control plane (the endpoint list and one endpoint: not a model call) is the ONLY
  // raw call; every model call (the POST of the Responses hop) goes through fetchTagged, which adds the usage_context tag (sched-obs) so the agent's spend is AI Prism's.
  const CONTROL_PLANE_PATH = '/api/2.0/serving-endpoints'
  const controlHeaders = (c: UserCtx) => ({ authorization: `Bearer ${c.token}`, accept: 'application/json' })
  const controlGet = (c: UserCtx, origin: string, suffix: '' | `/${string}`, signal: AbortSignal) => fetchImpl(`${origin}${CONTROL_PLANE_PATH}${suffix}`, { method: 'GET', redirect: 'manual', signal, headers: controlHeaders(c) })
  const modelPost = (c: UserCtx, origin: string, path: string, signal: AbortSignal, body: Record<string, unknown>) => {
    const init: RequestInit = { method: 'POST', redirect: 'manual', signal, headers: { authorization: `Bearer ${c.token}`, accept: 'text/event-stream, application/json', 'content-type': 'application/json' } }
    return fetchTagged(`${origin}${path}`, init, body, fetchImpl)
  }

  const cardOf = (e: Record<string, unknown>, name: string): AgentCard => {
    const key = `unity:serving:${name}` as AgentKey
    const ready = (e.state as { ready?: unknown } | undefined)?.ready === 'READY'
    const ts = Number(e.last_updated_timestamp)
    return {
      key,
      source: 'unity',
      subtype: 'serving',
      name: plain(name, 80),
      description: plain(e.description, 300),
      access: 'user', // the platform decided CAN_QUERY with the caller's token; this app grants nothing
      state: ready ? 'ready' : 'unavailable',
      streaming: true,
      runsAs: 'invoker',
      toolName: agentToolFnName(key),
      updatedAt: new Date(Number.isFinite(ts) && ts > 0 ? ts : 0).toISOString(),
    }
  }

  return {
    source: 'unity',

    async list(c) {
      const origin = base()
      if (!origin || !c.token) return []
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), listTimeoutMs)
      try {
        const res = await controlGet(c, origin, '', ac.signal)
        if (res.status === 403) return [] // no serving access at all: nothing to offer, not an error
        if (res.status !== 200) throw coded('internal_error')
        const json = (await res.json().catch(() => null)) as { endpoints?: unknown } | null
        const rows = Array.isArray(json?.endpoints) ? (json!.endpoints as unknown[]) : []
        const cards: AgentCard[] = []
        for (const r of rows) {
          if (cards.length >= MAX_CARDS) break
          const e = r as Record<string, unknown> | null
          if (!e || typeof e !== 'object' || !validName(e.name) || !isUnityAgentTask(e.task)) continue
          if (isHidden(c, `unity:serving:${e.name}`)) continue
          cards.push(cardOf(e, e.name))
        }
        return cards
      } catch (e) {
        const code = ac.signal.aborted ? 'ETIMEDOUT' : 'internal_error' // a code of ours, never the error's own text
        logger.warn(`unity agents: list failed (code=${code}, cause=${errCode(e)})`)
        throw coded(code)
      } finally {
        clearTimeout(timer)
      }
    },

    async resolve(c, key): Promise<AgentCard | null> {
      const name = servingName(key) // unity:service:* has no invocation path (AGENT_SERVICE_INVOCATION), so it is never offered
      const origin = base()
      if (!name || !origin || !c.token || isHidden(c, key)) return null
      try {
        const res = await controlGet(c, origin, `/${encodeURIComponent(name)}`, AbortSignal.timeout(listTimeoutMs))
        if (res.status === 403) {
          hide(c, key)
          return null
        }
        if (res.status !== 200) return null
        const e = (await res.json().catch(() => null)) as Record<string, unknown> | null
        return e && isUnityAgentTask(e.task) ? cardOf(e, name) : null
      } catch (e) {
        logger.warn(`unity agents: resolve failed (code=${errCode(e)})`)
        return null
      }
    },

    async invoke(c, key, input, opts): Promise<AgentToolResult> {
      const name = servingName(key)
      if (!name) throw coded('not_found')
      const meta = (state: 'ready' | 'no_access' | 'unavailable') => ({ source: 'unity' as const, key, state })
      const refuse = (state: 'no_access' | 'unavailable'): AgentToolResult => ({ text: TEXT[state][c.lang] ?? TEXT[state].pt, meta: meta(state), untrusted: true })
      const origin = base()
      if (!origin || !c.token) return refuse('unavailable')
      if (isHidden(c, key)) return refuse('no_access')

      const remaining = Math.floor(opts.deadline - Date.now())
      if (!(remaining > 0)) {
        logger.warn('unity agents: invoke not started (code=run_deadline)') // the turn is over: no request is made and no late answer returned
        return refuse('unavailable')
      }
      const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(remaining)])
      const cap = AGENT_RESULT_CAP.unity
      try {
        const res = await modelPost(c, origin, '/serving-endpoints/responses', signal, { model: name, input: [{ role: 'user', content: input.message }], stream: true })
        if (res.status === 403) {
          hide(c, key)
          return refuse('no_access')
        }
        if (res.status !== 200 || !res.body) {
          logger.warn(`unity agents: invoke refused by the workspace (status=${res.status >= 300 && res.status < 400 ? '3xx' : res.status >= 400 && res.status < 500 ? '4xx' : '5xx'})`)
          return refuse('unavailable')
        }
        const out = res.headers.get('content-type')?.includes('application/json') ? readJson(await res.json().catch(() => null)) : await readStream(res.body, opts.onProgress, cap)
        if (out === null) return refuse('unavailable')
        return { text: out.slice(0, cap), meta: meta('ready'), untrusted: true }
      } catch (e) {
        if (opts.signal.aborted) throw coded('aborted') // the user pressed Stop: not a failure of the agent
        logger.warn(`unity agents: invoke failed (code=${signal.aborted ? 'ETIMEDOUT' : errCode(e)})`)
        return refuse('unavailable')
      }
    },
  }
}

// ---- the Responses API stream -------------------------------------------------------------------------------------------------------------------
// Only what is needed is read: the text deltas (the answer), the final response's output text (when no delta came) and the name of a tool item (a
// step in the chip). Anything else an agent emits (reasoning, raw tool arguments or results) is dropped: the model reads the answer, not the trace.

const finalText = (r: unknown): string => {
  const out = (r as { output?: unknown } | null)?.output
  if (!Array.isArray(out)) return ''
  let t = ''
  for (const item of out) {
    const content = (item as { type?: unknown; content?: unknown } | null)?.content
    if ((item as { type?: unknown } | null)?.type === 'message' && Array.isArray(content)) {
      for (const part of content) if ((part as { type?: unknown } | null)?.type === 'output_text' && typeof (part as { text?: unknown }).text === 'string') t += (part as { text: string }).text
    }
  }
  return t
}
const readJson = (j: unknown): string | null => (j && typeof j === 'object' ? finalText(j) : null)

const stepOf = (item: unknown): string | null => {
  const it = item as { type?: unknown; name?: unknown } | null
  const type = typeof it?.type === 'string' ? it.type : ''
  if (!type || type === 'message' || type === 'reasoning') return null
  const raw = typeof it?.name === 'string' && it.name ? it.name : type
  return raw.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, MAX_STEP_NAME) || null
}

async function readStream(body: ReadableStream<Uint8Array>, onProgress: (p: { step: string; status: 'start' | 'end' | 'error' }) => void, cap: number): Promise<string | null> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let text = ''
  let final = ''
  let failed = false
  let bytes = 0
  const handle = (block: string) => {
    let data = ''
    for (const line of block.split('\n')) if (line.startsWith('data:')) data += line.slice(5).trimStart()
    if (!data || data === '[DONE]') return
    let ev: Record<string, unknown>
    try {
      ev = JSON.parse(data)
    } catch {
      return
    }
    switch (ev.type) {
      case 'response.output_text.delta':
        if (typeof ev.delta === 'string' && text.length <= cap) text += ev.delta
        break
      case 'response.output_item.added': {
        const s = stepOf(ev.item)
        if (s) onProgress({ step: s, status: 'start' })
        break
      }
      case 'response.output_item.done': {
        const s = stepOf(ev.item)
        if (s) onProgress({ step: s, status: 'end' })
        break
      }
      case 'response.completed':
        final = finalText(ev.response)
        break
      case 'response.failed':
      case 'error':
        failed = true
        break
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_STREAM_BYTES) break
      buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n') // over the whole buffer: a CRLF split across chunks joins here
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        handle(buf.slice(0, i))
        buf = buf.slice(i + 2)
      }
    }
    if (buf.trim()) handle(buf)
  } finally {
    reader.cancel().catch(() => {})
  }
  if (failed && !text && !final) return null
  return text || final
}
