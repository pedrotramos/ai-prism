// Chat and image model catalogs, the org tool policy, the caller's spend
// summary, and the admin AI Gateway model catalog.
import { archivePolicy, archiveUploadsEnabled } from '../domains/chat/archive/uploads.ts'
import { authed } from './authed.ts'
import type { Express, RequestHandler } from 'express'
import { getSelectedImageModel, setSelectedImageModel } from '../db/images.ts'
import {
  listModelOverrides,
  upsertModelOverride,
  reorderModelOverrides,
  removeModelOverride as db_removeModelOverride,
  restoreModelOverride as db_restoreModelOverride,
  seedModelOverridesIfEmpty,
} from '../db/modelOverrides.ts'
import { getToolPolicy as db_getToolPolicy, setToolPolicy } from '../db/toolPolicy.ts'
import { MODELS, DEFAULT_IMAGE_MODEL } from '../llm.ts'
import { getUsageSummary, usageTimeZone } from '../usage.ts'
import { SUPPORTED_EXTENSIONS } from '../domains/chat/files.ts'
import { transcriptionEnabled, MEDIA_EXTENSIONS } from '../domains/chat/transcribe.ts'
import { TOOL_GROUP_KEYS } from '../domains/chat/tools.ts'
import { warmWebSearch as realWarmWebSearch, webSearchForTurn } from '../domains/web/webSearch/index.ts'
import { webSearchEngine } from '../domains/web/webSearchEngine.ts'
import { warmUserMcpConnections as realWarmMcp } from '../domains/mcp/mcpWarm.ts'
import { deriveModality, buildUserModels, listChatEndpoints, buildAdminCatalog, buildUserImageModels, recommendedModelIds, staleSeededPriceIds, fetchListRatesDetailed, listRateServiceName } from '../serving.ts'
import { appServiceToken } from '../db/pool.ts'
import { getUserModels as realGetUserModels, reconcileSeededPrices, invalidateUserModels } from '../models.ts'
import { getRoutingPolicy as realGetRoutingPolicy } from '../db/modelRouting.ts'
import { DEFAULT_ROUTING_POLICY, resolveTiers, routingAvailable } from '../domains/chat/modelRoutingPolicy.ts'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'

interface ModelRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  getToolPolicy?: typeof db_getToolPolicy
  warmWebSearch?: typeof realWarmWebSearch
  warmUserMcpConnections?: typeof realWarmMcp
  requireAdmin?: RequestHandler
  /** the admin catalog rows (tests inject; production builds them from the gateway + overrides) */
  adminCatalog?: (req: Parameters<RequestHandler>[0]) => Promise<AdminCatalogRow[]>
  appToken?: typeof appServiceToken
  fetchRates?: typeof fetchListRatesDetailed
  removeModelOverride?: typeof db_removeModelOverride
  restoreModelOverride?: typeof db_restoreModelOverride
  /** the enabled chat models and the org routing policy behind `routing` (tests inject; production reads the cached ones) */
  getUserModels?: typeof realGetUserModels
  getRoutingPolicy?: typeof realGetRoutingPolicy
  env?: Record<string, string | undefined>
}

interface AdminCatalogRow {
  id: string
  modality?: string
  priceIn?: number | null
  priceOut?: number | null
  inferredPriceIn?: number | null
  inferredPriceOut?: number | null
}

