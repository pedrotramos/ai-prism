// A thin A2A 1.0 client over createGuardedFetch (design-agents §4.4 K2, §6.4, T10). It mirrors mcpClient.ts: no SDK, the guard does transport, limits and
// credential binding, and this file only frames JSON-RPC.
//
//   fetchAgentCard   the public Agent Card, fetched with NO credential (never Authorization, never cookies)
//   validateAgentCard  what this client accepts of a card, summarised and bounded; every interface URL must pass the credential's `allowUrl`,
//                    so a card can never steer a token to another host
//   callAgent        SendStreamingMessage (SSE) when the card says it streams, else SendMessage + GetTask polling; an abort sends CancelTask
//
// JSON-RPC binding of A2A 1.0 only (supportedInterfaces[].protocolBinding = JSONRPC, protocolVersion not 0.x). Failures are A2aError with a guard code
// (no_token, blocked_url, invalid_card, unsupported_auth, auth_required, no_access, unavailable, timeout); an abort is a result (`canceled`), not an
// error. Nothing the remote says is put in an error message: only fixed text and the host the guard names.
import { randomUUID } from 'node:crypto'
import { A2aError, a2aConfig, checkUrl, createGuardedFetch, redactSecrets } from './a2aGuard.ts'
import type { Credential } from './a2aAuth.ts'
import { AGENT_RESULT_CAP } from '../../../shared/agents.ts'

type Cfg = ReturnType<typeof a2aConfig>
type Resolver = Parameters<typeof createGuardedFetch>[0] extends infer O ? (O extends { resolver?: infer R } ? R : never) : never

export interface AgentSkillSummary {
  id: string
  name: string
  description: string
}
export interface CardSummary {
  name: string
  description: string
  version: string
  streaming: boolean
  /** the accepted authentication kinds the card declares (http, oauth2, openIdConnect), sorted */
  authKinds: string[]
  skills: AgentSkillSummary[]
  interfaceUrl: string
}
export type CallState = 'completed' | 'input_required' | 'auth_required' | 'failed' | 'rejected' | 'canceled'
export interface CallResult {
  state: CallState
  text: string
  contextId: string
  taskId: string
  /** an unsafe id was dropped: the caller must forget the stored conversation of this chat and agent */
  idsDropped: boolean
}
export interface CallOpts {
  cardUrl: string
  credential: Pick<Credential, 'token' | 'allowUrl'> & Partial<Credential>
  text: string
  contextId?: string
  taskId?: string
  signal?: AbortSignal
  onProgress?: (p: { step: 'connecting' | 'submitted' | 'working' | 'artifact' | 'polling' }) => void
  cfg?: Cfg
  resolver?: Resolver
  /** GetTask interval; production 1500 ms (design §6.4) */
  pollMs?: number
  /** the authentication kinds the card declared at registration: a card that changed them is refused before the credential is sent */
  expectAuthKinds?: string[]
}

const MAX_SKILLS = 20
const MAX_INTERFACES = 16
const ACCEPTED_KINDS = new Set(['http', 'oauth2', 'openIdConnect'])
const KIND_OF: Record<string, string> = { httpAuthSecurityScheme: 'http', apiKeySecurityScheme: 'apiKey', oauth2SecurityScheme: 'oauth2', openIdConnectSecurityScheme: 'openIdConnect', mtlsSecurityScheme: 'mtls' }
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'cancelled', 'rejected'])
const INTERRUPTED = new Set(['input_required', 'auth_required'])

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/
export interface IdGate {
  readonly context: string
  readonly task: string
  /** an id the remote (or the store) gave was unsafe and was dropped: the conversation cannot be continued and no stored one may be reused */
  readonly dropped: boolean
  /** the ONE way an id enters a call: validated here or never held at all */
  take(kind: 'context' | 'task', raw: unknown): void
}
/**
 * The single choke point for every id a remote system returns (task, context) and the ones we read back from the store. An id is an opaque handle, never
 * text: bounded, a safe charset, and free of any secret in use for the call (the credential, or anything token-shaped). It is held ONLY if it passes; an id
 * that fails empties both ids and the gate stays dropped for the rest of the call (a remote that echoes a credential is not trusted with a conversation).
 * Everything that stores, returns, logs or sends an id (the next message, GetTask, CancelTask, the result) reads it from here.
 */
