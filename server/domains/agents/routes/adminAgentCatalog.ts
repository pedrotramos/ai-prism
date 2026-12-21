// The admin side of the A2A catalog (design-agents §6.2, T10).
//
//   GET    /api/admin/agent-catalog                 { entries }  every registered agent, its state and whether the app holds its secret
//   POST   /api/admin/agent-catalog                 { cardUrl, authStrategy, secretRef? (app-credential), providerId? (oauth2-user), displayName? } → 201 { entry } (OFF until enabled)
//   POST   /api/admin/agent-catalog/:id/verify      re-fetch the card and record the outcome → { entry }
//   PUT    /api/admin/agent-catalog/:id/enabled     { enabled } → { entry } (turning ON needs a ready entry)
//   DELETE /api/admin/agent-catalog/:id             → 204
//
// Every route sits behind auth + requireAdmin; the actor is the authenticated admin, derived from the transaction identity, never a body field. The card is
// fetched with NO credential and from its own host only. databricks-obo accepts only a host of this workspace; app-credential needs a Unity Catalog secret
// REFERENCE (catalog.schema.secret) that the app's service principal can read (D112): registration and verify check it and record needs_secret,
// secret_forbidden, secret_not_found or unreachable, and show the GRANT to run. The value is never read from a body, stored or written to a response, and the
// entry cannot be turned on until it is readable. oauth2-user (T11) names a configured provider (unknown_provider) whose hostPatterns include the agent's own host
// (provider_host_mismatch): the token is only ever sent there. Failures carry a fixed code only.
import { createHash } from 'node:crypto'
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import { A2aError, a2aConfig, isDatabricksUrl } from '../a2aGuard.ts'
import { fetchAgentCard, validateAgentCard } from '../a2aClient.ts'
import type { CardSummary } from '../a2aClient.ts'
import { parseSecretRef, sharedSecretReader } from '../a2aSecrets.ts'
import type { SecretReader } from '../a2aSecrets.ts'
import { createAdminCatalogStore } from '../../../db/adminAgentCatalog.ts'
import type { AdminCatalogStore } from '../../../db/adminAgentCatalog.ts'
import type { AuthStrategy, CatalogEntry } from '../../../db/agentCatalog.ts'
import { a2aCode } from '../agents/a2aSource.ts'
import { providerAllowUrl } from '../a2aOauth.ts'
import { createProviderStore } from '../../../db/a2aOauthStore.ts'
import { logger } from '../../../log.ts'

export interface AdminAgentCatalogRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  ensureReady?: typeof realEnsureReady
  store?: AdminCatalogStore
  cfg?: () => ReturnType<typeof a2aConfig>
  env?: Record<string, string | undefined>
  /** the UC secret reader (the process one by default): `check` only, the value never leaves it */
  secrets?: SecretReader
  /** the OAuth providers an admin configured (T11): an oauth2-user agent must name one whose hosts include its own */
  oauthProviders?: { get(who: { email: string; token: string }, id: string): Promise<{ id: string; hostPatterns: string[] } | null> }
}

const STRATEGIES: readonly string[] = ['databricks-obo', 'oauth2-user', 'app-credential']
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
/** What a failed UC read records on the entry: its code, and the status the card shows. */
const SECRET_STATUS: Record<string, string> = { needs_secret: 'needs_secret', secret_forbidden: 'secret_forbidden', secret_not_found: 'secret_not_found', secret_unavailable: 'unreachable', invalid_secret_ref: 'needs_secret' }
const code = (res: Response, status: number, c: string) => res.status(status).json({ error: c, code: c })
const plain = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** The HTTP status of a card failure: the card is the admin's input (400 blocked, 422 not acceptable), a remote that does not answer is 502. */
function statusOf(c: string): number {
  if (c === 'blocked_url') return 400
  if (['invalid_card', 'unsupported_auth', 'auth_required', 'no_access', 'no_token'].includes(c)) return 422
  return 502
}
/** The recorded state of an entry whose card could not be checked. */
const configStatusOf = (c: string) => (c === 'invalid_card' || c === 'unsupported_auth' ? 'invalid_card' : c === 'auth_required' || c === 'no_access' ? 'card_not_public' : 'unreachable')

const slugOf = (name: string, cardUrl: string) => {
  const base = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'agent'
  return `${base}-${createHash('sha256').update(cardUrl).digest('hex').slice(0, 8)}`
}

/** A delimited SQL identifier: backticks around it, an embedded backtick doubled (a hyphen, for one, is not valid unquoted). */
const quoteIdent = (id: string | undefined): string => `\`${String(id ?? '').replace(/`/g, '``')}\``

const refOf = (e: CatalogEntry): string | null => parseSecretRef((e.cardPublic as { secretRef?: unknown }).secretRef)

