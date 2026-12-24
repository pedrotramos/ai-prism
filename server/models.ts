// The user-facing chat model list (admin-curated overrides over the static
// MODELS catalog), cached per process, and validation of a requested model id.
import { listModelOverrides, clearModelOverridePrices } from './db/modelOverrides.ts'
import { MODELS } from './llm.ts'
import { setPriceOverrides } from './usage.ts'
import { buildUserModels, listChatEndpoints, staleSeededPriceIds } from './serving.ts'
import { ensureReady } from './middleware/ensureReady.ts'
import { isAdmin } from './authz.ts'
import { logger } from './log.ts'

// the request fields the catalog code reads (an Express request in the app)
interface ModelsReq {
  /** set by the identity binding when it could not verify the token (S-01) */
  identityUnverified?: boolean
  email: string
  token: string
  isAdmin?: boolean
}
type CatalogModel = (typeof MODELS)[number] | ReturnType<typeof buildUserModels>[number]

// Cache of the user-facing model list (enabled-only, admin-curated). Refreshed
// from model_catalog_overrides; a short TTL keeps a newly-enabled model showing
// up quickly without a DB hit on every chat turn. Falls back to static MODELS.
// The static fallback never contains a gated model: without the live endpoint list there is no evidence a workspace serves it.
const withoutGated = <T extends { id: string; gated?: boolean }>(l: T[]): T[] => l.filter((m) => !m.gated)
const STATIC_SAFE = withoutGated(MODELS)
let userModelsCache: { list: CatalogModel[]; ids: Set<string>; ts: number } = { list: STATIC_SAFE, ids: new Set(STATIC_SAFE.map((m) => m.id)), ts: 0 }
const USER_MODELS_TTL_MS = 30 * 1000

// Once per process: undo curated prices the pre-1.4 seed froze into the
// catalog, so a corrected price in MODELS reaches already-installed orgs.
// model_catalog_overrides is an admin table (row-level security, 0003): only a
// request of an admin can write it, so this runs on the first admin request
// (the admin catalog tab or any admin's model list) and is marked done only
// after it ran. Best-effort — a failure only means stale prices stay.
let seededPricesReconciled = false
// `overrides` is the db.js model_catalog_overrides map (untyped JS) and is handed back as is
export async function reconcileSeededPrices(req: ModelsReq, overrides: any) {
  if (seededPricesReconciled) return overrides
  // S-01: the cleanup is an admin write behind a GET; it waits for a request whose identity was verified
  if (req.identityUnverified) return overrides
  const ids = staleSeededPriceIds(overrides)
  if (!ids.length) {
    seededPricesReconciled = true
    return overrides
  }
  const admin = req.isAdmin === true || (await isAdmin(req.email, req.token).catch(() => false))
  if (!admin) return overrides
  try {
    await clearModelOverridePrices(req.email, req.token, ids, { admin: true })
    seededPricesReconciled = true
    return await listModelOverrides(req.email, req.token)
  } catch (e) {
    logger.warn('seeded price reconcile failed', { err: e })
    return overrides
  }
}

/** Removes the `gated` curated models (new endpoints not every workspace serves yet) when the workspace's live chat endpoint list lacks them,
 *  so the first offered model, the default for new chats, is always one that is served. A gated model needs positive evidence: an empty, failed or
 *  malformed list drops it too (non-gated models keep the old behaviour: they stay when the list is unknown). */
export async function dropUnservedGated<T extends { id: string }>(list: T[], token: string, listEndpoints: (t: string) => Promise<{ id: string }[]> = listChatEndpoints): Promise<T[]> {
  const gated = new Set(MODELS.filter((m) => m.gated).map((m) => m.id))
  if (!list.some((m) => gated.has(m.id))) return list
  const raw = await listEndpoints(token).catch(() => null)
  const served = Array.isArray(raw) ? raw : []
  const ids = new Set(served.map((s) => s?.id))
  const kept = list.filter((m) => !gated.has(m.id) || ids.has(m.id))
  // preferWhenServed: a gated (newest) model the workspace positively serves goes first, so it is the default for new chats
  return [...kept.filter((m) => gated.has(m.id)), ...kept.filter((m) => !gated.has(m.id))]
}

export async function getUserModels(req: ModelsReq) {
  if (Date.now() - userModelsCache.ts < USER_MODELS_TTL_MS) return userModelsCache.list
  try {
    await ensureReady(req)
    const overrides = await reconcileSeededPrices(req, await listModelOverrides(req.email, req.token))
    setPriceOverrides(overrides) // the cost ledger prices with the same catalog
    const list = await dropUnservedGated(buildUserModels(overrides), req.token)
    userModelsCache = { list, ids: new Set(list.map((m) => m.id)), ts: Date.now() }
  } catch (e) {
    // never fail the picker — keep whatever we last had (or static MODELS)
    userModelsCache = { ...userModelsCache, list: withoutGated(userModelsCache.list as { id: string; gated?: boolean }[]) as CatalogModel[], ts: Date.now() }
    userModelsCache.ids = new Set(userModelsCache.list.map((m) => m.id))
  }
  return userModelsCache.list
}

// Validate a requested model id against the enabled set (falls back to the
// default). Uses the cache populated by getUserModels — call after it, or it
// simply allows only what was last cached (safe: worst case the default).
export function resolveModelId(requested?: unknown) {
  return pickModelId(userModelsCache.list, requested, MODELS[0]!.id)
}

// The requested id when it is still offered, else the app default (the first offered model, or `last`). A chat, an agent or a
// user default that points at a model an admin removed lands here and quietly runs on the default instead of failing.
export function pickModelId(list: { id: string }[], requested: unknown, last: string): string {
  const def = list[0]?.id || last
  if (typeof requested !== 'string' || !requested) return def
  return list.some((m) => m.id === requested) ? requested : def
}

// Forces the next getUserModels() to reload the catalog (after an admin edit).
export function invalidateUserModels() {
  userModelsCache.ts = 0
}
