import { buildUserImageModels, cleanImageModelParam, imageGenerationEnabled, imageModelDisplayName, isKnownModelId, resolveImageModel } from '../../../serving.ts'
import { getUserModels, resolveModelId } from '../../../models.ts'
import { parseReasoningEffort, supportsReasoning } from '../../../llm.ts'
import { mentionedKeys } from '../../agents/agents/sources.ts'
import { isValidTimeZone } from '../../agents/agents/definition.ts'
import { DEFAULT_ROUTING_POLICY, routingAvailable } from '../modelRoutingPolicy.ts'
import type { ModelRoutingPolicy } from '../modelRoutingPolicy.ts'
import { isAutoRequest } from '../../../../shared/defaultModel.ts'
import type { Loose } from './types.ts'
import { turnDeps } from './engine.ts'
import type { ImageModelDeps } from './engine.ts'
import type { ImageFallback } from './notices.ts'

const REASONING_EFFORT_ERROR: Record<string, string> = {
  pt: 'Esforço de raciocínio inválido. Use baixo, médio ou alto.',
  en: 'Invalid reasoning effort. Use low, medium or high.',
  es: 'Esfuerzo de razonamiento no válido. Use bajo, medio o alto.',
}

// Answers 400 `invalid_reasoning_effort` (message in the UI language) when the
// request carried an effort that is not low|medium|high|default. True = answered.
export function rejectBadReasoningEffort(res: Loose, opts: Loose, body: Loose = {}) {
  if (!opts.reasoningEffortInvalid) return false
  const lang = String(body.uiLang || '').toLowerCase().split('-')[0]!
  res.status(400).json({ error: 'invalid_reasoning_effort', message: REASONING_EFFORT_ERROR[lang] || REASONING_EFFORT_ERROR.en })
  return true
}

/**
 * The image model a turn may use, validated against the enabled set (never a disabled id), plus — when the client sent an
 * explicit `imageModel` that is not enabled (a stale picker) and another model took its place — who replaced whom, so the
 * turn can say so. `model: null` → no image tool (and no notice: there is no replacement to announce).
 */
export async function resolveTurnImageChoice(
  req: { email: string; token: string },
  requested: string | null | undefined,
  deps: ImageModelDeps = turnDeps.imageModels
): Promise<{ model: string | null; fallback: ImageFallback | null }> {
  if (!imageGenerationEnabled()) return { model: null, fallback: null }
  requested = cleanImageModelParam(requested) // a non-string / oversized value is absent, never a crash
  // fail closed: an unreadable catalog must not fall back to the curated default (a model the admin may have disabled)
  let overrides: Parameters<typeof buildUserImageModels>[0]
  try {
    overrides = await deps.listOverrides(req.email, req.token)
  } catch {
    return { model: null, fallback: null }
  }
  const enabledIds = buildUserImageModels(overrides).map((m: { id: string }) => m.id)
  const saved = await deps.getSaved(req.email, req.token).catch(() => null)
  const model = resolveImageModel(requested, enabledIds, { saved })
  if (!model || !requested || enabledIds.includes(requested)) return { model, fallback: null }
  const known = isKnownModelId(requested, overrides)
  return {
    model,
    fallback: {
      requestedId: known ? requested : null,
      requestedName: known ? imageModelDisplayName(requested, overrides) : null,
      usedId: model,
      usedName: imageModelDisplayName(model, overrides),
    },
  }
}

/** The image model id only (see resolveTurnImageChoice); null → none. */
export async function resolveTurnImageModel(req: { email: string; token: string }, requested: string | null | undefined, deps?: ImageModelDeps): Promise<string | null> {
  return (await resolveTurnImageChoice(req, requested, deps)).model
}

// Per-turn options from the request body (JSON on /continue and /regenerate,
// the multipart `payload` on /api/chat). Call after getUserModels(req), which
// warms the enabled-models cache resolveModelId validates against.
function readTurnOptions(body: Loose = {}) {
  // smart routing: the sentinel `auto` opts the turn into the router. `model` is then only a placeholder (the app default) until
  // prepareTurn decides; an absent model is Auto only while routing is available (beginRouting, shared/defaultModel.ts)
  const auto = body.model === 'auto'
  const model = resolveModelId(auto ? undefined : body.model)
  const effort = parseReasoningEffort(body.reasoning_effort)
  return {
    model,
    auto,
    requestedModel: body.model, // beginRouting: no model named + routing available = Auto
    // W3-7: an invalid value is a 400 (rejectBadReasoningEffort); a valid one the
    // chosen model does not accept (a stale client) is dropped, never forwarded
    reasoningEffortInvalid: !effort.ok,
    // under Auto the client never sends an effort; one that arrives anyway is ignored (the router chooses it)
    reasoningEffort: !auto && effort.value && supportsReasoning(model, effort.value) ? effort.value : null,
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
    systemPrompt: (body.systemPrompt || '').trim(),
    responseLang: body.responseLang,
    uiLang: body.uiLang,
    enabledToolRefs: Array.isArray(body.enabledTools) ? body.enabledTools : [],
    // agents (T5): the `@` mentions of the turn; read here, so chat, continue and regenerate share one rule (junk is dropped, never a 400)
    mentionedAgents: mentionedKeys(body.mentionedAgents),
    skills: body.skills,
    imageModel: cleanImageModelParam(body.imageModel),
    // sched-t6: the browser's IANA zone, the default of a schedule proposal; read here so chat, continue and regenerate share it. An invalid one is dropped.
    tz: typeof body.tz === 'string' && isValidTimeZone(body.tz) ? body.tz : undefined,
  }
}

/**
 * readTurnOptions plus the default-model rule shared with the client (shared/defaultModel.ts): a request that names NO model is an
 * Auto turn while Smart Routing is available. Resolved here, once, before the session is created, so all three routes (chat,
 * continue, regenerate) agree and a new chat keeps the `auto` sentinel. An explicit model is never routed; routing off or not
 * available keeps today's default model.
 */
export async function turnOptionsFor(req: Loose, body: Loose = {}) {
  const models = await getUserModels(req)
  const opts = readTurnOptions(body)
  if (typeof opts.requestedModel === 'string' && opts.requestedModel !== '') return opts
  if (opts.auto) return opts
  const policy: ModelRoutingPolicy = await Promise.resolve(turnDeps.getRoutingPolicy(req.email, req.token)).catch(() => DEFAULT_ROUTING_POLICY)
  if (isAutoRequest(opts.requestedModel, routingAvailable(policy, models as Loose))) opts.auto = true
  return opts
}
