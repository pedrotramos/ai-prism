// The A2A source of the agent catalog and of the chat tool (design-agents §6.1/§6.4/§6.6, T10).
//
// What exists is what an admin registered and enabled in `agent_catalog` (source 'a2a'). A call runs as the INVOKER for databricks-obo (the platform and the
// remote App enforce what she may do) or, only where an admin opted in, as the app (`runsAs: 'app'`, shown as a chip). Every byte goes through a2aClient and
// a2aGuard; a Databricks token reaches only this workspace's hosts. The agent's words are untrusted data: capped, marked by the registry, and never part of
// an error or a log line, which carry a fixed code only. The contextId of a chat and agent is kept so a follow-up continues the conversation.
import { AGENT_RESULT_CAP, agentToolFnName } from '../../../../shared/agents.ts'
import type { AgentCard, AgentKey, AgentState, AgentToolResult } from '../../../../shared/agents.ts'
import { a2aConfig, isDatabricksUrl } from '../a2aGuard.ts'
import { callAgent } from '../a2aClient.ts'
import type { CallState } from '../a2aClient.ts'
import { credentialFor } from '../a2aAuth.ts'
import type { Credential } from '../a2aAuth.ts'
import { sharedOAuthService } from '../../../db/a2aOauthStore.ts'
import type { SecretReader } from '../a2aSecrets.ts'
import { realTx } from '../../../db/studioAgentsApi.ts'
import type { Tx, Who } from '../../../db/studioAgentsApi.ts'
import { deleteAgentContext, getAgentContext, listCatalog, saveAgentContext, setAgentState } from '../../../db/agentCatalog.ts'
import type { CatalogEntry } from '../../../db/agentCatalog.ts'
import { logger } from '../../../log.ts'
import { errCode } from './sources.ts'
import type { AgentSourceAdapter, Lang, UserCtx } from './sources.ts'

export interface A2aStore {
  /** the catalog as the caller reads it (every user reads it): the source filters enabled A2A entries */
  entries(who: Who): Promise<CatalogEntry[]>
  getContext(who: Who, sessionId: string, key: string): Promise<{ contextId: string; taskId: string | null } | null>
  saveContext(who: Who, sessionId: string, key: string, c: { contextId: string; taskId: string | null }): Promise<void>
  /** forget the conversation of this chat and agent (an unsafe remote id was dropped) */
  clearContext(who: Who, sessionId: string, key: string): Promise<void>
  setState(who: Who, key: string, s: { status: string; reasonCode: string | null }): Promise<void>
}
export interface A2aSourceDeps {
  store?: A2aStore
  /** read per call so a test (or a changed environment) is honoured */
  cfg?: ReturnType<typeof a2aConfig>
  /** reads the UC secret of an app-credential agent (the process reader by default) */
  secrets?: SecretReader
  pollMs?: number
  /** the per-user OAuth of oauth2-user agents (the process service by default) */
  oauth?: OAuthSourceDep
}
export interface OAuthSourceDep {
  accessFor(who: Who, providerId: string): Promise<{ token: string; allowUrl: (u: URL) => boolean; secrets: string[] }>
  connected(who: Who, providerId: string): Promise<boolean>
}
const OAUTH_REASONS: ReadonlySet<string> = new Set(['oauth_not_connected', 'oauth_expired', 'oauth_rejected', 'oauth_provider_missing'])

export function createA2aStore(tx: Tx = realTx): A2aStore {
  return {
    entries: (who) => tx(who, (c) => listCatalog(c, { enabledOnly: true })),
    getContext: (who, sessionId, key) => tx(who, (c) => getAgentContext(c, who.email, sessionId, key)),
    saveContext: (who, sessionId, key, ctx) => tx(who, (c) => saveAgentContext(c, who.email, sessionId, key, ctx)),
    clearContext: async (who, sessionId, key) => void (await tx(who, (c) => deleteAgentContext(c, who.email, sessionId, key))),
    setState: (who, key, s) => tx(who, (c) => setAgentState(c, who.email, key, s)),
  }
}