// `deps` overrides collaborators in tests; production passes nothing.
export default function registerModelRoutes(app: Express, deps: ModelRouteDeps = {}) {
  const {
    auth = realAuth,
    ensureReady = realEnsureReady,
    getToolPolicy = db_getToolPolicy,
    warmWebSearch = realWarmWebSearch,
    warmUserMcpConnections = realWarmMcp,
    requireAdmin = realRequireAdmin,
    appToken = appServiceToken,
    fetchRates = fetchListRatesDetailed,
    removeModelOverride = db_removeModelOverride,
    restoreModelOverride = db_restoreModelOverride,
    getUserModels = realGetUserModels,
    getRoutingPolicy = realGetRoutingPolicy,
    env = process.env,
  } = deps
  // READ-ONLY catalog for the rates suggestions: no seeding, no price reconcile, no audit row.
  // Stale seeded prices are blanked in memory only, like reconcileSeededPrices would persist.
  const adminCatalog =
    deps.adminCatalog ||
    (async (req) => {
      await ensureReady(authed(req))
      const [discovered, raw] = await Promise.all([
        listChatEndpoints(authed(req).token),
        listModelOverrides(authed(req).email, authed(req).token),
      ])
      const overrides = { ...raw } as Record<string, any>
      for (const id of staleSeededPriceIds(raw)) overrides[id] = { ...overrides[id], priceIn: null, priceOut: null }
      return buildAdminCatalog(discovered, overrides)
    })
  app.get('/api/models', auth, async (req, res) => {
    const models = await getUserModels(authed(req))
    // Media extensions are only offered when transcription is enabled, so the
    // file picker doesn't invite an upload the workspace can't process. The two
    // lists are kept separate on the wire so the client can label media distinctly.
    const mediaExtensions = transcriptionEnabled() ? MEDIA_EXTENSIONS : []
    // smart routing (routing T2): the picker offers Auto only when `available`. A policy that cannot be read is "not available".
    const policy = await getRoutingPolicy(authed(req).email, authed(req).token).catch(() => DEFAULT_ROUTING_POLICY)
    res.json({
      models,
      supported_extensions: SUPPORTED_EXTENSIONS,
      media_extensions: mediaExtensions,
      // ZIP / folder attachments (B31-2): the client prefilter mirrors the member policy; absent when ARCHIVE_UPLOADS=off
      ...(archiveUploadsEnabled() ? { archive_extensions: ['zip'], archive_policy: archivePolicy() } : {}),
      routing: { available: routingAvailable(policy, models, env), tiers: resolveTiers(policy, models) },
    })
  })

  // Image-generation models the user can choose from (Settings → image model),
  // plus their current selection (null → the org default is used). Separate from
  // /api/models: image endpoints never appear in the chat picker and vice-versa.
  app.get('/api/image-models', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      // fail closed: if the catalog cannot be read, no image model is offered (not the curated defaults)
      const overrides = await listModelOverrides(authed(req).email, authed(req).token).catch(() => null)
      const models = overrides ? buildUserImageModels(overrides) : []
      const selected = await getSelectedImageModel(authed(req).email, authed(req).token).catch(() => null)
      // Which model "Padrão" actually resolves to, so the UI can name it
      // explicitly instead of an opaque "Default". Matches the tool's fallback
      // (DEFAULT_IMAGE_MODEL) when it's among the enabled models, else the first
      // enabled image model — exactly what a turn with no explicit choice uses.
      const defaultId = models.some((m) => m.id === DEFAULT_IMAGE_MODEL)
        ? DEFAULT_IMAGE_MODEL
        : models[0]?.id || null
      res.json({ models, selected, defaultId })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  app.put('/api/image-models/selected', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const modelId = typeof req.body?.modelId === 'string' ? req.body.modelId : ''
      if (!modelId) return res.status(400).json({ error: 'modelId obrigatório' })
      const overrides = await listModelOverrides(authed(req).email, authed(req).token) // a read error is a 500, never "enabled"
      if (!buildUserImageModels(overrides).some((m) => m.id === modelId)) {
        return res.status(400).json({ error: 'modelo de imagem não habilitado' })
      }
      await setSelectedImageModel(authed(req).email, authed(req).token, modelId)
      res.json({ ok: true, selected: modelId })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // Org tool policy: which built-in tool GROUPS are available. The user-facing
  // read (picker hides disabled groups); a missing key means enabled (default-on).
  app.get('/api/tool-policy', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      // the client reads the policy on load: warm this user's web search
      // availability in the background so their first turn can offer the tool
      // (never awaited; per-user probes are deduped and cached)
      const wsEnv = await webSearchEngine.env(authed(req).email, authed(req).token)
      void warmWebSearch({ token: authed(req).token, email: authed(req).email, env: wsEnv }).catch(() => {})
      // same for the user's adopted MCP connections (admission + tool listing),
      // so a by-name connection has its tools on the first turn after a restart
      void Promise.resolve(warmUserMcpConnections(authed(req).token, authed(req).email)).catch(() => {})
      const policy = await getToolPolicy(authed(req).email, authed(req).token).catch(() => ({}))
      // whether this user's turns can offer web search right now (cached state, never awaits a probe): the tools menu lists it only then
      let webSearch = false
      let webSearchUnavailable = false
      try {
        const ws = webSearchForTurn({ token: authed(req).token, email: authed(req).email, toolPolicy: policy, env: wsEnv })
        webSearch = ws.registered
        webSearchUnavailable = !!ws.unavailable
      } catch { /* unavailable */ }
      res.json({ policy, keys: TOOL_GROUP_KEYS, webSearch, ...(webSearchUnavailable ? { webSearchUnavailable: true } : {}) })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  app.put('/api/admin/tool-policy/:key', auth, requireAdmin, async (req, res) => {
    try {
      const key = (req.params.key as string)
      if (!TOOL_GROUP_KEYS.includes(key)) return res.status(400).json({ error: 'tool inválida' })
      await setToolPolicy(authed(req).email, authed(req).token, key, !!req.body?.enabled, { admin: authed(req).isAdmin === true })
      res.json({ ok: true })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // ---- taxímetro: the caller's spend (month + current conversation) ----------
  // Priced at list price at call time (usage_ledger). Always scoped to the
  // caller's email — a sessionId they don't own just sums to zero.
  app.get('/api/usage/summary', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const sessionId = /^\d+$/.test(String(req.query.sessionId || '')) ? String(req.query.sessionId) : null
      const summary = await getUsageSummary(authed(req).email, authed(req).token, { sessionId, tz: usageTimeZone() })
      res.json(summary)
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // ---- admin: AI Gateway model catalog -----------------------------------
  // list live endpoints ∪ curated ∪ overrides; seeds overrides from the static
  // MODELS the first time so switching /api/models to enabled-only never strands
  // the org with no models.
  app.get('/api/admin/model-endpoints', auth, requireAdmin, async (req, res) => {
    try {
      await seedModelOverridesIfEmpty(authed(req).email, authed(req).token, MODELS, { admin: authed(req).isAdmin === true })
      const [discovered, rawOverrides] = await Promise.all([
        listChatEndpoints(authed(req).token),
        listModelOverrides(authed(req).email, authed(req).token),
      ])
      const overrides = await reconcileSeededPrices(authed(req), rawOverrides)
      // `recommended`: curated defaults this org's catalog doesn't have yet (it
      // was seeded before they existed) — offered as one-click adds in the tab.
      res.json({ endpoints: buildAdminCatalog(discovered, overrides), recommended: recommendedModelIds(overrides) })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // AI Gateway LIST prices for the catalog (item 10). Suggestions only: nothing is
  // written here, the admin accepts a row through the normal save path. The app's
  // service principal is tried first, then the admin's own token; a refusal or a
  // gateway failure is a 200 with a status the tab explains (manual entry still works).
  app.get('/api/admin/models/list-rates', auth, requireAdmin, async (req, res) => {
    try {
      const rows = await adminCatalog(req)
      const ids = rows.filter((r) => r.modality !== 'image' && listRateServiceName(r.id)).map((r) => r.id)
      const sp = await appToken().catch(() => null)
      const { rates, status } = await fetchRates(ids, { tokens: [sp, authed(req).token] })
      const suggestions = ids.flatMap((id) => {
        const list = status === 'ok' ? rates[id] : undefined
        if (!list) return []
        const r = rows.find((x) => x.id === id) as AdminCatalogRow
        const cin = r.priceIn ?? r.inferredPriceIn
        const cout = r.priceOut ?? r.inferredPriceOut
        const current = cin != null && cout != null ? { in: cin, out: cout } : null
        const changed = !current || current.in !== list.in || current.out !== list.out
        return [{ id, current, list, source: 'gateway', changed }]
      })
      // D77: an id the gateway omitted from a successful response has no list price and stays manual
      const noRate = status === 'ok' ? ids.filter((id) => !rates[id]) : []
      res.json({ status, suggestions, noRate })
    } catch {
      res.json({ status: 'unavailable', suggestions: [], noRate: [] })
    }
  })

  app.put('/api/admin/model-endpoints/:endpointId', auth, requireAdmin, async (req, res) => {
    try {
      const endpointId = decodeURIComponent((req.params.endpointId as string))
      const b = req.body || {}
      // prices: accept a non-negative number, else null (→ fall back to the
      // curated/family-inferred default). Guards against NaN/negatives from the UI.
      const price = (v: unknown) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null)
      // Switching a chat model off takes the same lock and last_model guard as removing it (db.guardLastModel), so a concurrent
      // disable and remove cannot together leave the chat picker empty. Switching on, editing and image models never reduce it.
      const modality = MODELS.find((m) => m.id === endpointId)?.modality || deriveModality(endpointId)
      const remainsOffered = !b.enabled && modality !== 'image' ? (after: Record<string, any>) => buildUserModels(after).length > 0 : undefined
      await upsertModelOverride(authed(req).email, authed(req).token, endpointId, {
        remainsOffered,
        enabled: !!b.enabled,
        displayName: typeof b.displayName === 'string' ? b.displayName.slice(0, 120) : '',
        blurb: typeof b.blurb === 'string' ? b.blurb.slice(0, 300) : '',
        sortOrder: Number.isInteger(b.sortOrder) ? b.sortOrder : null,
        priceIn: price(b.priceIn),
        priceOut: price(b.priceOut),
      }, { admin: authed(req).isAdmin === true })
      invalidateUserModels() // force refresh so users see the change quickly
      res.json({ ok: true })
    } catch (e) {
      if ((e as { code?: string }).code === 'last_model') return res.status(409).json({ error: 'last_model', code: 'last_model' })
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // Remove a model from the catalog (item 9). A custom model's override row is deleted; a curated one cannot be (the catalog
  // unions the curated list back in), so it is hidden and can be restored below. Users never see either: the user list is
  // rebuilt, and a chat/agent/default that still names the id falls back to the app default (pickModelId).
  app.delete('/api/admin/model-endpoints/:endpointId', auth, requireAdmin, async (req, res) => {
    try {
      const endpointId = decodeURIComponent((req.params.endpointId as string))
      const hide = MODELS.some((m) => m.id === endpointId)
      // The org always keeps a chat model: removing the last one the catalog offers is refused (409), so the picker is never
      // empty and a removed id is never re-offered as a fallback. The check runs in the removal's own transaction, under a lock
      // (db.removeModelOverride), so concurrent removals cannot both pass it. An image model never counts toward the chat picker.
      const modality = MODELS.find((m) => m.id === endpointId)?.modality || deriveModality(endpointId)
      const remainsOffered = modality === 'image' ? undefined : (after: Record<string, any>) => buildUserModels(after).length > 0
      await removeModelOverride(authed(req).email, authed(req).token, endpointId, { hide, remainsOffered }, { admin: authed(req).isAdmin === true })
      invalidateUserModels()
      res.json({ ok: true, mode: hide ? 'hidden' : 'deleted' })
    } catch (e) {
      if ((e as { code?: string }).code === 'last_model') return res.status(409).json({ error: 'last_model', code: 'last_model' })
      res.status(500).json({ error: (e as Error).message })
    }
  })

  app.post('/api/admin/model-endpoints/:endpointId/restore', auth, requireAdmin, async (req, res) => {
    try {
      const endpointId = decodeURIComponent((req.params.endpointId as string))
      await restoreModelOverride(authed(req).email, authed(req).token, endpointId, { admin: authed(req).isAdmin === true })
      invalidateUserModels()
      res.json({ ok: true })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // Reorder the enabled models. Body: { order: [endpointId, ...] } — index 0 is
  // first in the picker AND the default model for new chats (see getUserModels /
  // the client's models[0]). Admin-only, like the other catalog mutations.
  app.put('/api/admin/model-endpoints-order', auth, requireAdmin, async (req, res) => {
    try {
      const order = Array.isArray(req.body?.order) ? req.body.order.filter((x: unknown) => typeof x === 'string') : null
      if (!order || !order.length) return res.status(400).json({ error: 'order (array de ids) obrigatório' })
      await reorderModelOverrides(authed(req).email, authed(req).token, order, { admin: authed(req).isAdmin === true })
      invalidateUserModels() // force refresh so the new default/order shows quickly
      res.json({ ok: true })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })
}
