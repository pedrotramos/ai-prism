import { isEphemeralSession } from '../../../db/ephemeral.ts'
import { readToolPolicy } from '../../../toolPolicyGuard.ts'
import { activeSystemSkills, buildBlocksInstruction, detectCapabilities, shouldClassifyIntent, wantsLiveData, webFallbackDirective } from '../blocks.ts'
import { routeIntent } from '../intentRouter.ts'
import { decideRoute } from '../modelRouter.ts'
import { getUserModels, resolveModelId } from '../../../models.ts'
import { webSearchForTurn, webSearchOptedOut } from '../../web/webSearch/index.ts'
import { offlineDirective, proposalOffline, usedToolIds } from '../../../../shared/schedulesOffline.ts'
import type { DroppedTool } from '../../../../shared/schedulesOffline.ts'
import { modelById } from '../../../llm.ts'
import { webSearchEngine } from '../../web/webSearchEngine.ts'
import { hydrateUcSkills, resolveUcSkills } from '../../skills/ucSkills/turn.ts'
import { renderSkillsInstruction, routeSkills } from '../../skills/skills.ts'
import { compactConversation, prepareCompactedReplay } from '../compaction.ts'
import { insertCompaction } from '../../../db/messages.ts'
import { scheduleCapabilityState, scheduleDirective } from '../../schedules/scheduleDirective.ts'
import { schedulesEnvelopeEnabled } from '../../schedules/envelope.ts'
import { selectAgentRefs, toolChoiceFor } from '../../agents/agents/sources.ts'
import { knownArtifacts } from '../../artifacts/artifactTools.ts'
import { offlineGatewayStatus } from '../../schedules/offlineGateway.ts'
import { citationPolicy, createSourceRegistry } from '../citations.ts'
import { SOURCE_TOOL_KINDS } from '../tools.ts'
import { NEVER_CANCELLED } from './cancel.ts'
import type { Loose } from './types.ts'
import { beginRouting, reportRouterUsage, settleRouting, userSide, userSideEvidence } from './routing.ts'
import type { TurnRouting } from './routing.ts'
import { runContextProviders, turnDeps } from './engine.ts'
import { attachmentsOf, citationsOn, emitActiveSkills, lastAnswerToolNames } from './notices.ts'
import { MAX_HISTORY_MESSAGES, attachImagesToLastUserTurn, pushWindowedHistory, retrieveHistoryContext } from './context.ts'
import { resolveTurnImageChoice } from './options.ts'
import { TOOL_POLICY, URL_EGRESS_POLICY, msgLang, resolveToolDefs, responseLangDirective, withToolGuide } from './toolDefs.ts'