// the guard's codes are ours and fixed; anything else goes through the shared allowlist (a class or Node error code, else OTHER)
const GUARD_CODES: ReadonlySet<string> = new Set(['no_token', 'blocked_url', 'invalid_card', 'unsupported_auth', 'auth_required', 'no_access', 'unavailable', 'timeout', 'canceled', 'not_found', 'invalid_secret_ref', 'needs_secret', 'secret_forbidden', 'secret_not_found', 'secret_unavailable'])
export function a2aCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code
  return typeof c === 'string' && GUARD_CODES.has(c) ? c : errCode(e)
}

const T: Record<string, Record<Lang, string>> = {
  auth_required: {
    pt: 'O agente não aceitou a sua sessão ou exige autorização. Peça ao usuário para recarregar a página e tentar de novo; não repita a chamada agora.',
    en: 'The agent did not accept your session or requires authorization. Ask the user to reload the page and try again; do not repeat the call now.',
    es: 'El agente no aceptó tu sesión o exige autorización. Pide al usuario que recargue la página e intente de nuevo; no repitas la llamada ahora.',
  },
  no_access: {
    pt: 'Você não tem acesso a este agente: ele recusou a chamada feita com a sua credencial. Peça acesso ao responsável; não tente de novo.',
    en: 'You do not have access to this agent: it rejected the call made with your credential. Ask its owner for access; do not retry.',
    es: 'No tienes acceso a este agente: rechazó la llamada hecha con tu credencial. Pide acceso al responsable; no lo intentes de nuevo.',
  },
  invalid_card: {
    pt: 'O cartão deste agente é inválido ou mudou desde o cadastro. Peça a um administrador para verificá-lo.',
    en: 'This agent\'s card is invalid or changed since it was registered. Ask an administrator to verify it.',
    es: 'La tarjeta de este agente es inválida o cambió desde el registro. Pide a un administrador que la verifique.',
  },
  unavailable: {
    pt: 'O agente está indisponível agora. Responda sem ele ou tente mais tarde.',
    en: 'The agent is unavailable right now. Answer without it or try later.',
    es: 'El agente no está disponible ahora. Responde sin él o inténtalo más tarde.',
  },
  canceled: {
    pt: 'A chamada ao agente foi cancelada.',
    en: 'The call to the agent was canceled.',
    es: 'La llamada al agente fue cancelada.',
  },
  failed: {
    pt: 'O agente não concluiu a tarefa.',
    en: 'The agent did not complete the task.',
    es: 'El agente no completó la tarea.',
  },
  input_required: {
    pt: 'O agente pediu mais informações. Pergunte ao usuário e chame esta ferramenta de novo com a resposta; a conversa com o agente continua.',
    en: 'The agent asked for more information. Ask the user and call this tool again with the answer; the conversation with the agent continues.',
    es: 'El agente pidió más información. Pregunta al usuario y llama de nuevo a esta herramienta con la respuesta; la conversación con el agente continúa.',
  },
  empty: { pt: '(o agente não devolveu texto)', en: '(the agent returned no text)', es: '(el agente no devolvió texto)' },
}
const tr = (k: string, lang: Lang) => T[k]![lang] ?? T[k]!.pt!

const KEY_RE = /^a2a:([1-9][0-9]{0,14})$/
const idOf = (key: string): number | null => {
  const m = KEY_RE.exec(key)
  return m ? Number(m[1]) : null
}
const plain = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')
const coded = (code: string) => Object.assign(new Error(code), { code })

function stateOfFailure(code: string): AgentState {
  if (code === 'auth_required' || code === 'no_token') return 'auth_required'
  if (code === 'no_access') return 'no_access'
  if (code === 'invalid_card' || code === 'unsupported_auth') return 'invalid_card'
  return 'unavailable'
}

