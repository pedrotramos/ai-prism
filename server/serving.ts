// Discovery of AI Gateway serving endpoints + merge with the curated static
// catalog and the admin overrides. Three layers:
//   1. LIVE endpoints from GET /api/2.0/serving-endpoints (task=llm/v1/chat)
//   2. CURATED defaults from MODELS in llm.js (rich flags: noTemperature, maxOut,
//      vision, streamUsage, promptCache — sondados ao vivo, ver memória)
//   3. ADMIN overrides from model_catalog_overrides (enabled + display name/blurb)
// so a brand-new endpoint served in the gateway shows up on the admin's Models
// tab automatically (with a derived label), the admin flips it on and names it,
// and only enabled endpoints reach regular users via GET /api/models.
import { MODELS, deriveMaxOut, DEFAULT_IMAGE_MODEL } from './llm.ts'

// Image-generation endpoints are served through the SAME task=llm/v1/chat as
// chat models (sondado ao vivo), so discovery can't tell them apart by task —
// only by name. Everything matching this is classified modality:'image' and
// kept out of the chat picker (and into the image picker). Curated entries in
// MODELS carry an explicit `modality` that always wins over this heuristic.
const IMAGE_NAME_RE = /-image\b|imagen|dall-?e|flux|stable-?diffusion|nano-banana/i
type Modality = 'chat' | 'image'

/** One row of model_catalog_overrides as the routes hand it over (admin edits). */
interface ModelOverride {
  endpointId: string
  enabled?: boolean
  displayName?: string | null
  blurb?: string | null
  priceIn?: number | null
  priceOut?: number | null
  sortOrder?: number | null
  removed?: boolean
  [extra: string]: unknown
}
type ModelOverrides = Record<string, ModelOverride>
/** What price lookups read from an override row (tool-price rows carry no endpointId). */
export type PriceOverrides = Record<string, Partial<ModelOverride>>

export function deriveModality(id?: string | null): Modality {
  return IMAGE_NAME_RE.test(id || '') ? 'image' : 'chat'
}

function host() {
  let h = process.env.DATABRICKS_HOST || ''
  if (h && !h.startsWith('http')) h = `https://${h}`
  return h
}

const LIST_TTL_MS = 5 * 60 * 1000

// the slice of GET /api/2.0/serving-endpoints this module reads
interface ServingEndpoint {
  name: string
  task?: string
  config?: {
    served_entities?: { foundation_model?: { task?: string } }[]
    served_models?: { foundation_model?: { task?: string } }[]
  }
}
const listCache = new Map<string, { ts: number; endpoints: { id: string }[] }>() // host -> { ts, endpoints }