/** The SQL the admin runs so the app's service principal can read the secret (docs: USE CATALOG and USE SCHEMA, plus READ SECRET on the schema). */
function grantOf(ref: string | null, env: Record<string, string | undefined>): string | null {
  if (!ref) return null
  const [catalog, schema] = ref.split('.')
  const sp = /^[A-Za-z0-9._-]{1,128}$/.test(String(env.DATABRICKS_CLIENT_ID ?? '')) ? String(env.DATABRICKS_CLIENT_ID) : '<app service principal application id>'
  const q = quoteIdent
  return `GRANT USE CATALOG ON CATALOG ${q(catalog)} TO ${q(sp)};\nGRANT USE SCHEMA, READ SECRET ON SCHEMA ${q(catalog)}.${q(schema)} TO ${q(sp)};`
}

export default function registerAdminAgentCatalogRoutes(app: Express, deps: AdminAgentCatalogRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const requireAdmin = deps.requireAdmin ?? realRequireAdmin
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const cfgOf = deps.cfg ?? (() => a2aConfig())
  const envOf = () => deps.env ?? process.env
  const secretsOf = () => deps.secrets ?? sharedSecretReader()
  let oauthProviders = deps.oauthProviders
  const providersOf = () => (oauthProviders ??= createProviderStore())
  let store = deps.store
  const getStore = () => (store ??= createAdminCatalogStore())
  const who = (req: Request) => ({ email: authed(req).email, token: authed(req).token })

  const view = (e: CatalogEntry) => {
    const pub = e.cardPublic as Partial<CardSummary>
    return {
      id: e.id,
      slug: e.slug,
      displayName: e.displayName,
      description: e.description,
      cardUrl: e.cardUrl,
      authStrategy: e.authStrategy,
      providerId: e.providerId,
      configStatus: e.configStatus,
      configErrorCode: e.configErrorCode,
      enabled: e.enabled,
      streaming: pub.streaming === true,
      skills: Array.isArray(pub.skills) ? pub.skills.slice(0, 20) : [],
      runsAs: e.authStrategy === 'app-credential' ? 'app' : 'invoker',
      secretRef: e.authStrategy === 'app-credential' ? refOf(e) : null,
      grant: e.authStrategy === 'app-credential' ? grantOf(refOf(e), envOf()) : null,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    }
  }

  /** Fetch (no credential) and validate the card for a strategy; the credential's audience is decided here exactly as at call time. */
  async function checkCard(cardUrl: string, strategy: string, audience?: (u: URL) => boolean) {
    const cfg = cfgOf()
    const raw = await fetchAgentCard(cardUrl, { cfg })
    const host = new URL(cardUrl).host.toLowerCase()
    const allowUrl = strategy === 'databricks-obo' ? (u: URL) => isDatabricksUrl(u, cfg) : strategy === 'oauth2-user' && audience ? audience : (u: URL) => u.host.toLowerCase() === host
    return validateAgentCard(raw, { allowUrl, cfg })
  }
  /** Can the app read the secret right now? Codes only. */
  async function checkSecret(ref: string): Promise<{ status: string; errorCode: string | null }> {
    try {
      await secretsOf().check(ref)
      return { status: 'ok', errorCode: null }
    } catch (e) {
      const c = (e as { code?: string })?.code ?? 'secret_unavailable'
      logger.warn(`admin agent catalog: secret check failed (code=${/^[a-z_]{1,32}$/.test(c) ? c : 'secret_unavailable'})`)
      return { status: SECRET_STATUS[c] ?? 'unreachable', errorCode: SECRET_STATUS[c] ? c : 'secret_unavailable' }
    }
  }
  const publicOf = (s: CardSummary) => ({ name: s.name, description: s.description, version: s.version, streaming: s.streaming, authKinds: s.authKinds, skills: s.skills }) // interface URLs are not kept: a call uses the card as fetched then

  const guarded =
    (what: string, fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      try {
        await ensureReady(authed(req))
        await fn(req, res)
      } catch (e) {
        logger.warn(`admin agent catalog: ${what} failed (code=${a2aCode(e)})`)
        if (!res.headersSent) code(res, 500, 'internal_error')
      }
    }
  const idOf = (req: Request) => (/^[0-9]{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : null)

  app.get('/api/admin/agent-catalog', auth, requireAdmin, guarded('list', async (req, res) => {
    const entries = (await getStore().list(who(req))).filter((e) => e.source === 'a2a')
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ entries: entries.map(view) })
  }))

  app.post('/api/admin/agent-catalog', auth, requireAdmin, guarded('register', async (req, res) => {
    const b = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>
    const cardUrl = typeof b.cardUrl === 'string' ? b.cardUrl.trim() : ''
    if (!cardUrl || cardUrl.length > 2048) return code(res, 400, 'invalid_card_url')
    if (typeof b.authStrategy !== 'string' || !STRATEGIES.includes(b.authStrategy)) return code(res, 400, 'invalid_strategy')
    const strategy = b.authStrategy as AuthStrategy
    const providerId = b.providerId === undefined || b.providerId === null || b.providerId === '' ? null : b.providerId
    if (providerId !== null && (typeof providerId !== 'string' || !PROVIDER_RE.test(providerId))) return code(res, 400, 'invalid_provider')
    if (strategy === 'oauth2-user' && providerId === null) return code(res, 400, 'provider_required')
    let secretRef: string | null = null
    if (strategy === 'app-credential') {
      if (b.secretRef === undefined || b.secretRef === null || b.secretRef === '') return code(res, 400, 'secret_ref_required')
      secretRef = parseSecretRef(b.secretRef)
      if (!secretRef) return code(res, 400, 'invalid_secret_ref')
    }
    if (b.displayName !== undefined && typeof b.displayName !== 'string') return code(res, 400, 'invalid_name')
    // oauth2-user: the provider must exist and the token's audience must include the agent's own host, or the agent could never be called
    let audience: ((u: URL) => boolean) | undefined
    if (strategy === 'oauth2-user') {
      const provider = await providersOf().get(who(req), providerId as string)
      if (!provider) return code(res, 400, 'unknown_provider')
      audience = providerAllowUrl(provider)
      let inside = false
      try {
        inside = audience(new URL(cardUrl))
      } catch {
        /* an unparsable URL is refused by the card check below */
        inside = true
      }
      if (!inside) return code(res, 422, 'provider_host_mismatch')
    }
    let summary: CardSummary
    try {
      summary = await checkCard(cardUrl, strategy, audience)
    } catch (e) {
      const c = e instanceof A2aError ? e.code : 'unavailable'
      logger.warn(`admin agent catalog: card refused (code=${c})`)
      return code(res, statusOf(c), c === 'timeout' ? 'unavailable' : c)
    }
    const displayName = plain(b.displayName, 120) || summary.name
    const secret = secretRef ? await checkSecret(secretRef) : { status: 'ok', errorCode: null as string | null }
    const entry = await getStore().register(
      who(req),
      { source: 'a2a', slug: slugOf(displayName, cardUrl), cardUrl, displayName, description: summary.description, authStrategy: strategy, providerId: strategy === 'app-credential' ? null : providerId, cardPublic: { ...publicOf(summary), ...(secretRef ? { secretRef } : {}) } },
      secret
    )
    res.status(201).json({ entry: view(entry) })
  }))

  app.post('/api/admin/agent-catalog/:id/verify', auth, requireAdmin, guarded('verify', async (req, res) => {
    const id = idOf(req)
    if (id === null) return code(res, 400, 'invalid_id')
    const e = await getStore().get(who(req), id)
    if (!e || e.source !== 'a2a' || !e.cardUrl) return code(res, 404, 'not_found')
    let updated: CatalogEntry | null
    try {
      let audience: ((u: URL) => boolean) | undefined
      if (e.authStrategy === 'oauth2-user') {
        const provider = e.providerId ? await providersOf().get(who(req), e.providerId) : null
        if (!provider) return res.json({ entry: view((await getStore().setConfig(who(req), id, { status: 'provider_missing', errorCode: 'unknown_provider' })) ?? e) })
        audience = providerAllowUrl(provider)
        if (!audience(new URL(e.cardUrl))) return res.json({ entry: view((await getStore().setConfig(who(req), id, { status: 'provider_missing', errorCode: 'provider_host_mismatch' })) ?? e) })
      }
      const summary = await checkCard(e.cardUrl, e.authStrategy, audience)
      const ref = e.authStrategy === 'app-credential' ? refOf(e) : null
      const secret = e.authStrategy === 'app-credential' ? (ref ? await checkSecret(ref) : { status: 'needs_secret', errorCode: 'needs_secret' }) : { status: 'ok', errorCode: null }
      updated = await getStore().setConfig(who(req), id, secret, { ...publicOf(summary), ...(ref ? { secretRef: ref } : {}) })
    } catch (err) {
      const c = err instanceof A2aError ? err.code : 'unavailable'
      logger.warn(`admin agent catalog: verify failed (code=${c})`)
      updated = await getStore().setConfig(who(req), id, { status: configStatusOf(c), errorCode: /^[a-z_0-9.]{1,64}$/.test(c) ? c : 'unavailable' })
    }
    if (!updated) return code(res, 404, 'not_found')
    res.json({ entry: view(updated) })
  }))

  app.put('/api/admin/agent-catalog/:id/enabled', auth, requireAdmin, guarded('enable', async (req, res) => {
    const id = idOf(req)
    if (id === null) return code(res, 400, 'invalid_id')
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled
    if (typeof enabled !== 'boolean') return code(res, 400, 'invalid_enabled')
    const e = await getStore().get(who(req), id)
    if (!e || e.source !== 'a2a') return code(res, 404, 'not_found')
    // turning on needs a checked card and, for app-credential, a secret the app could read at the last check; turning off is always allowed
    if (enabled && (e.configStatus !== 'ok' || (e.authStrategy === 'app-credential' && !refOf(e)))) return code(res, 409, 'not_ready')
    const updated = await getStore().setEnabled(who(req), id, enabled)
    if (!updated) return code(res, 404, 'not_found')
    res.json({ entry: view(updated) })
  }))

  app.delete('/api/admin/agent-catalog/:id', auth, requireAdmin, guarded('delete', async (req, res) => {
    const id = idOf(req)
    if (id === null) return code(res, 400, 'invalid_id')
    const e = await getStore().get(who(req), id)
    if (!e || e.source !== 'a2a' || !(await getStore().remove(who(req), id))) return code(res, 404, 'not_found')
    res.status(204).end()
  }))
}
