import { ROUTER_QUESTIONS_VERSION, decideRoute, emitModelRouterEvent, modelRouterEvent } from '../modelRouter.ts'
import type { ModelRouteRecord, RouterAnswer, RouterStatus } from '../modelRouter.ts'
import { getUserModels, resolveModelId } from '../../../models.ts'
import { setMessageModelRoute } from '../../../db/messages.ts'
import { logger } from '../../../log.ts'
import { deleteImageFiles } from '../../../imageStore.ts'
import { applyStagedArtifacts } from '../../artifacts/artifactPersist.ts'
import { extractPrismBlocks, numberUncertaintySources } from '../blocks.ts'
import { applyEditRefusals } from '../../artifacts/artifactRefusal.ts'
import { attachReviews, reviewLedgerOf } from '../../../deckReview.ts'
import { linkFullResults } from '../../genie/genieExport.ts'
import { resolveCitations } from '../citations.ts'
import { externalUrlHosts } from '../../../../shared/urlEgressPolicy.ts'
import { logEgress } from '../../../egressLog.ts'
import { turnRunner } from '../turnRunner.ts'
import { flushTurnUsage, turnAnswerCost } from '../../../usage.ts'
import { INTENT_MODEL } from '../../../llm.ts'
import { reportRouterUsage, routerEndpoint, settleRouting } from './routing.ts'
import type { TurnRouting } from './routing.ts'
import type { Loose } from './types.ts'
import { NEVER_CANCELLED } from './cancel.ts'
import { materializeDeckOutline } from './deckOutline.ts'
import { turnDeps } from './engine.ts'
import { appOriginOf, routeOf } from './prepare.ts'
import { applyBlocksDroppedNotice, applyImageFallbackNotice, applyOfflineNotice, applyStoppedEarlyNotice, applyToolPolicyNotice, applyTruncationNotice } from './notices.ts'
import { applyStoppedByRunnerNotice } from './runGlue.ts'

/**
 * The turn's routing record (persisted as chat_messages.model_route) and its telemetry event, for an answer the router has already
 * given: an applied turn decided earlier; a shadow turn decides here what it WOULD have done. Pure of waiting: the caller passes the
 * settled answer (finishTurn never awaits a shadow router), and the ledger row is the caller's (it must follow the record). The event
 * and the record carry decision metadata only, never the message text or the answer.
 */
async function routingRecord(r: TurnRouting, ctx: Loose, settled: { status: RouterStatus; answer: RouterAnswer | null }): Promise<ModelRouteRecord> {
  if (!r.decision && r.call) {
    r.decision = decideRoute({
      answer: settled.answer,
      policy: r.policy,
      enabled: (await getUserModels(ctx.req)) as Loose,
      caps: { deck: !!ctx.caps?.deck, spreadsheet: !!ctx.caps?.spreadsheet, document: !!ctx.caps?.document },
      hasImages: (ctx.baseImages?.length ?? 0) > 0,
      defaultModel: resolveModelId(undefined),
    })
  }
  const answer = settled.answer
  emitModelRouterEvent(
    modelRouterEvent({ mode: r.mode, route: r.route, status: settled.status, ms: answer?.ms ?? null, answer, decision: r.decision, applied: r.applied, explicitModel: !r.auto })
  )
  return {
    v: 1,
    mode: r.mode,
    questions: ROUTER_QUESTIONS_VERSION as 'r1',
    route: r.route,
    applied: r.applied,
    decision: r.decision,
    router: { endpoint: r.call ? routerEndpoint() : null, status: settled.status, ms: answer?.ms ?? null },
    usage: answer?.usage ? { prompt_tokens: answer.usage.input_tokens, completion_tokens: answer.usage.output_tokens } : null,
  }
}

/**
 * A shadow router that had not answered when the answer committed: the answer is saved without a record, and when the router
 * settles (its own 1 s cap) the record is written onto the committed message, owner-scoped, off the turn path. The ledger row
 * follows the record: it is reported only once the record is stored. A failure is logged and costs only the disclosure.
 */
