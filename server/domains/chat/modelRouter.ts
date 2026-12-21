// Model router core (design-routing.md, option A). OpenJev (System One) answers two `choice`
// questions per turn, the complexity tier (complex | balanced | fast) and the reasoning level
// (none | low | medium | high); decideRoute (pure) turns that plus the admin policy into a model
// and an effort. Doubt of any kind (timeout, error, low confidence) means Balanced with no reasoning
// field, which is exactly today's behaviour on that model. The caller decides *whether* to route
// (sentinel model id `auto`); this module only answers "which model and how hard".
//
// Not here: intent routing (intentRouter.ts, untouched), the turn wiring and the ledger row (T4).
// Tier / RouterReasoning / RoutingMode / the policy shape mirror server/domains/chat/modelRoutingPolicy.ts (T2)
// structurally; T4 can re-point them at that module once both are merged.
import { modelById } from '../../llm.ts'
import { systemOneRequest } from '../genie/systemOne.ts'
import { startSpan, finishSpan } from '../../telemetry.ts'

type ModelInfo = ReturnType<typeof modelById>

export type Tier = 'complex' | 'balanced' | 'fast'
export type RouterReasoning = 'none' | 'low' | 'medium' | 'high'
export type RoutingMode = 'off' | 'shadow' | 'on'
export interface ModelRoutingPolicy {
  mode: RoutingMode
  tiers: Record<Tier, string | null>
}

export const ROUTER_QUESTIONS_VERSION = 'r1'
export const ROUTER_TIMEOUT_MS = 1000
export const TIER_MIN_CONFIDENCE = 0.6 // fixed BEFORE the held-out run, never tuned on it
export const REASONING_MIN_CONFIDENCE = 0.5
export const MODEL_ROUTER_DEFAULT_ENDPOINT = 'system.ai.openjev-qwen35-4b'

const MAX_MESSAGE_CHARS = 6000
const MAX_PRIOR_TURNS = 2
const MAX_PRIOR_CHARS = 2000
const TIERS: readonly Tier[] = ['complex', 'balanced', 'fast']
const LEVELS: readonly RouterReasoning[] = ['none', 'low', 'medium', 'high']
const TIER_UP: Record<Tier, Tier | null> = { fast: 'balanced', balanced: 'complex', complex: null }

export interface RouterInput {
  message: string
  recentUserTurns: string[]
  previousArtifact: 'deck' | 'document' | 'spreadsheet' | 'image' | null
  imageCount: number
  fileCount: number
}
export interface RouterAnswer {
  tier: { choice: Tier; confidence: number; probabilities: Record<Tier, number> }
  reasoning: { choice: RouterReasoning; confidence: number; probabilities: Record<RouterReasoning, number> }
  usage: { input_tokens: number; output_tokens: number } | null
  model: string | null
  ms: number
}
export type RouterStatus = 'ok' | 'timeout' | 'error' | 'unavailable' | 'skipped'

// ---- questions (r1, English, versioned: changing any text means a new version) -----------------

/** The pinned `r1` question set. No tool names (they are not needed for tier and would leak the inventory). */
export function routerQuestions(): Record<string, unknown> {
  return {
    tier: {
      type: 'choice',
      instructions: 'How demanding is the message the user just sent? Pick the smallest tier that would still produce an excellent answer.',
      criteria: {
        fast: 'Greetings, short factual questions, rewording or translation, formatting, or a small edit to an existing artifact.',
        balanced: 'Typical work: explanations, summaries, emails, standard analysis, creating most artifacts, single-step data or tool questions.',
        complex: 'Multi-step reasoning or planning, long or high-stakes documents, non-trivial code, analysis across several sources, strategy, or ambiguous requirements.',
      },
    },
    reasoning: {
      type: 'choice',
      instructions: 'How much step-by-step thinking should the assistant do before answering this message?',
      criteria: {
        none: 'Answer directly; no thinking is needed.',
        low: 'A brief check before answering.',
        medium: 'Several reasoning steps are needed.',
        high: 'A hard problem that needs a careful multi-step derivation.',
      },
    },
  }
}

// ---- the request ------------------------------------------------------------------------------

function endpoint(): string | null {
  const v = process.env.MODEL_ROUTER_ENDPOINT
  if (v === undefined) return MODEL_ROUTER_DEFAULT_ENDPOINT
  return v.trim() || null // '' = off
}

/** Most recent prior user turns first, at most MAX_PRIOR_TURNS and MAX_PRIOR_CHARS in total; returned oldest first. */
function priorTurns(turns: string[]): string[] {
  const out: string[] = []
  let budget = MAX_PRIOR_CHARS
  for (let i = (turns?.length || 0) - 1; i >= 0 && out.length < MAX_PRIOR_TURNS && budget > 0; i--) {
    const t = String(turns[i] ?? '').slice(0, budget)
    if (!t.trim()) continue
    out.push(t)
    budget -= t.length
  }
  return out.reverse()
}