// GET the live chat serving endpoints. Best-effort: on any failure returns []
// and the caller falls back to the curated MODELS list (graceful degradation,
// same pattern the rest of the app uses).
export async function listChatEndpoints(token?: string | null): Promise<{ id: string }[]> {
  const h = host()
  const cached = listCache.get(h)
  if (cached && Date.now() - cached.ts < LIST_TTL_MS) return cached.endpoints
  try {
    const res = await fetch(`${h}/api/2.0/serving-endpoints`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (!res.ok) return []
    const d = (await res.json()) as { endpoints?: ServingEndpoint[] }
    const endpoints: { id: string }[] = []
    for (const ep of d.endpoints || []) {
      // keep only chat-completions endpoints. The task lives on the endpoint or
      // (older shape) on the served entity's foundation-model metadata.
      const task =
        ep.task ||
        ep.config?.served_entities?.[0]?.foundation_model?.task ||
        ep.config?.served_models?.[0]?.foundation_model?.task ||
        ''
      if (task && !String(task).includes('llm/v1/chat')) continue
      // when task is absent we can't be sure; include it — the admin decides.
      endpoints.push({ id: ep.name })
    }
    listCache.set(h, { ts: Date.now(), endpoints })
    return endpoints
  } catch {
    return []
  }
}

// ---- AI Gateway list rates (best-effort) ------------------------------------
// GET /api/ai-gateway/v2/endpoint-rates:batchGet is an undocumented route: USD
// and DBU per 1M tokens for system.ai models. Never required: any failure
// yields no rates and manual / curated prices keep working. Cache prices
// (CACHE_READ / CACHE_CREATION) are ignored: the catalog has no field for them.
const RATES_TTL_MS = 60 * 60 * 1000
const RATES_CHUNK = 50
const RATES_TIMEOUT_MS = 8000
export type ListRate = { in: number; out: number }
export type ListRatesStatus = 'ok' | 'denied' | 'unavailable'
const ratesCache = new Map<string, { ts: number; rate: ListRate }>() // `${host}|${id}` -> rate
const rateKey = (id: string) => `${host()}|${id}`

export function resetListRatesCache() {
  ratesCache.clear()
}

/** databricks-X -> system.ai.X. Custom endpoints and image models have no list rate (stay manual). */
export function listRateServiceName(id?: string | null): string | null {
  if (!id || !id.startsWith('databricks-') || id.length === 'databricks-'.length) return null
  if (deriveModality(id) === 'image') return null
  return `system.ai.${id.slice('databricks-'.length)}`
}

/** The last fetched gateway rate for an endpoint (suggestion display only; never used for pricing). */
export function cachedListRate(id: string): ListRate | null {
  const c = ratesCache.get(rateKey(id))
  return c && Date.now() - c.ts < RATES_TTL_MS ? c.rate : null
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

interface RatesOpts {
  tokens?: (string | null | undefined)[]
  fetchImpl?: typeof fetch
  now?: () => number
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Strict parse of a 200 body (D78). Returns the USD input/output rate per requested service name,
 * or null when the body is NOT the documented shape (the caller then treats the whole fetch as a failure).
 * Well-formed: an object whose `model_service_rates` is absent (every name unknown) or an array of
 * { model_service: string, costs: [{ unit: string, token_costs: [{ token_type: string, cost: finite >= 0 }] }] },
 * each entry carrying a USD block with INPUT and OUTPUT. Entries for names we did not ask about are ignored.
 */
function parseRatesBody(body: unknown, wanted: Map<string, string>): Record<string, ListRate> | null {
  if (!isObj(body)) return null
  const list = body.model_service_rates
  if (list === undefined) return {}
  if (!Array.isArray(list)) return null
  const out: Record<string, ListRate> = {}
  for (const e of list) {
    if (!isObj(e) || typeof e.model_service !== 'string' || !Array.isArray(e.costs)) return null
    let usd: Record<string, number> | null = null
    for (const c of e.costs) {
      if (!isObj(c) || typeof c.unit !== 'string' || !Array.isArray(c.token_costs)) return null
      const byType: Record<string, number> = {}
      for (const t of c.token_costs) {
        if (!isObj(t) || typeof t.token_type !== 'string' || typeof t.cost !== 'number' || !Number.isFinite(t.cost) || t.cost < 0) return null
        byType[t.token_type] = t.cost
      }
      if (c.unit === 'USD') usd = byType
    }
    const pin = usd?.TOKEN_TYPE_INPUT
    const pout = usd?.TOKEN_TYPE_OUTPUT
    if (pin === undefined || pout === undefined) return null
    const id = wanted.get(e.model_service)
    if (id) out[id] = { in: round6(pin), out: round6(pout) }
  }
  return out
}

export async function fetchListRatesDetailed(
  ids: string[],
  opts: RatesOpts = {}
): Promise<{ rates: Record<string, ListRate>; status: ListRatesStatus }> {
  const now = opts.now || Date.now
  const doFetch = opts.fetchImpl || fetch
  const tokens = (opts.tokens || []).filter((t): t is string => !!t)
  const rates: Record<string, ListRate> = {}
  const byName = new Map<string, string>() // system.ai.X -> endpoint id
  for (const id of new Set(ids)) {
    const name = listRateServiceName(id)
    if (!name) continue
    const c = ratesCache.get(rateKey(id))
    if (c && now() - c.ts < RATES_TTL_MS) rates[id] = c.rate
    else byName.set(name, id)
  }
  const pending = [...byName.keys()]
  if (!pending.length) return { rates, status: 'ok' }
  // all-or-nothing across cache hits too: one model we cannot price in this fetch discards the cached ones
  if (!tokens.length) return { rates: {}, status: 'unavailable' }
  // All-or-nothing: if ANY chunk fails the whole lookup yields {} and nothing is cached,
  // so a partial batch never reaches the admin as if it were complete.
  const fresh: Record<string, ListRate> = {}
  let denied = false
  for (let i = 0; i < pending.length; i += RATES_CHUNK) {
    const chunk = pending.slice(i, i + RATES_CHUNK)
    const qs = chunk.map((n) => `databricks_hosted_model_services=${encodeURIComponent(n)}`).join('&')
    let ok = false
    for (const token of tokens) {
      try {
        const res = await doFetch(`${host()}/api/ai-gateway/v2/endpoint-rates:batchGet?${qs}`, {
          headers: { authorization: `Bearer ${token}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(RATES_TIMEOUT_MS),
        })
        if (res.status === 401 || res.status === 403) {
          denied = true
          continue
        }
        if (!res.ok) {
          denied = false
          break
        }
        const parsed = parseRatesBody(await res.json(), byName)
        if (!parsed) {
          denied = false
          break // schema-invalid 200: a failure, never a partial success
        }
        Object.assign(fresh, parsed)
        ok = true
        denied = false
        break
      } catch {
        denied = false
        break
      }
    }
    if (!ok) return { rates: {}, status: denied ? 'denied' : 'unavailable' }
  }
  for (const [id, rate] of Object.entries(fresh)) ratesCache.set(rateKey(id), { ts: now(), rate })
  return { rates: { ...rates, ...fresh }, status: 'ok' }
}

/** Best-effort list rates keyed by endpoint id; {} on any failure. */
export async function fetchListRates(ids: string[], opts: RatesOpts = {}): Promise<Record<string, ListRate>> {
  return (await fetchListRatesDetailed(ids, opts)).rates
}

const FAMILY_PROVIDER: [RegExp, string][] = [
  [/gpt-oss/, 'OpenAI (OSS)'],
  [/gpt/, 'OpenAI'],
  [/claude/, 'Anthropic'],
  [/gemini/, 'Google'],
  [/kimi/, 'Moonshot AI'],
  [/llama/, 'Meta'],
  [/qwen/, 'Alibaba'],
  [/glm/, 'Zhipu AI'],
]

export function deriveProvider(id?: string | null): string {
  const s = (id || '').toLowerCase()
  for (const [re, provider] of FAMILY_PROVIDER) if (re.test(s)) return provider
  return 'Outros'
}

// Family price book (USD per 1M tokens, [in, out]) — a scalable default so a
// brand-new endpoint of a KNOWN family inherits a sane list price automatically,
// with NO admin action. Order matters (first match wins): most specific tier
// first. An admin override always wins over this, and an unknown family falls
// through to null → shown as "não precificado", never NaN. Keep tiers coarse:
// the goal is "roughly right without manual entry", not per-SKU precision (that's
// the override's job). Na dúvida, a faixa ERRA PARA CIMA: um fallback barato
// demais faria o custo estimado (e qualquer alerta de gasto) subestimar o gasto real. Faixas
// conferidas com os preços de lista de nov/2026 (topo de cada tier).
const FAMILY_PRICE_BOOK: [RegExp, [number, number]][] = [
  [/claude.*opus/, [5, 25]],
  [/claude.*sonnet/, [3, 15]],
  [/claude.*haiku/, [1, 5]],
  [/claude.*fable/, [10, 50]],
  [/claude/, [3, 15]], // unknown Claude tier → assume Sonnet-class
  [/gpt.*astra/, [10, 50]],
  [/gpt.*sol/, [4, 20]],
  [/gpt.*terra/, [2, 12]],
  [/gpt.*luna/, [0.2, 1.2]],
  [/gpt.*mini/, [0.25, 2]],
  [/gpt.*nano/, [0.1, 0.4]],
  [/gpt-oss/, [0.3, 1.0]],
  [/gpt/, [2, 12]], // frontier GPT default
  [/gemini.*argon/, [4, 20]],
  [/gemini.*flash/, [1.5, 7.5]],
  [/gemini/, [4, 20]], // Gemini Pro/Argon-class default
  [/kimi/, [3, 15]],
  [/llama/, [0.5, 1.5]],
  [/qwen/, [0.4, 2.2]],
  [/glm.*flash/, [0.15, 0.5]],
  [/glm/, [1.4, 4.4]],
]

// Resolves [priceIn, priceOut] for an endpoint from its name. Returns null when
// no family matches — the caller then leaves pricing undefined (honest "não
// precificado") rather than inventing a number.
export function derivePrice(id?: string | null): [number, number] | null {
  const s = (id || '').toLowerCase()
  for (const [re, price] of FAMILY_PRICE_BOOK) if (re.test(s)) return price
  return null
}

const FAMILY_LABEL: Record<string, string> = { gpt: 'GPT', claude: 'Claude', gemini: 'Gemini', kimi: 'Kimi', llama: 'Llama', qwen: 'Qwen', glm: 'GLM' }

// databricks-gpt-5-6-terra -> "GPT 5.6 Terra". Strips the databricks- prefix,
// maps the family token to its display form, joins adjacent numbers with a dot
// (5-6 -> 5.6), Title-Cases the rest. Conservative — the admin can always edit.
export function deriveLabel(id?: string | null): string {
  let s = (typeof id === 'string' ? id : '').replace(/^databricks-/, '')
  const tokens = s.split('-').filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    const key = t.toLowerCase()
    const fam = Object.hasOwn(FAMILY_LABEL, key) ? FAMILY_LABEL[key] : undefined
    if (fam) {
      out.push(fam)
      continue
    }
    // fold a run of pure-number tokens into a dotted version (5-6 -> 5.6)
    if (/^\d+$/.test(t)) {
      const nums = [t]
      while (i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1]!)) {
        nums.push(tokens[++i]!)
      }
      out.push(nums.join('.'))
      continue
    }
    out.push(t.charAt(0).toUpperCase() + t.slice(1))
  }
  return out.join(' ') || (typeof id === 'string' ? id : '')
}

// The static MODELS list keyed by id, for the curated-flag layer.
// Null prototype: an id like `constructor` or `__proto__` is a plain missing key, never an inherited member.
const CURATED: Record<string, (typeof MODELS)[number]> = Object.assign(Object.create(null), Object.fromEntries(MODELS.map((m) => [m.id, m])))

// Every [in, out] pair a curated model has ever shipped with (git history of
// MODELS). Up to 1.3.0 the seed copied the curated price INTO the admin
// override, which froze it: a later fix to MODELS never reached an installed
// org. An override still equal to one of these pairs was written by the seed,
// not typed by an admin, so it is safe to clear (→ follow the curated price).
// Append the outgoing pair here whenever a curated price changes.
const SEEDED_PRICE_HISTORY: Record<string, number[][]> = {
  'databricks-claude-fable-5': [[1, 5], [10, 50]],
  'databricks-claude-haiku-4-5': [[0.8, 4], [1, 5]],
  'databricks-claude-opus-5': [[5, 25]],
  'databricks-claude-sonnet-5': [[2, 10], [3, 15]],
  'databricks-gemini-3-6-flash': [[1.875, 9.375]],
  'databricks-glm-5-2': [[0.6, 2], [1.4, 4.4]],
  'databricks-gpt-5-6-luna': [[1, 6]],
  'databricks-gpt-5-6-sol': [[5, 30]],
  'databricks-gpt-5-6-terra': [[1.25, 10], [2.5, 15]],
  'databricks-kimi-k3': [[0.5, 2.5]],
  'databricks-llama-4-maverick': [[0.5, 1.5]],
  'databricks-qwen35-122b-a10b': [[0.22, 2.2], [0.4, 1.2]],
}

// Ids of curated models whose override price is a seed leftover (see
// SEEDED_PRICE_HISTORY) or equals today's curated price — either way the admin
// never customized it, so clearing it changes nothing but lets future curated
// updates flow. Non-curated endpoints are never touched: their price only
// exists in the override.
export function staleSeededPriceIds(overrides?: ModelOverrides | null): string[] {
  const same = (a: unknown, b: unknown) => a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-9
  const ids: string[] = []
  for (const o of Object.values(overrides || {})) {
    const cur = CURATED[o.endpointId]
    if (!cur || o.priceIn == null || o.priceOut == null) continue
    const known = [...(SEEDED_PRICE_HISTORY[o.endpointId] || []), [cur.in, cur.out]]
    if (known.some(([i, out]) => same(o.priceIn, i) && same(o.priceOut, out))) ids.push(o.endpointId)
  }
  return ids
}

// Curated chat models flagged as defaults (`defaultOn !== false`) that the org's
// catalog doesn't have yet — the admin tab offers them as one-click
// "recomendados". Matters for orgs seeded before a new generation landed: the
// seed only runs on an empty table, so new defaults never arrive on their own.
export function recommendedModelIds(overrides?: ModelOverrides | null): string[] {
  return MODELS.filter((m) => m.defaultOn !== false && !m.modality && !overrides?.[m.id]).map((m) => m.id)
}

// Builds the ADMIN view: every live endpoint (discovered) unioned with any
// endpoint that has an override or a curated entry, each annotated with:
//   discovered, curated, enabled, displayName (override ?? curated ?? derived),
//   blurb, provider. The admin tab renders this list with a toggle + editable
//   name/blurb.
// Fixed-cost tool prices ('tool:web_search', 'tool:web_search:<provider>',
// ADR-0008) reuse the model-override table; they are never models (W2-11b).
const isToolPriceRow = (id: unknown) => String(id).startsWith('tool:')

function modelOverrides(overrides?: ModelOverrides | null): ModelOverrides {
  const out: ModelOverrides = Object.create(null)
  for (const [id, o] of Object.entries(overrides || {})) if (!isToolPriceRow(id)) out[id] = o
  return out
}

export function buildAdminCatalog(discovered: { id: string }[], rawOverrides?: ModelOverrides | null) {
  const overrides = modelOverrides(rawOverrides)
  const ids = new Set<string>()
  for (const e of discovered) if (!isToolPriceRow(e.id)) ids.add(e.id)
  for (const id of Object.keys(overrides)) ids.add(id)
  for (const id of Object.keys(CURATED)) ids.add(id)
  const discoveredIds = new Set(discovered.map((e) => e.id))
  const list = []
  for (const id of ids) {
    const ov = overrides?.[id]
    const cur = CURATED[id]
    // Pre-filled prices are for CURATED models ONLY. A non-curated endpoint must
    // NEVER arrive with a guessed price — the admin is required to enter in/out
    // costs before enabling it (the "Add model" gate keys off inferredPrice
    // being null). The family price book is NOT used as a placeholder here, on
    // purpose: it would silently pre-fill non-curated endpoints.
    const inferredIn = cur?.in ?? null
    const inferredOut = cur?.out ?? null
    list.push({
      id,
      discovered: discoveredIds.has(id),
      curated: !!cur,
      enabled: ov ? ov.enabled : false,
      displayName: (ov?.displayName || cur?.label || deriveLabel(id)),
      blurb: ov?.blurb ?? cur?.blurb ?? '',
      provider: cur?.provider || deriveProvider(id),
      // curated modality wins; otherwise infer from the endpoint name so a
      // newly-discovered image endpoint lands in the right bucket automatically.
      modality: cur?.modality || deriveModality(id),
      // pricing: the admin's explicit override (or null if unset) + the inferred
      // default the UI shows as a placeholder (CURATED only) + whether the
      // effective price came from an override / the curated list / nothing.
      // Non-curated endpoints have no inferred price on purpose (admin must set).
      priceIn: ov?.priceIn ?? null,
      priceOut: ov?.priceOut ?? null,
      inferredPriceIn: inferredIn ?? null,
      inferredPriceOut: inferredOut ?? null,
      priceSource:
        ov?.priceIn != null || ov?.priceOut != null
          ? 'override'
          : cur?.in != null
            ? 'curated'
            : 'none',
      sortOrder: ov?.sortOrder ?? null,
      // hidden by an admin ("Remove"): the tab lists it apart and the Add picker skips it
      removed: !!ov?.removed,
    })
  }
  // enabled first, then by sortOrder, then label
  list.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    const so = (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9)
    if (so) return so
    return a.displayName.localeCompare(b.displayName)
  })
  return list
}

// Builds the USER-facing model list for GET /api/models: only endpoints the
// admin enabled, in override sort order, carrying the curated flags the chat
// body needs (noTemperature/streamUsage/maxOut/tools/vision/promptCache) merged
// with the admin's display name + blurb. If NO overrides exist yet (fresh
// install, admin never opened the tab), falls back to the full curated MODELS
// so the picker is never empty.
// The [in, out] list price (USD per 1M tokens) for ANY endpoint — enabled or
// not, chat or internal (embeddings, image, the title/intent model): admin
// override > curated list > family price book > null ("não precificado").
// Single source for the picker's estimate AND the server-side cost ledger.
// Internal endpoints that never appear in a picker but still cost money.
// Without an entry the embedding model would fall into the /qwen/ chat tier.
const INTERNAL_PRICES: Record<string, { in: number; out: number }> = Object.assign(Object.create(null), {
  'databricks-qwen3-embedding-0-6b': { in: 0.02, out: 0 },
  // OpenJev (Qwen3.5 4B, System One) intent router: 0.6 DBU per 1M input tokens x US$ 0.07/DBU
  // (TYPESAFE_MODEL_SERVING list price), output free. Never a chat model, so never in the picker.
  'system.ai.openjev-qwen35-4b': { in: 0.042, out: 0 },
  'databricks-openjev-qwen35-4b': { in: 0.042, out: 0 },
})

export function resolvePrice(id: string, overrides?: PriceOverrides | null): { in: number; out: number } | null {
  const o = overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined
  const cur: { in?: number; out?: number } = CURATED[id] || INTERNAL_PRICES[id] || {}
  const fam: (number | undefined)[] = derivePrice(id) || [undefined, undefined]
  // Gateway list rates are SUGGESTIONS only: never read here, so every instance prices
  // the ledger identically. They reach the ledger only when an admin applies one (a persisted override).
  const pin = o?.priceIn ?? cur.in ?? fam[0]
  const pout = o?.priceOut ?? cur.out ?? fam[1]
  return Number.isFinite(pin) && Number.isFinite(pout) ? { in: pin as number, out: pout as number } : null
}

function mapOverrideToModel(o: ModelOverride) {
  const cur: Partial<NonNullable<(typeof CURATED)[string]>> = CURATED[o.endpointId] || {}
  const fam: (number | undefined)[] = derivePrice(o.endpointId) || [undefined, undefined]
  // price resolution: admin override > curated list > family price book > undefined
  const priceIn = o.priceIn ?? cur.in ?? fam[0]
  const priceOut = o.priceOut ?? cur.out ?? fam[1]
  return {
    // curated flags first (safe defaults for uncurated endpoints), then the
    // admin's display fields on top
    id: o.endpointId,
    provider: cur.provider || deriveProvider(o.endpointId),
    in: priceIn,
    out: priceOut,
    vision: cur.vision ?? false,
    streamUsage: cur.streamUsage ?? false,
    noTemperature: cur.noTemperature ?? true, // conservative: never causes a 400
    tools: cur.tools ?? true,
    // uncurated endpoints reach for their family's output ceiling (deriveMaxOut)
    // instead of a flat floor; the runtime clamp (postChat/learnedMaxOut) lowers
    // it automatically if this specific endpoint's real ceiling is smaller.
    maxOut: cur.maxOut ?? deriveMaxOut(o.endpointId),
    promptCache: cur.promptCache ?? false,
    // W3-7: present only for models probed to accept a reasoning effort
    ...(cur.reasoning ? { reasoning: cur.reasoning } : {}),
    modality: cur.modality || deriveModality(o.endpointId),
    label: o.displayName || cur.label || deriveLabel(o.endpointId),
    blurb: o.blurb || cur.blurb || '',
  }
}

// Enabled models of a given modality, in override sort order. Falls back to the
// curated MODELS of that modality when the admin never opened the tab (fresh
// install) so neither picker is ever empty. Chat and image are strictly
// separated: an image endpoint never surfaces in the chat picker and vice-versa.
function buildEnabledByModality(rawOverrides: ModelOverrides | null | undefined, modality: Modality) {
  const overrides = modelOverrides(rawOverrides)
  // the fresh-install fallback mirrors the seed: curated defaults only, never
  // the previous generation kept around as `defaultOn:false`
  const curatedAll = MODELS.filter((m) => (m.modality || 'chat') === modality && m.defaultOn !== false)
  // Fallback when nothing is enabled: a removed id is NEVER offered. Curated defaults first, then the rest of the curated
  // list of this modality (previous generation); if an admin removed all of those too the list is empty (the remove route
  // refuses to take the last chat model, so this only happens if the catalog was emptied outside it).
  const isKept = (m: (typeof MODELS)[number]) => !overrides[m.id]?.removed
  const curatedKept = curatedAll.filter(isKept)
  const curatedOfModality = curatedKept.length ? curatedKept : MODELS.filter((m) => (m.modality || 'chat') === modality && isKept(m))
  const hasAny = overrides && Object.keys(overrides).length > 0
  if (!hasAny) return curatedOfModality
  const ofModality = Object.values(overrides)
    .filter((o) => !o.removed)
    .map((o) => ({ o, m: mapOverrideToModel(o) }))
    .filter(({ m }) => (m.modality || 'chat') === modality)
  const enabled = ofModality.filter(({ o }) => o.enabled).map(({ m }) => m)
  // An admin who disabled EVERY image model turned image generation off: no curated fallback for image.
  // (Chat never strands; image overrides that were never touched also keep the curated defaults.)
  if (!enabled.length) return modality === 'image' && ofModality.length > 0 ? [] : curatedOfModality
  enabled.sort((a, b) => {
    const ao = overrides[a.id]?.sortOrder ?? 1e9
    const bo = overrides[b.id]?.sortOrder ?? 1e9
    return ao - bo
  })
  return enabled
}

export function buildUserModels(overrides?: ModelOverrides | null) {
  return buildEnabledByModality(overrides, 'chat')
}

// The image-generation models the user can pick from (Settings → image model).
export function buildUserImageModels(overrides?: ModelOverrides | null) {
  if (!imageGenerationEnabled()) return []
  return buildEnabledByModality(overrides, 'image')
}

// Kill switch: IMAGE_GENERATION=off (exact literal) offers no image tool and lists no image model.
export function imageGenerationEnabled(): boolean {
  return process.env.IMAGE_GENERATION !== 'off'
}

/** The longest `imageModel` a request may carry; anything else is treated as absent. */
export const MAX_IMAGE_MODEL_PARAM = 200

/** Route boundary: the per-turn `imageModel` is a non-empty string up to the cap, else it is absent. */
export function cleanImageModelParam(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_IMAGE_MODEL_PARAM ? v : undefined
}

/**
 * A model name that is safe inside a persisted answer (it is rendered as Markdown in shared chats, exports and the
 * studio). Whitelist: letters, digits, spaces, hyphen, plus, and a dot between digits ("5.6"). Everything else
 * (newlines, brackets, backticks, colons, slashes, `www.` dots, control and bidi characters) becomes a space, then
 * whitespace collapses and the result is capped.
 */
export function safeModelName(raw: unknown, max = 60): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw
    .normalize('NFKC')
    // allowed: letters, digits, space, +, -, and a dot only between two digits; every other character becomes a space
    .replace(/(?<!\d)\.|\.(?!\d)|[^\p{L}\p{N} +.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > max ? cleaned.slice(0, max).trim() : cleaned
}

/** Is `id` a model the catalog knows (curated, or an admin override row)? Only those may be named in a notice. */
export function isKnownModelId(id: string, overrides?: ModelOverrides | null): boolean {
  return Object.hasOwn(CURATED, id) || (!!overrides && Object.hasOwn(overrides, id))
}

/** How a known model is shown to the user: the admin's display name, else the curated label, else one derived from the id (sanitized). */
export function imageModelDisplayName(id: string, overrides?: ModelOverrides | null): string {
  const ov = overrides && Object.hasOwn(overrides, id) ? (overrides as Record<string, { displayName?: string | null }>)[id] : undefined
  const cur = Object.hasOwn(CURATED, id) ? CURATED[id] : undefined
  return safeModelName(ov?.displayName || cur?.label || deriveLabel(id)) || safeModelName(deriveLabel(id)) || 'image'
}

/**
 * The one image model a call may use. Only ids in `enabledIds` (the admin's enabled set) are ever returned:
 * requested, else the saved selection, else DEFAULT_IMAGE_MODEL, else the first enabled one, else null.
 */
export function resolveImageModel(
  requested: string | null | undefined,
  enabledIds: readonly string[],
  { saved = null, defaultId = DEFAULT_IMAGE_MODEL }: { saved?: string | null; defaultId?: string } = {}
): string | null {
  for (const id of [requested, saved, defaultId]) if (id && enabledIds.includes(id)) return id
  return enabledIds[0] ?? null
}