function recordRouteLater(r: TurnRouting, ctx: Loose, messageId: unknown): void {
  void (async () => {
    try {
      const record = await routingRecord(r, ctx, await settleRouting(r))
      const stored = await setMessageModelRoute(ctx.req.email, ctx.req.token, messageId, record)
      if (stored) reportRouterUsage(r)
    } catch (e: Loose) {
      logger.warn('model route record failed', { request_id: String(ctx.req?.id || ''), err: e })
    }
  })()
}

// The lease registry is given back on EVERY way out of the turn's end (the commit, a cancel, a failure), whichever route ran it.
export async function finishTurn(ctx: Loose, result: Loose, opts: Loose = {}) {
  try {
    return await finishTurnBody(ctx, result, opts)
  } finally {
    await result?.leases?.releaseAll()
  }
}

async function finishTurnBody(ctx: Loose, result: Loose, { message = {}, blocksEvent = {}, cancel = NEVER_CANCELLED }: Loose = {}) {
  const { req, res, send, model, sessionId, caps, chartState, selectedTemplate, intentResult, lang, sourceRegistry, userEvidence, ucSkills, imageFallback, toolPolicyDegraded, offline, routing } = ctx
  const { reasoning, usage, hadUsage, toolTrace, imageRefs, truncated, stoppedEarly } = result
  const nothing: Loose = { assistantMsg: null, finalContent: '', blocks: [] }
  // generate_image only wrote files (N7-14): its rows are written at the commit, so a
  // file whose image block does not reach a committed answer is removed (best effort)
  const pendingImages = (result.imageRefs || []).filter((r: Loose) => r?.pending?.volumePath)
  const dropImageFiles = (kept: Loose = []) => {
    const keep = new Set(kept.map((b: Loose) => b?.pendingImage?.volumePath).filter(Boolean))
    const paths = pendingImages.map((r: Loose) => r.pending.volumePath).filter((p: Loose) => !keep.has(p))
    if (paths.length) void deleteImageFiles(req.token, paths).catch(() => {})
  }
  if (cancel.gone) return dropImageFiles(), nothing
  // the artifacts the tools staged become fences in the answer (after their tool
  // call), so the commit below persists them with it; a model-written duplicate
  // of a staged family is dropped before the deck expansion (artifactPersist.js)
  const answer = applyStagedArtifacts(result.answer, result.artifacts)
  // the owner of this turn's review ledger: the artifact stage the tools record into (a turn without tools has none: the result itself)
  const reviewOwner: object = result.artifacts ?? result

  // Deck generation, Phase 2 (opção 1 — por slide): materialize the `deck-outline`
  // plan into per-slide HTML — the same path on chat/continue/regenerate.
  const deckAnswer = await materializeDeckOutline({
    req, res, send, model, answer, caps, template: selectedTemplate, usage, signal: cancel.signal, reviews: reviewOwner, locale: lang,
  })
  // the client left during slide generation: the slide queue stopped, drop the turn
  if (cancel.gone) return dropImageFiles(), nothing

  // resolve any model-placed chart/insight blocks against the real,
  // deterministic candidates (from attachments and/or Genie tool calls made
  // this turn or earlier in the session) — each fence becomes a {{block:N}}
  // placeholder right where the model put it, so the frontend renders it inline.
  // imageRefs resolve `image` fences against images the tool generated this turn.
  // uncertainty blocks (C3) are checked against this turn's registry ids and evidence: the user's text and attachments plus
  // every tool result; a review date nobody wrote is dropped
  const uncertaintyCtx = {
    sourceIds: sourceRegistry ? sourceRegistry.sources.map((s: Loose) => s.id) : [],
    evidenceText: [userEvidence ?? '', ...(toolTrace ?? []).map((t: Loose) => (typeof t?.result === 'string' ? t.result : ''))].join('\n'),
    today: turnDeps.now(),
  }
  // `result.artifacts.stagedFences()`: the exact text of the fences the server injected for tool-made artifacts. It alone decides which parsed blocks are
  // tool-made; the model's own JSON is never asked (QA r2: an escaped `staged` key defeated every in-band marker).
  const extracted = extractPrismBlocks(deckAnswer, chartState.items, selectedTemplate, imageRefs, uncertaintyCtx, result.artifacts?.stagedFences?.() ?? [])
  let finalContent = extracted.content
  let blocks = extracted.blocks
  const droppedBlocks = extracted.droppedBlocks
  // A block that names an existing artifact (`of`) lands on it as vN+1 or lands NOWHERE (item 19, ruling on PR #248): a fence naming a refused artifact, or a
  // same-kind fence the model wrote inline after its update_* was refused, is dropped here (never converted into a new artifact), and the refusal is announced.
  const edits = await applyEditRefusals(finalContent, blocks, result.leases ?? null)
  finalContent = edits.content
  // the visual review of this turn's decks (server-computed, kept in memory) goes onto the deck blocks whose slides it reviewed; a `review` the model wrote is dropped
  blocks = attachReviews(edits.blocks, reviewLedgerOf(reviewOwner))
  // item 34: a table block that shows (part of) a Genie result of this turn links to the full export of it; deterministic, never asked of the model.
  // After the edit refusals above, so only blocks that survive are annotated.
  blocks = linkFullResults(blocks, (toolTrace ?? []).filter((t: Loose) => t?.resultRefs?.items?.length).map((t: Loose) => ({ callId: String(t.id), items: t.resultRefs.items })))
  // citations: the model's [[S1]] markers become {{cite:n}} against this turn's registry (unknown ids dropped, forged canonical
  // placeholders removed); the numbered source list is stored with the message. The content already went through extractPrismBlocks.
  let sources: Loose[] = []
  if (sourceRegistry) {
    const resolved = resolveCitations(finalContent, sourceRegistry, blocks, { keepStructural: true, toolCallIds: result.toolCallIds ?? [] })
    finalContent = resolved.content
    sources = resolved.sources
    numberUncertaintySources(blocks, sources as Array<{ id: string; n: number | null }>)
    if (resolved.dropped) logger.info('citations_dropped', { count: resolved.dropped, request_id: String(req.id || '') })
  }
  try {
    // telemetry only: hosts of external images in the answer (the client blocks them; this is how an admin sees the attempt)
    const hosts = externalUrlHosts(finalContent, 'markdown', appOriginOf(req))
    if (hosts.images.length) logEgress({ surface: 'answer', kind: 'image', hosts: hosts.images, route: routeOf(req) })
  } catch {
    // never let telemetry fail the turn
  }
  finalContent = applyTruncationNotice(truncated, finalContent, send, lang)
  finalContent = applyStoppedEarlyNotice(stoppedEarly, finalContent, send, lang)
  finalContent = applyBlocksDroppedNotice(droppedBlocks, finalContent, send, lang)
  finalContent = applyImageFallbackNotice(imageFallback, finalContent, send, lang)
  finalContent = applyToolPolicyNotice(toolPolicyDegraded, finalContent, send, lang)
  finalContent = applyStoppedByRunnerNotice(cancel.stopped, finalContent, lang)
  ;({ content: finalContent, blocks } = applyOfflineNotice(offline, finalContent, blocks, send, lang))
  // a router that has answered by now is recorded with the answer (and its ledger row buffered with the turn); one still pending
  // (shadow only, an applied decision already waited) is never waited for: recordRouteLater writes it after the commit
  const routeSettled = routing ? (routing.settled ?? (routing.call ? null : await settleRouting(routing))) : null
  const modelRoute = routing && routeSettled ? await routingRecord(routing, ctx, routeSettled) : null
  if (routing && routeSettled) reportRouterUsage(routing)
  // The commit point: the answer (chart candidates, artifact rows, the assistant
  // message, its tool trace) is ONE transaction (server/db/turnCommit.js) whose
  // last step before COMMIT is the cancel check. A cancel before the commit
  // starts writes nothing (cancel.commit refuses); a cancel while its statements
  // run or wait on a lock rolls it all back; a cancel after COMMIT was sent
  // leaves the turn saved. A database error on any statement rolls back too and
  // fails the turn (no orphan artifact row). The lock is freed at the cancel and
  // the pending commit is the session's drain (createTurnCancel).
  let written
  try {
    written = await cancel.commit(() =>
      turnDeps.commitTurnAnswer(
        req.email,
        req.token,
        {
          sessionId,
          // this turn's own run: its answer is claimed on THAT run (a legacy-boot turn has none)
          run: res.run ? { id: res.run.runId, instanceId: turnRunner.instanceId } : null,
          chartState,
          blocks,
          toolTrace,
          leases: result.leases,
          // the edits this turn already refused (a tool, a dropped fence) get their notice in the committed message; `lang` is the notice's language
          refused: result.leases?.refusals() ?? [],
          lang,
          message: {
            content: finalContent,
            reasoning,
            sources: sources.length ? sources : null,
            ucSkills: ucSkills?.length ? ucSkills : null,
            model,
            promptTokens: hadUsage ? usage.prompt_tokens : null,
            completionTokens: hadUsage ? usage.completion_tokens : null,
            // priced like the ledger rows it will flush (cache discount included): the footer and the month figure agree
            costUsd: turnAnswerCost(req.usageScope),
            // the ledger rows of this turn carry the same id (0058): the footer shows answer + this turn's overhead
            turnId: req.usageScope?.turnId ?? null,
            ...message,
            // smart routing: what the router saw and decided, its status and its cost (disclosed like intentClassify)
            modelRoute,
            // disclose the intent-classifier hop + its (tiny) token spend so it folds
            // into the shown cost estimate, per the design decision to make the
            // pre-analysis cost visible rather than hidden.
            intentClassify: intentResult?.usage
              ? { model: INTENT_MODEL, usage: { prompt_tokens: intentResult.usage.prompt_tokens, completion_tokens: intentResult.usage.completion_tokens } }
              : null,
          },
        },
        // an unattended run commits what it has even after its own abort (timeout, cost cap): the spend happened
        { signal: cancel.keepOnAbort ? undefined : cancel.signal }
      )
    )
  } catch (e: Loose) {
    if (!cancel.gone) {
      dropImageFiles()
      throw e
    }
    dropImageFiles()
    // the client left before COMMIT: the transaction rolled back (no content logged)
    logger.info('turn answer rolled back: client left before commit', { request_id: String(req.id || '') })
    return nothing
  }
  if (!written.committed) return dropImageFiles(), nothing
  if (written.value.dropped) {
    // the run this turn belonged to is no longer ours (ended, or held elsewhere) and records no answer: nothing was written (turnCommit.ts)
    logger.info('turn: late commit from ended run', { run_id: res.run?.runId ?? null })
    return dropImageFiles(), nothing
  }
  dropImageFiles(blocks) // generated but never placed in the answer: no row, so no file
  const assistantMsg = written.value
  // an edit the COMMIT had to refuse (the lease moved on after the check) is announced like any other, before `blocks`; the registry sends each artifact once
  for (const r of assistantMsg.refused ?? []) result.leases?.refuse(r)
  // the commit's final write cleared each revised artifact's lease: the renewals stop (releaseAll in finishTurn's finally stays the safety net)
  for (const v of assistantMsg.versions ?? []) if (v.source === 'chat_edit') result.leases?.settle(v.kind, v.id)
  finalContent = assistantMsg.content // as stored: the refusal notices included
  if (routing && !routeSettled) recordRouteLater(routing, ctx, assistantMsg.id)
  blocks = assistantMsg.blocks
  // the turn's usage rows, with the answer they paid for (usage.js bufferTurnUsage);
  // after the commit resolved, never inside it (the callback may rerun, the ledger
  // must never fail a turn)
  flushTurnUsage(req.usageScope)

  if (blocks.length || sources.length || assistantMsg.refused?.length) send({ type: 'blocks', ...blocksEvent, blocks, ...(sources.length ? { sources } : {}), content: finalContent })
  // each artifact the answer made or revised is a version now (the stream's own record of it; the client updates its card and any open studio)
  for (const v of assistantMsg.versions ?? []) send({ type: 'artifact_version', artifactKind: v.kind, artifactId: v.id, versionNo: v.versionNo, source: v.source })
  if (hadUsage) send({ type: 'usage', usage })
  return { assistantMsg, finalContent, blocks }
}

// The error tail shared by the three routes: a plain 500 before the stream
// opened, else an `error` event and the closing `done`.
export function failTurn(res: Loose, send: Loose, e: Loose, t: Loose) {
  if (t) t.failed = e
  if (!res.headersSent) {
    res.status(500).json({ error: e.message })
  } else {
    send({ type: 'error', error: e.message })
    send({ type: 'done' })
    res.end()
  }
}
