// GET /api/agent-catalog (design-agents §6.2, T5): the agents the caller can run, from every source, in one list.
//   ?source=studio|a2a|unity   one source        ?q=text   name or description (accent and case insensitive)
// → { agents: AgentCard[], sources: { source, ok, error? }[] }
//
// Isolation is app-level: each source answers with the CALLER's identity (the Studio source asks the store as her, which scopes by owner and
// share), so a card that is not hers never reaches the response. A source that fails or is slow is reported in `sources` and the others still
// answer. The org policy (`agents`, `agents.<source>`) removes a source before it is asked.
import { authed } from '../../../routes/authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import { defaultAgentRegistry, errCode, isAgentSource } from '../agents/sources.ts'
import type { AgentRegistry, Lang, ToolPolicy } from '../agents/sources.ts'
import { asLang } from '../studioAgentErrors.ts'
import { logger } from '../../../log.ts'

export interface AgentCatalogRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  registry?: AgentRegistry
  toolPolicy?: (who: { email: string; token: string }) => Promise<ToolPolicy>
}

const MAX_Q = 100

async function defaultToolPolicy(who: { email: string; token: string }): Promise<ToolPolicy> {
  const { getToolPolicy } = await import('../../../db/toolPolicy.ts')
  return getToolPolicy(who.email, who.token)
}

export default function registerAgentCatalogRoutes(app: Express, deps: AgentCatalogRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const ensureReady = deps.ensureReady ?? realEnsureReady

  app.get('/api/agent-catalog', auth, async (req, res) => {
    try {
      const a = authed(req)
      const who = { email: a.email, token: a.token }
      const source = req.query.source
      if (source !== undefined && !isAgentSource(source)) return void res.status(400).json({ error: 'invalid_source', code: 'invalid_source' })
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, MAX_Q) : undefined
      await ensureReady(a)
      // a policy that cannot be read leaves the groups on (the policy rule everywhere else: default-on, only an explicit false disables)
      const policy = await (deps.toolPolicy ?? defaultToolPolicy)(who).catch(() => ({}) as ToolPolicy)
      const lang: Lang = asLang(String(req.headers['accept-language'] ?? '').slice(0, 2).toLowerCase())
      const registry = deps.registry ?? (await defaultAgentRegistry())
      const ctx = { email: who.email, groups: [], token: who.token, isAdmin: a.isAdmin === true, lang }
      // agents_catalog_enabled=false: the same 404 agents_disabled the Studio routes answer
      if (!(await registry.catalogEnabled(ctx))) return void res.status(404).json({ error: 'agents_disabled', code: 'agents_disabled' })
      const out = await registry.list(ctx, { source: source as never, q }, { policy })
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(out)
    } catch (e) {
      logger.warn(`agent catalog failed (code=${errCode(e)})`)
      if (!res.headersSent) res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })
}
