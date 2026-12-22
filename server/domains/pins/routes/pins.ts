// The caller's pins (F1).
//
//   GET    /api/pins               { pins: [{ kind, ref, pinnedAt }] }   newest first; a target she cannot see any more is not listed
//   PUT    /api/pins/:kind/:ref    { pin }   | 400 invalid_pin | 404 not_found (also for a target she cannot see) | 409 pin_limit
//   DELETE /api/pins/:kind/:ref    { ok: true }   whether or not it was pinned
//
// kind is chat | project | agent | artifact; ref is the chat or project id, the agent catalog key ('studio:5'), or 'deck:45'. The 404 is the same for
// a missing target and one the caller cannot see, so the route is no existence oracle. Own pins only (user_pins is owner-only under RLS).
import type { Express, RequestHandler } from 'express'
import { authed } from '../../../routes/authed.ts'
import { auth as defaultAuth } from '../../../middleware/auth.ts'
import { logger } from '../../../log.ts'
import { pinParams } from '../../../../shared/contracts/pins.ts'
import type { PinKind } from '../../../../shared/contracts/pins.ts'
import { defaultAgentRegistry, isAgentKey } from '../../agents/index.ts'
import { pgPinStore, refShapeOk } from '../pinsStore.ts'
import type { PinStore } from '../pinsStore.ts'

export interface PinRouteDeps {
  auth?: RequestHandler
  store?: PinStore
  /** Can the caller run this agent (the catalog she sees)? Default: the process agent registry, as her. */
  canSeeAgent?: (email: string, token: string, key: string) => Promise<boolean>
}

async function defaultCanSeeAgent(email: string, token: string, key: string): Promise<boolean> {
  const { getToolPolicy } = await import('../../../db/toolPolicy.ts')
  const policy = await getToolPolicy(email, token).catch(() => ({}))
  const registry = await defaultAgentRegistry()
  const ctx = { email, groups: [], token, isAdmin: false, lang: 'en' as const }
  return !!(await registry.resolve(ctx, key as never, policy))
}

const bad = { error: 'invalid_pin', code: 'invalid_pin' }

export default function registerPinRoutes(app: Express, deps: PinRouteDeps = {}) {
  const auth = deps.auth || defaultAuth
  const store = deps.store || pgPinStore
  const canSeeAgent = deps.canSeeAgent || defaultCanSeeAgent

  /** The validated kind and ref of a request, or null (answered 400 by the caller). */
  const target = (params: unknown): { kind: PinKind; ref: string } | null => {
    const p = pinParams.safeParse(params)
    if (!p.success) return null
    const { kind, ref } = p.data
    if (kind === 'agent' ? !isAgentKey(ref) : !refShapeOk(kind, ref)) return null
    return { kind, ref }
  }

  app.get('/api/pins', auth, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store')
      const { email, token } = authed(req)
      const all = await store.list(email, token)
      // chats, projects and artifacts are filtered in the store's queries; an agent lives in the catalog, so it is asked here, as the caller:
      // a revoked share (or an unreachable source) drops the pin from the answer (fail closed)
      const agents = all.filter((p) => p.kind === 'agent')
      const seen = new Set((await Promise.all(agents.map(async (p) => ((await canSeeAgent(email, token, p.ref).catch(() => false)) ? p.ref : null)))).filter((r): r is string => !!r))
      res.json({ pins: all.filter((p) => p.kind !== 'agent' || seen.has(p.ref)) })
    } catch (e) {
      logger.warn('pins list failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.put('/api/pins/:kind/:ref', auth, async (req, res) => {
    const t = target(req.params)
    if (!t) return void res.status(400).json(bad)
    const { email, token } = authed(req)
    try {
      const agentVisible = t.kind === 'agent' ? await canSeeAgent(email, token, t.ref) : undefined
      const r = await store.put(email, token, t.kind, t.ref, agentVisible)
      if (r.status === 'not_found') return void res.status(404).json({ error: 'not_found', code: 'not_found' })
      if (r.status === 'limit') return void res.status(409).json({ error: 'pin_limit', code: 'pin_limit' })
      res.json({ pin: r.pin })
    } catch (e) {
      logger.warn('pin write failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.delete('/api/pins/:kind/:ref', auth, async (req, res) => {
    const t = target(req.params)
    if (!t) return void res.status(400).json(bad)
    try {
      await store.remove(authed(req).email, authed(req).token, t.kind, t.ref)
      res.json({ ok: true })
    } catch (e) {
      logger.warn('pin delete failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
