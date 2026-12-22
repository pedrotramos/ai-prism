// Admin smart-routing policy (v2-scope routing T2, design-routing.md "API").
//
//   GET /api/admin/model-routing   { mode, effectiveMode, tiers, tierStatus }   admin
//   PUT /api/admin/model-routing   body { mode, tiers }                          admin; audited ('model_routing.update'), cache invalidated
//
// A PUT the policy refuses is 400 { error: 'invalid_routing', code } (code: invalid_mode | unknown_model | image_model |
// tiers_incomplete) and nothing is written. The admin check is requireAdmin (server side) and the write runs with the admin flag,
// which RLS enforces on app_settings and admin_audit.
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import { getRoutingPolicy, saveRoutingPolicy, invalidateRoutingPolicy } from '../db/modelRouting.ts'
import { getUserModels } from '../models.ts'
import { listModelOverrides } from '../db/modelOverrides.ts'
import { buildUserModels } from '../serving.ts'
import { effectiveMode, tierStatuses, validateRoutingPatch } from '../domains/chat/modelRoutingPolicy.ts'
import type { ModelRoutingPolicy } from '../domains/chat/modelRoutingPolicy.ts'
import { logger } from '../log.ts'

/** The slice of server/db/modelRouting.ts the routes use (injectable for tests). */
export interface RoutingStore {
  get(email: string, token: string | null): Promise<ModelRoutingPolicy>
  save(email: string, token: string | null, policy: ModelRoutingPolicy, opts: { admin: boolean }): Promise<void>
  invalidate(): void
}
interface EnabledModel {
  id: string
  label?: string
  vision?: boolean
  modality?: string
}
export interface ModelRoutingRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  store?: RoutingStore
  /** the enabled CHAT models for the GET view (the picker list: it may be the static fallback after a failed read) */
  listEnabled?: (req: Parameters<RequestHandler>[0]) => Promise<EnabledModel[]>
  /** the org-enabled chat models the PUT validates against: read from the catalog overrides, rejects when it cannot be read */
  readEnabled?: (req: Parameters<RequestHandler>[0]) => Promise<EnabledModel[]>
  env?: Record<string, string | undefined>
}

/**
 * The chat models the org really has enabled, read straight from model_catalog_overrides. Unlike getUserModels (which keeps the
 * static catalog when a read fails, so the picker never empties) this REJECTS on a failed read: an admin write must not be
 * validated against a fallback that can include disabled models.
 */
export async function readEnabledChatModels(
  email: string,
  token: string | null,
  listOverrides: (email: string, token: string | null) => Promise<Record<string, any>> = listModelOverrides as never
): Promise<EnabledModel[]> {
  const overrides = await listOverrides(email, token)
  return buildUserModels(overrides) as EnabledModel[]
}

const defaultStore: RoutingStore = { get: getRoutingPolicy, save: saveRoutingPolicy, invalidate: invalidateRoutingPolicy }

export default function registerModelRoutingRoutes(app: Express, deps: ModelRoutingRouteDeps = {}) {
  const auth = deps.auth || realAuth
  const requireAdmin = deps.requireAdmin || realRequireAdmin
  const store = deps.store || defaultStore
  const env = deps.env || process.env
  const listEnabled = deps.listEnabled || ((req) => getUserModels(authed(req)) as Promise<EnabledModel[]>)
  const readEnabled = deps.readEnabled || ((req) => readEnabledChatModels(authed(req).email, authed(req).token))

  app.get('/api/admin/model-routing', auth, requireAdmin, async (req, res) => {
    try {
      const [policy, enabled] = await Promise.all([store.get(authed(req).email, authed(req).token), listEnabled(req)])
      res.json({ mode: policy.mode, effectiveMode: effectiveMode(policy, env), tiers: policy.tiers, tierStatus: tierStatuses(policy, enabled) })
    } catch (e) {
      logger.warn('model routing read failed', { err: e })
      res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })

  app.put('/api/admin/model-routing', auth, requireAdmin, async (req, res) => {
    try {
      // fail closed: no catalog read, no write
      let enabled: EnabledModel[]
      try {
        enabled = await readEnabled(req)
      } catch (e) {
        logger.warn('model routing: enabled catalog unreadable', { err: e })
        return res.status(503).json({ error: 'catalog_unavailable', code: 'catalog_unavailable' })
      }
      const ids = new Set(enabled.filter((m) => m.modality !== 'image').map((m) => m.id))
      const v = validateRoutingPatch(req.body, ids)
      if ('error' in v) return res.status(400).json({ error: 'invalid_routing', code: v.error })
      await store.save(authed(req).email, authed(req).token, v.policy, { admin: authed(req).isAdmin === true })
      store.invalidate()
      res.json({ ok: true })
    } catch (e) {
      logger.warn('model routing write failed', { err: e })
      res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })
}