function parseChoice<K extends string>(raw: unknown, keys: readonly K[]): { choice: K; confidence: number; probabilities: Record<K, number> } | null {
  const r = raw as { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } | null
  const choice = r?.choice as K
  if (typeof choice !== 'string' || !keys.includes(choice)) return null
  const probabilities = {} as Record<K, number>
  for (const k of keys) {
    const p = Number(r?.probabilities?.[k])
    probabilities[k] = Number.isFinite(p) ? p : 0
  }
  // a missing confidence reads as 0: decideRoute then treats it as doubt (Balanced), never as a trusted pick
  const c = Number(r?.confidence)
  return { choice, confidence: Number.isFinite(c) ? c : 0, probabilities }
}

async function route(token: string, input: RouterInput, signal?: AbortSignal): Promise<{ status: RouterStatus; answer: RouterAnswer | null }> {
  const model = endpoint()
  const message = String(input.message || '').slice(0, MAX_MESSAGE_CHARS)
  if (signal?.aborted || !message.trim()) return { status: 'skipped', answer: null }
  if (!model) return { status: 'unavailable', answer: null }
  const ctrl = new AbortController()
  const sig = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal
  const state = {
    message,
    recent_user_turns: priorTurns(input.recentUserTurns),
    previous_artifact: input.previousArtifact || 'none',
    image_count: input.imageCount || 0,
    file_count: input.fileCount || 0,
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  // hard cap: also holds when a fetch implementation ignores the signal
  let onAbort: (() => void) | undefined
  const cap = new Promise<'timeout' | 'cancelled'>((res) => {
    timer = setTimeout(() => {
      ctrl.abort()
      res('timeout')
    }, ROUTER_TIMEOUT_MS)
    onAbort = () => res('cancelled')
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const r = await Promise.race([systemOneRequest(token, model, state, routerQuestions(), { timeoutMs: ROUTER_TIMEOUT_MS, signal: sig }), cap])
    if (r === 'timeout') return { status: 'timeout', answer: null }
    if (r === 'cancelled') return { status: 'skipped', answer: null }
    if (!r.ok) return { status: r.reason === 'cancelled' ? 'skipped' : r.reason, answer: null }
    const tier = parseChoice(r.answers.tier, TIERS)
    const reasoning = parseChoice(r.answers.reasoning, LEVELS)
    if (!tier || !reasoning) return { status: 'error', answer: null }
    return { status: 'ok', answer: { tier, reasoning, usage: r.usage, model: r.model, ms: r.ms } }
  } catch {
    return { status: 'error', answer: null }
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** Fires at once. `answer` never rejects and settles within ROUTER_TIMEOUT_MS. */
export function startModelRoute(token: string, input: RouterInput, signal?: AbortSignal): { answer: Promise<{ status: RouterStatus; answer: RouterAnswer | null }> } {
  return { answer: route(token, input, signal).catch(() => ({ status: 'error' as RouterStatus, answer: null })) }
}

// ---- the pure decision layer ------------------------------------------------------------------

export type EffortLevel = 'none' | 'low' | 'medium' | 'high'
export interface RouteDecision {
  tier: Tier
  model: string
  reasoningEffort: EffortLevel | null // null = send nothing (the model's default)
  requestedReasoning: RouterReasoning | null
  source: 'router' | 'low_confidence' | 'fallback' | 'floor' | 'tier_unavailable'
  floors: ('artifact' | 'vision')[]
  confidence: { tier: number | null; reasoning: number | null }
}

/**
 * The abstract level mapped onto what `modelId` was probed to accept. No `reasoning` flag: null.
 * A probed level is kept; an unprobed one becomes the nearest probed level at or below it (so an
 * unprobed `none` becomes the lowest probed level, an unprobed `high` the highest), else the lowest.
 */
export function effectiveReasoning(modelId: string, level: RouterReasoning | null): EffortLevel | null {
  if (!level) return null
  const flag = modelById(modelId).reasoning
  if (!flag) return null
  const probed = LEVELS.filter((l) => (flag.levels as string[]).includes(l))
  if (!probed.length) return null
  if (probed.includes(level)) return level
  const want = LEVELS.indexOf(level)
  const below = probed.filter((l) => LEVELS.indexOf(l) <= want)
  return below.length ? below[below.length - 1]! : probed[0]!
}

export function decideRoute(input: {
  answer: RouterAnswer | null
  policy: ModelRoutingPolicy
  enabled: ModelInfo[]
  caps: { deck: boolean; spreadsheet: boolean; document: boolean }
  hasImages: boolean
  defaultModel: string
}): RouteDecision {
  const { answer, policy, enabled, caps, hasImages } = input
  const byId = new Map(enabled.map((m) => [m.id, m]))
  const tierModel = (t: Tier): ModelInfo | null => {
    const id = policy.tiers?.[t]
    return (id && byId.get(id)) || null
  }
  // rule 4's chain: the tier's model, else balanced's, else the default
  const resolve = (t: Tier): { model: string; unavailable: boolean } => {
    const own = tierModel(t)
    if (own) return { model: own.id, unavailable: false }
    return { model: tierModel('balanced')?.id ?? input.defaultModel, unavailable: true }
  }
  const visionOk = (id: string) => !!(byId.get(id) ?? modelById(id)).vision

  // 1-2. tier
  let tier: Tier = 'balanced'
  let source: RouteDecision['source'] = 'fallback'
  if (answer) {
    if (answer.tier.confidence >= TIER_MIN_CONFIDENCE) {
      tier = answer.tier.choice
      source = 'router'
    } else source = 'low_confidence'
  }

  // 3. floors: escalate only
  const floors: RouteDecision['floors'] = []
  if ((caps.deck || caps.spreadsheet || caps.document) && tier === 'fast') {
    tier = 'balanced'
    floors.push('artifact')
    source = 'floor'
  }
  if (hasImages && !visionOk(resolve(tier).model)) {
    for (let t = TIER_UP[tier]; t; t = TIER_UP[t]) {
      const m = tierModel(t)
      if (m?.vision) {
        tier = t
        floors.push('vision')
        source = 'floor'
        break
      }
    }
  }

  // 4. availability
  const { model, unavailable } = resolve(tier)
  if (unavailable) source = 'tier_unavailable'

  // 5. reasoning (never in the fallback case)
  let requested: RouterReasoning | null = null
  if (answer && answer.reasoning.confidence >= REASONING_MIN_CONFIDENCE) requested = answer.reasoning.choice
  return {
    tier,
    model,
    reasoningEffort: effectiveReasoning(model, requested),
    requestedReasoning: requested,
    source,
    floors,
    confidence: { tier: answer ? answer.tier.confidence : null, reasoning: answer ? answer.reasoning.confidence : null },
  }
}

// ---- persisted record + telemetry -------------------------------------------------------------

export interface ModelRouteRecord {
  v: 1
  mode: 'shadow' | 'on'
  questions: 'r1'
  route: 'chat' | 'continue' | 'regenerate'
  applied: boolean // true only in 'on' with body.model === 'auto'
  decision: RouteDecision | null // null when the router was skipped
  router: { endpoint: string | null; status: RouterStatus; ms: number | null }
  usage: { prompt_tokens: number; completion_tokens: number } | null
}

/** Attributes of the `model_router` event. Typed so message text cannot be added by accident (D6). */
export interface ModelRouterEvent {
  mode: 'shadow' | 'on'
  route: 'chat' | 'continue' | 'regenerate'
  status: RouterStatus
  ms: number
  tier: Tier | ''
  tier_confidence: number
  tier_probabilities: string
  reasoning: RouterReasoning | ''
  reasoning_confidence: number
  source: RouteDecision['source'] | ''
  floors: string
  applied: boolean
  explicit_model: boolean
  questions: string
}

/** Builds the event attributes: decision metadata and probabilities only, never text. */
export function modelRouterEvent(args: { mode: 'shadow' | 'on'; route: ModelRouteRecord['route']; status: RouterStatus; ms: number | null; answer: RouterAnswer | null; decision: RouteDecision | null; applied: boolean; explicitModel: boolean }): ModelRouterEvent {
  const { answer, decision } = args
  return {
    mode: args.mode,
    route: args.route,
    status: args.status,
    ms: args.ms ?? -1,
    tier: decision?.tier ?? '',
    tier_confidence: answer?.tier.confidence ?? -1,
    tier_probabilities: JSON.stringify(answer?.tier.probabilities ?? null),
    reasoning: decision?.requestedReasoning ?? '',
    reasoning_confidence: answer?.reasoning.confidence ?? -1,
    source: decision?.source ?? '',
    floors: (decision?.floors ?? []).join(','),
    applied: args.applied,
    explicit_model: args.explicitModel,
    questions: ROUTER_QUESTIONS_VERSION,
  }
}

/** Emits the `model_router` event. Never throws. */
export function emitModelRouterEvent(e: ModelRouterEvent): void {
  try {
    finishSpan(startSpan('model_router', { ...e }), null)
  } catch {
    // telemetry never breaks the turn
  }
}