export async function prepareTurn({ req, res, send, sessionId, history, userText, opts, chartState, classifyOpts = {}, pptxDeckBrief = null, imageAttachments = [], signal, cancel = NEVER_CANCELLED, headless = null, route = 'chat', interactive = false }: Loose) {
  const { systemPrompt } = opts
  // the model and effort are the request's until a routing decision replaces them (below, before anything reads them)
  let model: string = opts.model
  let reasoningEffort = opts.reasoningEffort
  // t0: the router starts with the turn and overlaps the intent classifier; a headless run is never routed
  const routingP: Promise<TurnRouting | null> = headless ? Promise.resolve(null) : beginRouting({ req, opts, route, userText, history, imageCount: imageAttachments.length, signal })
  // temporary chat (W3-6): asked lazily, once, only by the paths that would embed the
  // prompt (semantic skill routing, history retrieval). FAILS CLOSED: an error = temporary.
  let temporaryP = null
  const isTemporary = () => (temporaryP ??= isEphemeralSession(req.email, req.token, sessionId).catch(() => true))
  const apiMessages = []
  // evidence: none
  if (systemPrompt) apiMessages.push({ role: 'system', content: systemPrompt })
  // org tool policy, read once per turn: it feeds the web search decision
  // (before the blocks instruction) and the tool assembly. Started now so the
  // lookup overlaps the intent classifier instead of adding a round trip.
  const toolPolicyP = readToolPolicy(req.email, req.token)
  // ephemeral, per-turn instruction — never persisted, only sent to the model.
  // Progressive disclosure: only include the heavy deck/spreadsheet policies
  // when the turn is plausibly about them (see detectCapabilities) — a trivial
  // question shouldn't carry ~10k tokens of deck+spreadsheet+design-system.
  // Cheap LLM intent classifier (hybrid-gated): on turns where the regex
  // router is unreliable — a long briefing that narrates artifact/data nouns,
  // a multi-artifact request — a fast/cheap model reads the actual intent so
  // we don't over-fire capabilities/tools (the reported bug). Skipped on
  // trivial chat and obvious tweaks (see shouldClassifyIntent) to keep TTFT
  // flat. Its tiny cost is folded into the turn's estimate (intentClassify
  // in finishTurn). Best-effort: on failure/timeout, caps fall back to the regexes.
  // History blocks keep an in-progress deck/spreadsheet flow's policy on.
  const intentResult = !headless && shouldClassifyIntent(userText, history, classifyOpts)
    ? await routeIntent(req, userText, history, { ...classifyOpts, enabledToolRefs: opts.enabledToolRefs }, signal).catch(() => null)
    : null
  const detectedCaps = detectCapabilities(userText, history, { ...classifyOpts, classifier: intentResult })
  // a scheduled or headless run never proposes another schedule: `noScheduleTool` marks the user-route scheduled turn (startScheduledTurn)
  const caps = headless ? { ...detectedCaps, ...headless.caps, pptxAdjust: false, suppressDataTools: false, schedule: false } : opts.noScheduleTool ? { ...detectedCaps, schedule: false } : detectedCaps
  // Smart routing decision: after the capabilities (the artifact floor reads them) and before the FIRST reader of `model`
  // (webSearchForTurn, the compaction and the tool definitions below). Only an applied decision awaits the router.
  const routing = await routingP
  if (routing?.mode === 'on' && routing.auto) {
    const settled = await settleRouting(routing)
    const decision = decideRoute({
      answer: settled.answer,
      policy: routing.policy,
      enabled: (await getUserModels(req)) as Loose,
      caps: { deck: !!caps.deck, spreadsheet: !!caps.spreadsheet, document: !!caps.document },
      hasImages: imageAttachments.length > 0,
      defaultModel: resolveModelId(undefined),
    })
    routing.decision = decision
    routing.applied = true
    model = decision.model
    reasoningEffort = decision.reasoningEffort
    reportRouterUsage(routing)
    send({ type: 'model_route', model, tier: decision.tier, reasoning: decision.reasoningEffort })
  }
  // Only the deck flow consumes the (heavy) selected template — both to build
  // its instruction and to resolve deck fences afterward. When this turn isn't
  // about a deck, caps.deck is false, DECK_POLICY is omitted, so the model
  // can't emit a deck fence and extractPrismBlocks never needs the template:
  // skip the fetch entirely. Deck turns still get it (cached across turns).
  const selectedTemplate = caps.deck ? await turnDeps.getSelectedDeckTemplate(req.email, req.token) : null
  // web search: ONE decision per turn from cached availability (never awaits a
  // probe — server/domains/web/webSearch). The same object names the tool in the grounding
  // directive and registers it in buildToolDefs, so the directive mentions
  // web_search iff the tool is offered in this turn.
  const { policy: toolPolicy, degraded: toolPolicyDegraded } = await toolPolicyP
  // ONE reading of the message per turn: the web search decision and the fallback directive below must agree
  const liveDataAsk = wantsLiveData(userText)
  const webSearch = headless && !headless.webSearch
    ? { registered: false, shadowedServices: new Set<string>(), reason: 'headless' }
    : !headless && (webSearchOptedOut(opts.enabledToolRefs) || (opts.offline && (!opts.offline.webSearch || opts.offline.dropped?.some((d: DroppedTool) => d.tool === 'web_search'))))
      ? { registered: false, shadowedServices: new Set<string>(), reason: opts.offline ? 'offline' : 'conversation off' }
      : webSearchForTurn({ token: req.token, email: req.email, toolPolicy, modelTools: !!modelById(model)!.tools, liveData: liveDataAsk, env: await webSearchEngine.env(req.email, req.token) })
  const blocksInstruction = buildBlocksInstruction(chartState.items, selectedTemplate, caps, { hasWebSearch: webSearch.registered })
  // evidence: none
  if (blocksInstruction) apiMessages.push({ role: 'system', content: blocksInstruction })
  // "Adjust presentation" skill: the user attached a .pptx and asked to adapt
  // it. Hand the model the STRUCTURED slides (not just flattened text) plus a
  // directive to restructure into the selected design system directly — no
  // deck-questions detour, since the content already exists.
  if (caps.pptxAdjust && pptxDeckBrief) {
    // evidence: user-side
    apiMessages.push(userSide({
      role: 'system',
      content:
        'O usuário anexou uma apresentação existente e pediu para ajustá-la ao ' +
        'design system/template selecionado. A estrutura extraída do arquivo ' +
        'está abaixo (um slide por item, com layout inferido). Reestruture-a ' +
        'como um bloco `deck` no design system ativo, preservando a mensagem e ' +
        'a ordem de cada slide e melhorando a composição. NÃO gere o bloco ' +
        '`deck-questions` nem faça perguntas — ajuste diretamente, pois o ' +
        'conteúdo já existe.\n\n--- APRESENTAÇÃO ANEXADA ---\n' + pptxDeckBrief,
    }))
  }
  // authored skills (Fase 2): route the turn to any matching user/global
  // skill, inject its body, and tell the client which fired (ephemeral badge)
  // Released Unity Catalog skills (SK2) take part only after their mode and the CALLER's access were decided (never headless: an
  // agent's skills are an explicit grant). The router sees no text; what was selected is loaded from the pinned copy.
  const ucCandidates = headless || opts.offline ? [] : await resolveUcSkills(req, sessionId, opts.skills)
  const routed = headless ? [] : await routeSkills(req, userText, { forced: opts.skills, extra: ucCandidates as Loose[], semantic: async () => !(await isTemporary()) })
  const { skills: activeSkills, used: ucUsed } = headless ? { skills: [], used: [] } : await hydrateUcSkills(req, routed as Loose[])
  if (activeSkills.length) {
    // evidence: none
    apiMessages.push({ role: 'system', content: renderSkillsInstruction(activeSkills) })
  }
  // badge = built-in capabilities (deck/spreadsheet) that were gated on this
  // turn + any authored skills — so generating a spreadsheet/deck also shows a
  // "skill active" chip, not just user-authored skills
  emitActiveSkills(send, [...activeSystemSkills(caps), ...activeSkills])
  // registered context providers (registerTurnContextProvider), after the skills
  // evidence: none
  apiMessages.push(...(await runContextProviders(req, sessionId, history, { headless: !!headless })))
  // Context window: replay only the recent conversation to the model (the
  // full `history` is still used above for detectCapabilities and below for
  // chart/deck block resolution). Caps latency/cost that would otherwise grow
  // with the conversation length; see pushWindowedHistory / MAX_HISTORY_MESSAGES.
  // With HISTORY_RETRIEVAL on, also pull semantically-relevant older messages.
  // an automatic compaction of a cancelled turn is not saved: its save goes
  // through cancel.guard (a turn the user then sends would compact again)
  const { summary, replay } = await prepareCompactedReplay(req, {
    send,
    sessionId,
    model,
    history,
    maxMessages: MAX_HISTORY_MESSAGES,
    compact: (r, args) => compactConversation(r, { ...args, save: (...a) => cancel.guard(() => insertCompaction(...a)) }),
  })
  const retrieved = headless ? [] : await retrieveHistoryContext(req, sessionId, history, userText, signal, { skip: isTemporary })
  pushWindowedHistory(apiMessages, replay, retrieved, summary)
  // pasted/attached images → vision input on the turn being answered
  attachImagesToLastUserTurn(apiMessages, imageAttachments)

  // Which image model generate_image uses this turn: always one the admin has enabled (client choice, else the
  // saved one, else the org default, else the first enabled); none (or IMAGE_GENERATION=off) → no image tool.
  const imageChoice = caps.image ? await resolveTurnImageChoice(req, opts.imageModel) : { model: null, fallback: null }
  const imageModel = imageChoice.model ?? undefined
  // tools: the built-in Python UC function is provisioned lazily once per
  // process; additional tools are whichever UC Functions the user attached
  // to this session. Skip entirely for models flagged tools:false or if
  // provisioning failed (e.g. no SQL_WAREHOUSE_ID / no CREATE FUNCTION grant).
  const lang = msgLang(opts.responseLang, opts.uiLang)
  // sched-intent: what the app can do about a recurring task right now (flag, org policy, admin envelope); the tool and the prompt line below both follow it
  const scheduleState = scheduleCapabilityState({ flag: process.env.SCHEDULES_ENABLED, policyAllowed: (toolPolicy as Loose)?.schedules !== false, envelope: schedulesEnvelopeEnabled() })
  // agents (T5): mentioned agents first, then the toggled ones, at most 8; an `@` works even with nothing toggled
  const { toolDefs, toolResolvers, toolGuide, offlineDropped } = await resolveToolDefs(req, model, selectAgentRefs(opts.enabledToolRefs, opts.mentionedAgents), {
    agentLang: lang,
    offline: !!opts.offline,
    // an offline run never offers image generation (it writes through Files): it is named instead
    includeImage: caps.image && !!imageModel && !opts.offline,
    suppressDataTools: caps.suppressDataTools,
    artifacts: { deck: !!caps.deck, spreadsheet: !!caps.spreadsheet, document: !!caps.document, known: knownArtifacts(history) },
    // the proposal card says what the question used and what a scheduled run cannot use (the assistant message that answered it: the last one before this turn)
    schedule: caps.schedule && scheduleState === 'on' ? { tz: opts.tz, ...proposalOffline(usedToolIds(lastAnswerToolNames(history)), offlineGatewayStatus()) } : null,
    toolPolicy,
    webSearch,
    headless: !!headless,
  })
  // narration guidance only when tools are actually in play — appended after
  // the history so it's the freshest instruction when the model decides
  // whether/how to call a tool
  // evidence: none
  if (toolDefs) apiMessages.push({ role: 'system', content: withToolGuide(TOOL_POLICY, toolGuide) })
  // a live-data ask on a turn that offers web search: the fallback rule (never "no web access", try the other tools before giving up)
  const webFallbackLine = webFallbackDirective({ hasWebSearch: webSearch.registered && !!toolDefs?.some((t: Loose) => t?.function?.name === 'web_search'), liveData: liveDataAsk, lang })
  // evidence: none
  if (webFallbackLine) apiMessages.push({ role: 'system', content: webFallbackLine })
  // the scheduling capability, said once on a turn that asks for a recurring task (never on a plain one: no growth for trivial chat)
  const scheduleLine = scheduleDirective(scheduleState, lang, { wanted: !!caps.schedule })
  // evidence: none
  if (scheduleLine) apiMessages.push({ role: 'system', content: scheduleLine })
  // an offline (scheduled) run says what it does not have, to the model (one line) and, in finishTurn, to the reader (the notice at the top of the chat)
  const offline: { dropped: DroppedTool[] } | null = opts.offline ? { dropped: [...(opts.offline.dropped ?? []), ...(offlineDropped ?? [])] } : null
  if (offline && caps.image && !!imageModel) offline.dropped.push({ tool: 'image_generation', reason: 'files' })
  if (offline) {
    offline.dropped = offline.dropped.filter((d, i, all) => all.findIndex((x) => x.tool === d.tool) === i)
    const directive = offlineDirective(offline.dropped, lang)
    // evidence: none
    if (directive) apiMessages.push({ role: 'system', content: directive })
  }
  // one `@mention`: the catalog flag `toolChoice` forces that function on round 1; a model without it gets a directive (design-agents §6.2)
  const offeredAgents = [...(toolResolvers?.entries() ?? [])].filter(([, r]: Loose) => r?.kind === 'agent').map(([toolName, r]: Loose) => ({ key: r.key, toolName, name: r.label || toolName }))
  const agentChoice = toolChoiceFor(modelById(model), opts.mentionedAgents, offeredAgents, lang)
  // evidence: none
  if (agentChoice.directive) apiMessages.push({ role: 'system', content: agentChoice.directive })
  // citations (C2): the policy exists only on a turn that can have a source (a source-producing tool or an attachment), at
  // a stable position right after the tool policy so the cached prefix does not move; '' on a plain chat turn
  const sourceRegistry = citationsOn() ? createSourceRegistry(attachmentsOf(history)) : null
  if (sourceRegistry) {
    const dataTools = !!toolDefs && !!toolResolvers && [...toolResolvers.values()].some((r: Loose) => SOURCE_TOOL_KINDS.has(r?.kind))
    const policy = citationPolicy(sourceRegistry, { dataTools })
    // evidence: none
    if (policy) apiMessages.push({ role: 'system', content: policy })
  }
  // evidence: none
  apiMessages.push({ role: 'system', content: URL_EGRESS_POLICY })
  // forced response language (Preferences) — LAST system message, so it's the
  // freshest/highest-salience instruction and overrides the PT-authored
  // policies above and the user's own language. Omitted when 'auto'.
  const langDir = responseLangDirective(opts.responseLang)
  // evidence: none
  if (langDir) apiMessages.push({ role: 'system', content: langDir })

  return {
    // runAssistantTurn arguments
    // C-06: how the turn STARTED decides whether a person can approve a write MCP call; absent = nobody (fails closed)
    interactive: interactive === true,
    req,
    res,
    send,
    model,
    temperature: opts.temperature,
    reasoningEffort,
    apiMessages,
    toolDefs,
    toolResolvers,
    toolChoice: agentChoice.toolChoice ?? null,
    sessionId,
    chartState,
    imageModel,
    imageFallback: imageChoice.fallback,
    toolPolicyDegraded,
    offline,
    baseImages: imageAttachments,
    lang,
    signal,
    sourceRegistry,
    // for finishTurn
    userEvidence: userSideEvidence(apiMessages, userText),
    caps,
    intentResult,
    selectedTemplate,
    // the UC skills this turn applied ({ id, name, title, sha256 } of the PINNED version), persisted on the answer
    ucSkills: ucUsed,
    // smart routing (null when off or headless): finishTurn writes its record and the telemetry event
    routing,
  }
}

// After the tool loop: expands a deck outline, resolves prism-blocks, appends
// the truncation/stopped-early notices, persists candidates, artifacts, the
// assistant message and its tool trace, and emits `blocks` and `usage`.
// `message` carries the route's extra columns (variantGroup, mediaProcessing);
// `blocksEvent` its extra fields on the blocks event (/api/chat's sessionId).
// Returns { assistantMsg, finalContent, blocks } — assistantMsg is null when the
// client left mid-turn (`cancel`, see createTurnCancel): the answer stopped
// wherever the disconnect cut it (mid stream, in a tool call, during slide
// generation), so nothing is persisted; the user message stays unanswered and
// /continue can recover it.
export function appOriginOf(req: Loose): string {
  try {
    const host = typeof req?.get === 'function' ? req.get('host') : null
    return host ? `${req.protocol || 'https'}://${host}` : 'http://localhost'
  } catch {
    return 'http://localhost'
  }
}

export function routeOf(req: Loose): string {
  const path = req?.route?.path ? `${req.baseUrl || ''}${req.route.path}` : ''
  return path ? `${req.method} ${path}` : 'headless'
}
