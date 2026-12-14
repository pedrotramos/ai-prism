// Smart Routing, client side (v2-scope routing T5; design-routing.md "Interfaces").
//
// The sentinel model id `auto` opts a chat into the router (OpenJev picks the model and the reasoning level per message). The
// server offers it only when GET /api/models answers `routing.available`; a concrete model is never routed. These helpers are the
// pure part: reading the catalog's `routing`, deciding which model id a turn really sends, reading the per-answer disclosure
// (`model_route`, the owner only) and the admin PUT. Tests: modelRouting.test.ts.

import { AUTO_MODEL, defaultChatModelId } from '../../../shared/defaultModel.ts'
export { AUTO_MODEL }
export const TIER_ORDER = ['complex', 'balanced', 'fast'] as const
export type Tier = (typeof TIER_ORDER)[number]
export type TierModel = { id: string; label: string } | null
export interface RoutingInfo {
  available: boolean
  tiers: Record<Tier, TierModel>
}
export const NO_ROUTING: RoutingInfo = Object.freeze({ available: false, tiers: Object.freeze({ complex: null, balanced: null, fast: null }) }) as RoutingInfo

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `routing` of GET /api/models, tolerant: only an explicit `available: true` turns Auto on, a malformed tier is dropped. */
export function parseRouting(raw: unknown): RoutingInfo {
  if (!isObj(raw) || raw.available !== true) return NO_ROUTING
  const tiers = { complex: null, balanced: null, fast: null } as Record<Tier, TierModel>
  const given = isObj(raw.tiers) ? raw.tiers : {}
  for (const k of TIER_ORDER) {
    const v = given[k]
    if (isObj(v) && typeof v.id === 'string' && v.id) tiers[k] = { id: v.id, label: typeof v.label === 'string' && v.label ? v.label : v.id }
  }
  return { available: true, tiers }
}

export const isAuto = (id: string | null | undefined): boolean => id === AUTO_MODEL

/**
 * The model id a chat sends and the picker shows. `auto` survives only while routing is available (an admin can turn it off while
 * a chat still holds Auto: that chat falls back to the catalog default instead of sending a sentinel the server may not honour);
 * a missing id or one that left the catalog resolves to the shared default (shared/defaultModel.ts): Auto while routing is available.
 */
export function resolveChatModel(model: string | null | undefined, routing: RoutingInfo, models: { id: string }[]): string | undefined {
  if (isAuto(model)) return defaultChatModelId(models, routing.available)
  if (model && models.some((m) => m.id === model)) return model
  return defaultChatModelId(models, routing.available) // missing or removed: the shared default (Auto while routing is available)
}

// ---- the per-answer disclosure ----
interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
}
export interface RouteChip {
  tier: string
  model: string
  /** the level the router asked for, null when it sent none (the model's own default) */
  effort: string | null
  usage: Usage | null
  endpoint: string | null
}

/**
 * What the "Auto → model · level" chip shows. Only an APPLIED record with a decision counts: a shadow record never changed the
 * answer, and `model_route` is null for everyone but the owner (a live-share viewer sees the plain model chip).
 */
export function routeChipOf(msg: { model_route?: unknown } | null | undefined): RouteChip | null {
  const rec = msg?.model_route
  if (!isObj(rec) || rec.applied !== true || !isObj(rec.decision)) return null
  const d = rec.decision
  if (typeof d.model !== 'string' || !d.model) return null
  const router = isObj(rec.router) ? rec.router : {}
  const usage = isObj(rec.usage) ? (rec.usage as Usage) : null
  return {
    tier: typeof d.tier === 'string' ? d.tier : '',
    model: d.model,
    effort: typeof d.reasoningEffort === 'string' && d.reasoningEffort ? d.reasoningEffort : null,
    usage,
    endpoint: typeof router.endpoint === 'string' ? router.endpoint : null,
  }
}

/** The effort level worth showing on the chip: only low|medium|high. `none`, absent or anything unknown shows no segment. */
export function routeChipLevel(effort: string | null | undefined): 'low' | 'medium' | 'high' | null {
  return effort === 'low' || effort === 'medium' || effort === 'high' ? effort : null
}

/** The SSE frame `model_route` (sent before the first token) as a patch of the streaming message. */
export function routeEventPatch(ev: { type?: string; model: string; tier: string; reasoning?: string | null }) {
  return {
    model: ev.model,
    model_route: { v: 1, applied: true, decision: { tier: ev.tier, model: ev.model, reasoningEffort: ev.reasoning || null }, router: {}, usage: null },
  }
}

// ---- admin ----
export interface RoutingPatch {
  mode: 'off' | 'shadow' | 'on'
  tiers: Record<Tier, string | null>
}
export type PutRoutingResult = { ok: true } | { ok: false; status: number; code: string | undefined }

/** PUT /api/admin/model-routing. Never throws: a refusal carries its status and `code` (api.ts putJSON drops the code). */
export async function putRouting(body: RoutingPatch): Promise<PutRoutingResult> {
  try {
    const r = await fetch('/api/admin/model-routing', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (r.ok) return { ok: true }
    const j = (await r.json().catch(() => ({}))) as { code?: string }
    return { ok: false, status: r.status, code: typeof j.code === 'string' ? j.code : undefined }
  } catch {
    return { ok: false, status: 0, code: undefined }
  }
}

const KNOWN_ERRORS = ['catalog_unavailable', 'invalid_mode', 'unknown_model', 'image_model', 'tiers_incomplete']
/** The i18n key of the message for a refused PUT. */
export function routingErrorKey(r: { ok?: boolean; status: number; code?: string | undefined }): string {
  return r.code && KNOWN_ERRORS.includes(r.code) ? `models.routing.error.${r.code}` : 'models.routing.error.generic'
}