export function createA2aSource(deps: A2aSourceDeps = {}): AgentSourceAdapter {
  const store = deps.store ?? createA2aStore()
  const cfgOf = () => deps.cfg ?? a2aConfig()
  const who = (c: UserCtx): Who => ({ email: c.email, token: c.token })
  const oauthOf = (): OAuthSourceDep => deps.oauth ?? sharedOAuthService()
  const enabled = async (c: UserCtx) => (await store.entries(who(c))).filter((e) => e.source === 'a2a' && e.enabled && e.cardUrl)

  function cardOf(e: CatalogEntry, connected: ReadonlySet<string> = new Set()): AgentCard {
    const pub = e.cardPublic as { description?: unknown; streaming?: unknown }
    const key = `a2a:${e.id}` as AgentKey
    let host = false
    try {
      host = isDatabricksUrl(String(e.cardUrl), cfgOf())
    } catch {
      /* an unparsable URL is external */
    }
    const state: AgentState = e.configStatus === 'invalid_card' ? 'invalid_card' : e.configStatus !== 'ok' ? 'unavailable' : e.authStrategy === 'oauth2-user' && !(e.providerId && connected.has(e.providerId)) ? 'auth_required' : 'ready'
    return {
      key,
      source: 'a2a',
      subtype: host ? 'app' : 'external',
      name: plain(e.displayName, 120) || e.slug,
      description: plain(e.description, 300) || plain(pub.description, 300),
      access: 'user',
      state,
      streaming: pub.streaming === true,
      runsAs: e.authStrategy === 'app-credential' ? 'app' : 'invoker',
      toolName: agentToolFnName(key),
      updatedAt: new Date(e.updatedAt || 0).toISOString(),
    }
  }

  /** the providers this user has connected, asked once per distinct provider of the entries and only when an entry needs one */
  async function connectedOf(c: UserCtx, entries: CatalogEntry[]): Promise<Set<string>> {
    const out = new Set<string>()
    for (const p of new Set(entries.filter((e) => e.authStrategy === 'oauth2-user' && e.providerId).map((e) => e.providerId as string))) {
      if (await oauthOf().connected(who(c), p).catch(() => false)) out.add(p)
    }
    return out
  }

  return {
    source: 'a2a',

    async list(c) {
      const entries = await enabled(c)
      const connected = await connectedOf(c, entries)
      return entries.map((e) => cardOf(e, connected))
    },

    async resolve(c, key) {
      const id = idOf(key)
      if (id === null) return null
      const e = (await enabled(c)).find((x) => x.id === id)
      return e ? cardOf(e, await connectedOf(c, [e])) : null
    },

    async invoke(c, key, input, opts): Promise<AgentToolResult> {
      const id = idOf(key)
      if (id === null) throw coded('not_found')
      const entry = (await enabled(c)).find((x) => x.id === id)
      if (!entry || !entry.cardUrl) throw coded('not_found')
      const meta = { source: 'a2a' as const, key }
      const w = who(c)
      const sessionId = opts.sessionId
      // an oauth2-user agent that needs the user to connect: the card reads the provider and why, as codes
      const oauthMeta = (state: AgentState, reason: unknown) =>
        state === 'auth_required' && entry.authStrategy === 'oauth2-user' && entry.providerId
          ? { provider: entry.providerId, reason: typeof reason === 'string' && OAUTH_REASONS.has(reason) ? reason : 'oauth_rejected' }
          : {}
      const fail = async (code: string, dropped = false, reason?: unknown): Promise<AgentToolResult> => {
        if (dropped && sessionId) await store.clearContext(w, sessionId, key).catch(() => {}) // an unsafe remote id: never reuse the stale conversation
        const state = stateOfFailure(code)
        logger.warn(`a2a agents: call failed (agent=${id} code=${code})`) // the error text can carry a host or a path: only the code is logged
        await store.setState(w, key, { status: state, reasonCode: /^[a-z_0-9.]{1,64}$/.test(code) ? code : 'unavailable' }).catch(() => {})
        const text = state === 'auth_required' || state === 'no_access' || state === 'invalid_card' ? tr(state, c.lang) : tr('unavailable', c.lang)
        return { text, meta: { ...meta, state, ...oauthMeta(state, reason) }, untrusted: true }
      }

      const cfg = cfgOf()
      const ref = { ...entry, secretRef: (entry.cardPublic as { secretRef?: unknown }).secretRef as string | undefined }
      const oauthAccessor = entry.authStrategy === 'oauth2-user' ? { accessFor: (p: string) => oauthOf().accessFor(w, p) } : undefined
      let credential: Credential
      try {
        credential = await credentialFor(ref, { userToken: c.token, cfg, secrets: deps.secrets, oauth: oauthAccessor })
      } catch (e) {
        return fail(a2aCode(e), false, (e as { reason?: unknown })?.reason) // a UC read that failed (no grant, no secret, unreadable) is not a call: nothing is sent
      }

      let prev: { contextId: string; taskId: string | null } | null = null
      let contextLost = false
      if (sessionId) {
        try {
          prev = await store.getContext(w, sessionId, key)
        } catch (e) {
          contextLost = true
          logger.warn(`a2a agents: reading the context failed (agent=${id} code=${errCode(e)})`)
        }
      }
      const remaining = Math.max(1, Math.floor(opts.deadline - Date.now()))
      const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(remaining)])
      const call = (cred: Credential) =>
        callAgent({
          cardUrl: entry.cardUrl!,
          credential: cred,
          text: input.message,
          contextId: prev?.contextId,
          taskId: prev?.taskId ?? undefined,
          signal,
          cfg,
          pollMs: deps.pollMs,
          expectAuthKinds: Array.isArray((entry.cardPublic as { authKinds?: unknown }).authKinds) ? ((entry.cardPublic as { authKinds: string[] }).authKinds) : undefined,
          onProgress: (p) => opts.onProgress({ step: p.step, status: 'start' }),
        })
      let result
      try {
        try {
          result = await call(credential)
        } catch (e) {
          // the remote refused an app credential: it may have been rotated. Forget the cached value, read once more, retry ONCE (never for a user's token)
          const code = a2aCode(e)
          if (credential.runsAs !== 'app' || (code !== 'auth_required' && code !== 'no_access') || signal.aborted) throw e
          ;(deps.secrets ?? (await import('../a2aSecrets.ts')).sharedSecretReader()).invalidate(ref.secretRef as string)
          result = await call(await credentialFor(ref, { userToken: c.token, cfg, secrets: deps.secrets, oauth: oauthAccessor }))
        }
      } catch (e) {
        return fail(a2aCode(e), (e as { idsDropped?: boolean })?.idsDropped === true, 'oauth_rejected') // a token the remote refused: connect again
      }

      if (sessionId) {
        try {
          if (result.idsDropped) await store.clearContext(w, sessionId, key) // an unsafe id was dropped: never reuse the stale conversation
          else if (result.contextId) await store.saveContext(w, sessionId, key, { contextId: result.contextId, taskId: result.state === 'input_required' ? result.taskId || null : null })
        } catch (e) {
          contextLost = true
          logger.warn(`a2a agents: keeping the context failed (agent=${id} code=${errCode(e)})`)
        }
      }
      const base = { ...meta, ...(result.taskId ? { taskId: result.taskId } : {}), ...(contextLost ? { contextLost: true } : {}) }
      const cap = (t: string) => t.slice(0, AGENT_RESULT_CAP.a2a)
      const done = (r: CallState): AgentToolResult => {
        switch (r) {
          case 'canceled':
            // a Stop of the user, or the end of the turn
            return { text: tr('canceled', c.lang), meta: { ...base, state: 'unavailable' }, untrusted: true }
          case 'auth_required':
            return { text: tr('auth_required', c.lang), meta: { ...base, state: 'auth_required', ...oauthMeta('auth_required', 'oauth_rejected') }, untrusted: true }
          case 'failed':
          case 'rejected':
            return { text: cap(`${tr('failed', c.lang)}${result.text ? `\n${result.text}` : ''}`), meta: { ...base, state: 'unavailable' }, untrusted: true }
          case 'input_required':
            return { text: cap(`${result.text}\n\n${tr('input_required', c.lang)}`), meta: { ...base, state: 'ready' }, untrusted: true }
          default:
            return { text: cap(result.text || tr('empty', c.lang)), meta: { ...base, state: 'ready' }, untrusted: true }
        }
      }
      const out = done(result.state)
      if (result.state === 'canceled' && !opts.signal.aborted) logger.warn(`a2a agents: call ran out of turn time (agent=${id} code=timeout)`)
      await store.setState(w, key, { status: result.state === 'completed' || result.state === 'input_required' ? 'ok' : out.meta.state === 'auth_required' ? 'auth_required' : 'unavailable', reasonCode: null }).catch(() => {})
      return out
    },
  }
}
