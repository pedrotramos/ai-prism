// The admin policy of smart routing: app_settings['model_routing'] (v2-scope routing T2, design-routing.md).
//
// { mode: off | shadow | on, tiers: { complex, balanced, fast } } with each tier an enabled CHAT model id. The router (T3) and the
// turn wiring (T4) read it; this module is the pure part: normalize what is stored, validate what an admin sends, and the views
// the routes share. Same shape as server/domains/artifacts/sharingPolicy.ts: every read is normalized, so a bad stored value can never turn routing on.
import { deriveModality } from '../../serving.ts'

export type Tier = 'complex' | 'balanced' | 'fast'
export type RouterReasoning = 'none' | 'low' | 'medium' | 'high'
export type RoutingMode = 'off' | 'shadow' | 'on'
export interface ModelRoutingPolicy {
  mode: RoutingMode
  tiers: Record<Tier, string | null>
}
export type RoutingPatchError = 'invalid_mode' | 'unknown_model' | 'image_model' | 'tiers_incomplete'

export const MODEL_ROUTING_KEY = 'model_routing'
export const TIERS: readonly Tier[] = Object.freeze(['complex', 'balanced', 'fast'] as Tier[])
const MODES: readonly string[] = ['off', 'shadow', 'on']

// shadow: the router is measured, never applied (the picker offers Auto only in `on`)
export const DEFAULT_ROUTING_POLICY: Readonly<ModelRoutingPolicy> = Object.freeze({
  mode: 'shadow',
  tiers: Object.freeze({ complex: null, balanced: null, fast: null }) as Record<Tier, string | null>,
})

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const freshDefault = (): ModelRoutingPolicy => ({ mode: 'shadow', tiers: { complex: null, balanced: null, fast: null } })
const complete = (t: Record<Tier, string | null>) => TIERS.every((k) => !!t[k])

/** The stored value read as a complete policy. A missing or malformed value is the default; `on` without all three tiers is shadow. */
export function normalizeRoutingPolicy(raw: unknown): ModelRoutingPolicy {
  const out = freshDefault()
  if (!isObj(raw)) return out
  if (typeof raw.mode === 'string' && MODES.includes(raw.mode)) out.mode = raw.mode as RoutingMode
  if (isObj(raw.tiers)) {
    for (const k of TIERS) {
      const v = raw.tiers[k]
      if (typeof v === 'string' && v) out.tiers[k] = v
    }
  }
  if (out.mode === 'on' && !complete(out.tiers)) out.mode = 'shadow'
  return out
}

/**
 * What an admin sends, checked against the enabled chat model ids. `on` needs all three tiers; the same id may fill several.
 * The models are checked before completeness, so the first error names the real mistake.
 */
export function validateRoutingPatch(body: unknown, enabledChatIds: Set<string>): { policy: ModelRoutingPolicy } | { error: RoutingPatchError } {
  if (!isObj(body) || typeof body.mode !== 'string' || !MODES.includes(body.mode)) return { error: 'invalid_mode' }
  const mode = body.mode as RoutingMode
  const given = body.tiers
  if (given !== undefined && given !== null && !isObj(given)) return { error: 'unknown_model' }
  const tiers = freshDefault().tiers
  for (const k of TIERS) {
    const v = isObj(given) ? given[k] : undefined
    if (v === undefined || v === null) continue
    if (typeof v !== 'string' || !v) return { error: 'unknown_model' }
    if (!enabledChatIds.has(v)) return { error: deriveModality(v) === 'image' ? 'image_model' : 'unknown_model' }
    tiers[k] = v
  }
  if (mode === 'on' && !complete(tiers)) return { error: 'tiers_incomplete' }
  return { policy: { mode, tiers } }
}

/** The mode the turn path acts on: env MODEL_ROUTER=off is the kill-switch; anything else lets the admin setting decide. */
export function effectiveMode(policy: ModelRoutingPolicy, env: Record<string, string | undefined> = process.env): RoutingMode {
  return env.MODEL_ROUTER === 'off' ? 'off' : policy.mode
}

// ---- the views the routes share ----
interface CatalogEntry {
  id: string
  label?: string
  vision?: boolean
}

/** `{ id, label }` for each tier whose model is still enabled, null otherwise. */
export function resolveTiers(policy: ModelRoutingPolicy, enabled: readonly CatalogEntry[]): Record<Tier, { id: string; label: string } | null> {
  const out = { complex: null, balanced: null, fast: null } as Record<Tier, { id: string; label: string } | null>
  for (const k of TIERS) {
    const m = policy.tiers[k] ? enabled.find((e) => e.id === policy.tiers[k]) : undefined
    if (m) out[k] = { id: m.id, label: m.label || m.id }
  }
  return out
}

/** The admin tab's per-tier warning: `no_vision` is informational (the vision floor routes images up). */
export function tierStatuses(policy: ModelRoutingPolicy, enabled: readonly CatalogEntry[]): Record<Tier, 'ok' | 'unset' | 'disabled' | 'no_vision'> {
  const out = {} as Record<Tier, 'ok' | 'unset' | 'disabled' | 'no_vision'>
  for (const k of TIERS) {
    const id = policy.tiers[k]
    const m = id ? enabled.find((e) => e.id === id) : undefined
    out[k] = !id ? 'unset' : !m ? 'disabled' : m.vision === false ? 'no_vision' : 'ok'
  }
  return out
}

/** Auto is offered only when routing is effectively `on` and all three tiers resolve to enabled models. */
export function routingAvailable(policy: ModelRoutingPolicy, enabled: readonly CatalogEntry[], env: Record<string, string | undefined> = process.env): boolean {
  if (effectiveMode(policy, env) !== 'on') return false
  const t = resolveTiers(policy, enabled)
  return TIERS.every((k) => t[k] !== null)
}