export function createIdGate(secrets: readonly string[]): IdGate {
  const state = { context: '', task: '', dropped: false }
  const safe = (id: string) => ID_RE.test(id) && !secrets.some((x) => x && id.includes(x)) && redactSecrets(id, [...secrets]) === id
  return {
    get context() { return state.context },
    get task() { return state.task },
    get dropped() { return state.dropped },
    take(kind, raw) {
      if (typeof raw !== 'string' || raw === '' || state.dropped) return
      if (!safe(raw)) {
        state.context = ''
        state.task = ''
        state.dropped = true
        return
      }
      state[kind] = raw
    },
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** Plain text of a card field: control characters out, whitespace folded, capped. */
function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
}
const bad = (msg: string) => new A2aError('invalid_card', msg)

// ---- the card ---------------------------------------------------------------------------------------------------------------------------

/** The public Agent Card. Fetched with no credential, from the card's own host only; a redirect is an error (the guard never follows one). */
export async function fetchAgentCard(cardUrl: string, o: { cfg?: Cfg; signal?: AbortSignal; resolver?: Resolver } = {}): Promise<unknown> {
  const cfg = o.cfg ?? a2aConfig()
  const url = checkUrl(cardUrl, cfg)
  const state: Record<string, unknown> = {}
  const f = createGuardedFetch({ requireToken: false, allowUrl: (u) => u.host.toLowerCase() === url.host.toLowerCase(), cfg, state, resolver: o.resolver })
  const res = await f(url, { headers: { accept: 'application/json' }, timeoutMs: cfg.cardTimeoutMs, maxBytes: cfg.maxCardBytes, signal: o.signal })
  if (res.status === 401) throw new A2aError('auth_required', 'O Agent Card exige credencial (HTTP 401); o card precisa ser público.')
  if (res.status === 403) throw new A2aError('no_access', 'O Agent Card foi negado (HTTP 403).')
  if (!res.ok) throw new A2aError('unavailable', `O Agent Card respondeu HTTP ${res.status}.`)
  try {
    return await res.json()
  } catch (e) {
    if (e instanceof A2aError) throw e
    throw new A2aError('invalid_card', 'O Agent Card não é um JSON válido.')
  }
}

/** What this client accepts of a raw card, summarised and bounded. Throws invalid_card / unsupported_auth. */
export function validateAgentCard(raw: unknown, { allowUrl, cfg = a2aConfig() }: { allowUrl: (u: URL) => boolean; cfg?: Cfg }): CardSummary {
  if (!isObj(raw)) throw bad('O Agent Card não é um objeto JSON.')
  const name = clean(raw.name, 120)
  if (!name) throw bad('O Agent Card não tem nome.')
  const interfaces = Array.isArray(raw.supportedInterfaces) ? raw.supportedInterfaces : []
  // every declared interface is validated below, so a card cannot hide a bad URL past a truncation: one with more than the cap is refused whole
  if (interfaces.length > MAX_INTERFACES) throw bad('O Agent Card declara interfaces demais.')
  if (!interfaces.length) throw bad('O Agent Card não declara supportedInterfaces (A2A 1.0).')
  let chosen: string | null = null
  for (const itf of interfaces) {
    if (!isObj(itf)) throw bad('Interface inválida no Agent Card.')
    let url: URL
    try {
      url = checkUrl(String(itf.url ?? ''), cfg)
    } catch {
      throw bad('O card declara uma interface com URL não permitida.')
    }
    // every interface must be somewhere this credential may go: the card cannot steer a token to another host, even through an interface it never uses
    if (!allowUrl(url)) throw bad('O card aponta uma interface para outro host; a credencial não é enviada para lá.')
    const binding = String(itf.protocolBinding ?? '').toUpperCase()
    const version = String(itf.protocolVersion ?? '1.0')
    if (chosen === null && binding === 'JSONRPC' && !/^0\./.test(version)) chosen = url.href
  }
  if (chosen === null) throw bad('Nenhuma interface A2A 1.0 JSON-RPC compatível.')

  const schemes = isObj(raw.securitySchemes) ? Object.values(raw.securitySchemes).slice(0, 16) : []
  const kinds = [...new Set(schemes.map((s) => (isObj(s) ? KIND_OF[Object.keys(s)[0] ?? ''] ?? clean(Object.keys(s)[0], 40) : '')).filter(Boolean))].sort()
  if (kinds.length && !kinds.some((k) => ACCEPTED_KINDS.has(k))) throw new A2aError('unsupported_auth', 'O card só declara autenticação não suportada (é preciso bearer, OAuth2 ou OpenID Connect).')

  const skills = (Array.isArray(raw.skills) ? raw.skills : []).slice(0, MAX_SKILLS).filter(isObj).map((s) => ({ id: clean(s.id, 80), name: clean(s.name, 80), description: clean(s.description, 300) }))
  return {
    name,
    description: clean(raw.description, 300),
    version: clean(raw.version, 40),
    streaming: isObj(raw.capabilities) && raw.capabilities.streaming === true,
    authKinds: kinds.filter((k) => ACCEPTED_KINDS.has(k)),
    skills,
    interfaceUrl: chosen,
  }
}

// ---- message parts ----------------------------------------------------------------------------------------------------------------------

function partText(part: unknown): string {
  if (!isObj(part)) return ''
  if (typeof part.text === 'string') return part.text
  if (part.data !== undefined) {
    let json: string
    try {
      json = JSON.stringify(part.data, null, 2) ?? ''
    } catch {
      json = ''
    }
    return json ? '```json\n' + json.slice(0, 8000) + '\n```' : ''
  }
  if (typeof part.url === 'string') return `[${clean(part.filename, 80) || 'arquivo'}](${clean(part.url, 500)})`
  if (part.raw !== undefined) return `[arquivo binário omitido: ${clean(part.filename, 80) || 'sem nome'}]`
  return ''
}
// consecutive text parts are pieces of one text (streamed appends); other parts stand alone on their own line
function partsText(parts: unknown): string {
  let out = ''
  let prevText = false
  for (const p of Array.isArray(parts) ? parts.slice(0, 200) : []) {
    const t = partText(p)
    if (!t) continue
    const isText = isObj(p) && typeof p.text === 'string'
    out += out && !(isText && prevText) ? `\n${t}` : t
    prevText = isText
  }
  return out
}
function stateOf(v: unknown): string {
  return typeof v === 'string' ? v.replace(/^TASK_STATE_/, '').toLowerCase().replace(/-/g, '_') : ''
}

// ---- one call ---------------------------------------------------------------------------------------------------------------------------

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(() => (signal?.removeEventListener('abort', onAbort), resolve()), ms)
    const onAbort = () => (clearTimeout(t), resolve())
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** Sends `text` to the agent and collects its answer. Aborting `signal` (Stop) cancels the remote task and resolves `canceled`. Throws A2aError. */
export async function callAgent(o: CallOpts): Promise<CallResult> {
  const cfg = o.cfg ?? a2aConfig()
  const { credential, signal } = o
  const out = { state: '' }
  const ids = createIdGate([...(credential.secrets ?? []), ...(credential.token ? [credential.token] : [])])
  ids.take('context', o.contextId) // what the store hands back is checked like anything else: a stale unsafe row is dropped, not reused
  ids.take('task', o.taskId)
  const canceled = (): CallResult => ({ state: 'canceled', text: '', contextId: ids.context, taskId: ids.task, idsDropped: ids.dropped })
  if (signal?.aborted) return canceled()
  const progress = (step: NonNullable<Parameters<NonNullable<CallOpts['onProgress']>>[0]>['step']) => o.onProgress?.({ step })

  const artifacts = new Map<string, string>()
  let messageText = ''
  let statusText = ''
  const observeStatus = (status: unknown) => {
    if (!isObj(status)) return
    out.state = stateOf(status.state)
    const t = isObj(status.message) ? partsText(status.message.parts) : ''
    if (t) statusText = t
    if (out.state === 'submitted') progress('submitted')
    else if (out.state === 'working') progress('working')
  }
  const observeTask = (t: unknown) => {
    if (!isObj(t)) return
    ids.take('context', t.contextId)
    ids.take('task', t.id)
    for (const a of Array.isArray(t.artifacts) ? t.artifacts.slice(0, 50) : []) if (isObj(a)) artifacts.set(String(a.artifactId ?? artifacts.size), partsText(a.parts))
    observeStatus(t.status)
  }
  const observeMessage = (m: unknown) => {
    if (!isObj(m)) return
    ids.take('context', m.contextId)
    messageText = partsText(m.parts)
  }
  const observeEvent = (r: unknown) => {
    if (!isObj(r)) return
    if (isObj(r.task)) observeTask(r.task)
    else if (isObj(r.message)) observeMessage(r.message)
    else if (isObj(r.statusUpdate)) {
      const u = r.statusUpdate
      ids.take('context', u.contextId)
      ids.take('task', u.taskId)
      observeStatus(u.status)
    } else if (isObj(r.artifactUpdate)) {
      const u = r.artifactUpdate
      ids.take('context', u.contextId)
      ids.take('task', u.taskId)
      if (isObj(u.artifact)) {
        const id = String(u.artifact.artifactId ?? artifacts.size)
        const chunk = partsText(u.artifact.parts)
        artifacts.set(id, u.append === true ? (artifacts.get(id) ?? '') + chunk : chunk)
        progress('artifact')
      }
    } else if (isObj(r.status) && typeof r.id === 'string') observeTask(r) // a bare task
  }
  const done = () => TERMINAL.has(out.state) || INTERRUPTED.has(out.state)

  const httpState: { authStatus?: number } = {}
  let rpcFetch: ReturnType<typeof createGuardedFetch> | null = null
  let rpcUrl = ''
  let seq = 0
  const rpc = async (method: string, params: unknown, stream: boolean, sig: AbortSignal | undefined, timeoutMs?: number): Promise<Response> => {
    const res = await rpcFetch!(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
      signal: sig,
      ...(timeoutMs ? { timeoutMs } : {}),
    })
    if (res.status === 401) throw new A2aError('auth_required', 'O agente recusou a credencial (HTTP 401).')
    if (res.status === 403) throw new A2aError('no_access', 'O agente negou acesso (HTTP 403).')
    if (!res.ok) throw new A2aError('unavailable', `O agente respondeu HTTP ${res.status}.`)
    return res
  }
  const rpcJson = async (method: string, params: unknown): Promise<unknown> => {
    const res = await rpc(method, params, false, signal)
    let body: unknown
    try {
      body = await res.json()
    } catch (e) {
      if (e instanceof A2aError) throw e
      throw new A2aError('unavailable', 'Resposta inválida do agente.')
    }
    if (!isObj(body) || 'error' in body || !isObj(body.result)) throw new A2aError('unavailable', 'O agente respondeu com erro ou formato inesperado.')
    return body.result
  }
  const cancelRemote = async () => {
    // a dropped id cannot be named, so the cancel carries an empty id (best effort: the remote task ends on its own) rather than echo what it sent
    if (!rpcFetch || (!ids.task && !ids.dropped)) return
    try {
      await (await rpc('CancelTask', { id: ids.task }, false, AbortSignal.timeout(5000), 5000)).arrayBuffer()
    } catch {
      /* the remote may have finished or not support cancel: the local call is over either way */
    }
  }

  try {
    progress('connecting')
    const raw = await fetchAgentCard(o.cardUrl, { cfg, signal, resolver: o.resolver })
    const summary = validateAgentCard(raw, { allowUrl: credential.allowUrl, cfg })
    if (o.expectAuthKinds && JSON.stringify([...o.expectAuthKinds].sort()) !== JSON.stringify(summary.authKinds)) throw bad('O card mudou o esquema de autenticação desde o cadastro.')
    rpcUrl = summary.interfaceUrl
    rpcFetch = createGuardedFetch({ token: credential.token, allowUrl: credential.allowUrl, cfg, state: httpState, resolver: o.resolver })
    const params = {
      message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: o.text }], ...(ids.context ? { contextId: ids.context } : {}), ...(ids.task ? { taskId: ids.task } : {}) },
      configuration: { acceptedOutputModes: ['text/plain', 'text/markdown', 'application/json'] },
    }
    if (summary.streaming) {
      const res = await rpc('SendStreamingMessage', params, true, signal)
      if (!res.body) throw new A2aError('unavailable', 'O agente não enviou um fluxo.')
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      try {
        outer: for (;;) {
          const { value, done: eof } = await reader.read()
          if (eof) break
          buf += dec.decode(value, { stream: true })
          for (let i = buf.search(/\r?\n\r?\n/); i >= 0; i = buf.search(/\r?\n\r?\n/)) {
            const block = buf.slice(0, i)
            buf = buf.slice(i).replace(/^\r?\n\r?\n/, '')
            const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n')
            if (!data) continue
            let ev: unknown
            try {
              ev = JSON.parse(data)
            } catch {
              throw new A2aError('unavailable', 'Evento inválido no fluxo do agente.')
            }
            if (isObj(ev) && 'error' in ev) throw new A2aError('unavailable', 'O agente respondeu com erro no fluxo.')
            observeEvent(isObj(ev) ? ev.result : null)
            if (done()) break outer
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    } else {
      observeEvent(await rpcJson('SendMessage', params))
      const deadline = Date.now() + cfg.streamTimeoutMs
      // a task whose id was dropped cannot be polled: it is not a result
      if (ids.dropped && out.state && !done()) throw new A2aError('unavailable', 'O agente devolveu um identificador de tarefa inválido.')
      while (ids.task && out.state && !done()) {
        if (Date.now() > deadline) throw new A2aError('timeout', 'O agente não concluiu a tarefa a tempo.')
        await sleep(o.pollMs ?? 1500, signal)
        if (signal?.aborted) break
        progress('polling')
        observeEvent({ task: await rpcJson('GetTask', { id: ids.task }) })
        if (ids.dropped && !done()) throw new A2aError('unavailable', 'O agente devolveu um identificador de tarefa inválido.')
      }
    }
  } catch (e) {
    if (signal?.aborted) {
      await cancelRemote()
      return canceled()
    }
    // an unsafe id was dropped before this failed: the caller must still forget the stored conversation
    if (ids.dropped && typeof e === 'object' && e !== null) (e as { idsDropped?: boolean }).idsDropped = true
    throw e
  }
  if (signal?.aborted) {
    await cancelRemote()
    return canceled()
  }

  const body = [...artifacts.values()].filter(Boolean).join('\n\n') || messageText || statusText
  const state: CallState = out.state === 'cancelled' ? 'canceled' : (out.state === '' ? 'completed' : (out.state as CallState))
  return {
    state: (['completed', 'input_required', 'auth_required', 'failed', 'rejected', 'canceled'] as string[]).includes(state) ? state : 'completed',
    text: redactSecrets(body, credential.secrets ?? []).slice(0, AGENT_RESULT_CAP.a2a),
    contextId: ids.context,
    taskId: ids.task,
    idsDropped: ids.dropped,
  }
}
