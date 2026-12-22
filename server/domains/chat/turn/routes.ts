import { registerScheduledTurnStarter } from '../../schedules/fireRuns.ts'
import { auth } from '../../../middleware/auth.ts'
import { CHAT_UPLOAD_LIMITS, fixFilename, guardUpload, upload, uploadBudget } from '../../../middleware/index.ts'
import { bufferTurnUsage, dropTurnUsage, flushTurnUsage, holdUsageUntilSession, rebindUsageScope, setUsageSession } from '../../../usage.ts'
import { ensureReady } from '../../../middleware/ensureReady.ts'
import { getProjectRole, historyRewriteAccess } from '../../../db/projects.ts'
import { getSessionChartCandidates } from '../../../db/chartCandidates.ts'
import { addMessage, listMessages, listMessagesBeforeMessage } from '../../../db/messages.ts'
import { createSession, getSession, updateSession } from '../../../db/sessions.ts'
import { buildBundle } from '../archive/bundle.ts'
import type { BundleManifest } from '../archive/bundle.ts'
import { archiveUploadsEnabled, isZipName } from '../archive/uploads.ts'
import { ARCHIVE_LIMITS } from '../archive/limits.ts'
import { logger } from '../../../log.ts'
import { rateLimitKey } from '../../../middleware/rateLimit.ts'
import { ArchiveError } from '../archive/zipGuard.ts'
import { generateAiTitle, modelById } from '../../../llm.ts'
import { TranscriptionError, isMediaFile, transcribe } from '../transcribe.ts'
import { extractText } from '../files.ts'
import { analyzeSpreadsheet, isSpreadsheet } from '../analysis.ts'
import { ingestPptx, pptxDeckToBrief } from '../../../pptxIngest.ts'
import { openSse } from '../../../sse.ts'
import { TurnRunError } from '../turnRunner.ts'
import { provisionalTitle } from '../provisionalTitle.ts'
import { parseSkillModes } from '../../skills/ucSkills/modes.ts'
import { turnLock } from '../turnLock.ts'
import { allocateCandidateIds } from '../../../chartCandidateIds.ts'
import { indexSessionMessages, updateSessionEmbedding } from '../../../lib/embeddings.ts'
import { admit, sendRefusal } from '../../../lib/liveAdmission.ts'
import type { Loose } from './types.ts'
import { startScheduledTurn } from './scheduled.ts'
import { beginRun, heartbeatSend, lockSession, turnRoute } from './runGlue.ts'
import { awaitSessionDrain, createTurnCancel } from './cancel.ts'
import { rejectBadReasoningEffort, turnOptionsFor } from './options.ts'
import { archiveQuota, refusalCharge, runAssistantTurn, runCompletionHooks, turnDeps } from './engine.ts'
import { msgLang } from './toolDefs.ts'
import { ATTACH_MARKER, computeMediaProcessing } from './context.ts'
import { prepareTurn } from './prepare.ts'
import { capsAttr } from './span.ts'
import { failTurn, finishTurn } from './finish.ts'

// RS-13: /api/chat in two steps. parseChatRequest validates the request, takes the session lock and reads the attachments; every refusal is
// answered inside it (HTTP status), and it returns the parsed turn, or nothing when the request already got its answer.
// `st` is the handler's {release, sessionId}: its cancel and its `finally` read them, so both steps write through it.
interface ChatState { release: Loose; sessionId: Loose }

async function parseChatRequest(req: Loose, res: Loose, t: Loose, cancel: Loose, st: ChatState): Promise<Loose> {
  let sessionId: Loose = null
  let payload: Loose = {}
  try {
    payload = JSON.parse(req.body.payload || '{}')
  } catch {
    return res.status(400).json({ error: 'payload inválido' })
  }
  const prompt = (payload.prompt || '').trim()
  const opts = await turnOptionsFor(req, payload) // warms the enabled-models cache before validating
  if (rejectBadReasoningEffort(res, opts, payload)) return
  const { model, systemPrompt, enabledToolRefs } = opts
  t.span.setAttribute('model', String(model || ''))
  sessionId = payload.sessionId || null
  st.sessionId = sessionId
  // a NEW chat may start inside a project (W2-3): any member may (viewers post)
  const projectId = !sessionId && payload.projectId != null ? String(payload.projectId) : null
  // a NEW chat may be temporary (W3-6): the flag is read only on creation and
  // never changes after; an existing session's payload flag is ignored
  const ephemeral = !sessionId && payload.ephemeral === true
  if (ephemeral && projectId) return res.status(400).json({ error: 'ephemeral_in_project' })

  if (!prompt && !(req.files && req.files.length)) {
    return res.status(400).json({ error: 'prompt vazio' })
  }
  if (projectId && (!/^[0-9]{1,18}$/.test(projectId) || !(await getProjectRole(req.email, req.token, projectId)))) {
    return res.status(404).json({ error: 'project_not_found' })
  }

  // if the client passed an existing session id, verify the caller can use it
  // (her own chat, or a project chat of a project she is a member of: W2-3)
  // BEFORE opening the SSE stream — so a forged/guessed id gets a clean 403
  // instead of an error mid-stream. addMessage re-checks access atomically,
  // but this keeps the failure a proper HTTP status. (getSession returns
  // null for anyone else's session, app admins included.)
  const existing = sessionId ? await getSession(req.email, req.token, sessionId) : null
  if (sessionId && !existing) {
    return res.status(403).json({ error: 'sessão não encontrada' })
  }
  // SH7 turn admission, BEFORE the SSE stream opens and before the lock: a live viewer reads, she does not post (rank 2). The turn that
  // follows runs with HER token and lands on HER ledger rows.
  if (existing && existing.rank != null && existing.rank < 2) return res.status(403).json({ error: 'share_read_only' })
  const isEphemeral = ephemeral || existing?.ephemeral === true
  if (sessionId) t.span.setAttribute('session.id', String(sessionId))
  // one turn per session: a second one while this runs gets 409 turn_in_flight
  if (sessionId && !(st.release = lockSession(res, sessionId, req.email))) return
  // a cancelled turn of this session may still be writing its answer: write after it
  if (sessionId) await awaitSessionDrain(sessionId)
  // cost ledger: an existing chat is known now; a new one spends (media,
  // intent classifier) before createSession — hold those rows until it exists
  // the turn's rows are buffered until it commits, and dropped if it is
  // cancelled; a new chat buffers once its session exists (below)
  if (sessionId) {
    setUsageSession(sessionId)
    bufferTurnUsage(req.usageScope)
  } else holdUsageUntilSession()

  // extract attachment text, and — for spreadsheets — real chart candidates
  // computed deterministically (never by the model, to avoid hallucinated numbers)
  const attachNames: Loose = []
  const attachBlocks = []
  const imageAttachments = [] // { name, dataUrl } — sent to the model as vision input
  // audio/video files whose content was read by the multimodal media model
  // (Gemini) — recorded so the answer can disclose the two-model pipeline
  const mediaProcessedFiles = []
  const mediaUsageTotal = { prompt_tokens: 0, completion_tokens: 0, any: false }
  let fileCandidates: Loose = []
  let pptxDeckBrief = null // structured slides from an attached .pptx, if any
  // ZIP / folder bundles (B31-2): one attachment each, persisted as the manifest object (index in attachNames -> manifest)
  const bundleManifests = new Map<number, BundleManifest>()
  let archiveRefusal: string | null = null
  if (!archiveUploadsEnabled() && (req.files || []).some((f: Loose) => isZipName(fixFilename(f.originalname)))) {
    return res.status(400).json({ error: 'unsupported_file', code: 'unsupported_file' })
  }
  for (const [fileIndex, f] of (req.files || []).entries()) {
    const name = fixFilename(f.originalname)
    if (isZipName(name)) {
      const origin = Array.isArray(payload.bundleOrigin) && payload.bundleOrigin[fileIndex] === 'folder' ? 'folder' : 'zip'
      if (f.buffer.length > ARCHIVE_LIMITS.maxCompressedBytes) {
        archiveRefusal = 'zip_too_large'
        logger.info(`archive_ingest route=chat outcome=refused:zip_too_large entries=0 read=0 skipped=0 inflated_bytes=0 ms=0 worker=none`)
        break
      }
      const slot = archiveQuota.begin(rateLimitKey(req))
      if (!slot.ok) {
        res.setHeader('Retry-After', String(slot.retryAfterSec))
        return res.status(429).json({ error: 'Muitos arquivos compactados. Tente novamente em instantes.', code: 'zip_rate_limited', retryAfter: slot.retryAfterSec })
      }
      const started = Date.now()
      let extracted
      try {
        extracted = await turnDeps.runExtraction({ buf: f.buffer, maxMembers: ARCHIVE_LIMITS.maxMembersRead, textChars: ARCHIVE_LIMITS.bundleTextChars, withImages: true, email: req.email }, cancel.signal)
        slot.finish(extracted.inflatedBytes)
      } catch (e: Loose) {
        if (!(e instanceof ArchiveError)) {
          slot.finish(f.buffer.length, { refused: true })
          throw e
        }
        slot.finish(refusalCharge(e, f.buffer.length), { refused: e.code !== 'zip_busy' && e.code !== 'zip_unavailable' })
        logger.info(`archive_ingest route=chat outcome=refused:${e.code} entries=0 read=0 skipped=${e.skipped?.length ?? 0} inflated_bytes=${e.inflatedBytes} ms=${Date.now() - started} worker=fresh`)
        if (e.status) {
          if (e.retryAfter) res.setHeader('Retry-After', String(e.retryAfter))
          return res.status(e.status).json({ error: e.code, code: e.code, ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) })
        }
        archiveRefusal = e.code
        break
      }
      const { text: bundleText, manifest, images: bundleImages } = buildBundle(name, extracted, {
        origin,
        textChars: ARCHIVE_LIMITS.bundleTextChars,
        lang: msgLang(opts.responseLang, opts.uiLang),
        // an explicitly selected model without vision gets no image parts (Auto keeps its vision routing)
        acceptImages: opts.auto === true || modelById(opts.model)?.vision !== false,
      })
      logger.info(`archive_ingest route=chat outcome=ok entries=${extracted.entries} read=${manifest.read} skipped=${manifest.skipped} inflated_bytes=${extracted.inflatedBytes} ms=${Date.now() - started} worker=fresh`)
      // images at any depth of the archive are vision input, each preceded by its zip path (attachImagesToLastUserTurn)
      for (const im of bundleImages) imageAttachments.push({ name: im.label, label: im.label, dataUrl: `data:${im.mime};base64,${Buffer.from(im.data).toString('base64')}` })
      bundleManifests.set(attachNames.length, manifest)
      attachNames.push(name)
      attachBlocks.push(bundleText)
      continue
    }
    // Image attachments (pasted screenshots, "attach image") are VISION input,
    // not text-extractable documents: hold the bytes as a data-URL to attach
    // to the model turn, and skip the text-extraction path (which would just
    // yield an "unsupported file" note). The name is still recorded so the
    // user's message shows the attachment.
    if ((f.mimetype || '').startsWith('image/')) {
      attachNames.push(name)
      imageAttachments.push({
        name,
        dataUrl: `data:${f.mimetype};base64,${f.buffer.toString('base64')}`,
      })
      continue
    }
    // Audio/video attachments (meeting recordings, voice notes) are TRANSCRIBED
    // to text — the chat models can't ingest media bytes. The transcript is
    // injected as a normal attachment block, so the user's own prompt drives
    // what's done with it (summary, action items, decisions, follow-up email —
    // never hardcoded). Any failure degrades to a note so the turn still runs.
    if (isMediaFile(name, f.mimetype)) {
      attachNames.push(name)
      try {
        const { text: transcript, usage: mediaUsage }: Loose = await transcribe(req.token, name, f.buffer, f.mimetype)
        mediaProcessedFiles.push(name)
        if (mediaUsage) {
          mediaUsageTotal.prompt_tokens += mediaUsage.prompt_tokens || 0
          mediaUsageTotal.completion_tokens += mediaUsage.completion_tokens || 0
          mediaUsageTotal.any = true
        }
        attachBlocks.push(
          `### Transcrição de ${name}\n(gerada automaticamente a partir do áudio/vídeo anexado)\n\n${transcript}`
        )
      } catch (e: Loose) {
        const why = e instanceof TranscriptionError ? e.message : e.message
        logger.warn(`transcrição falhou (${name})`, { err: why })
        attachBlocks.push(`### Arquivo: ${name}\n[Não foi possível transcrever o áudio/vídeo: ${why}]`)
      }
      continue
    }
    const text = await extractText(name, f.buffer)
    attachNames.push(name)
    attachBlocks.push(`### Arquivo: ${name}\n${text}`)
    if (isSpreadsheet(name)) {
      try {
        const { chartCandidates: cands } = analyzeSpreadsheet(name, f.buffer)
        fileCandidates = fileCandidates.concat(cands)
      } catch (e: Loose) {
        logger.warn(`análise de planilha falhou (${name})`, { err: e })
      }
    }
    // A .pptx also gets a STRUCTURED read (title/bullets/layout per slide) so
    // the "adjust presentation" skill can restructure it into the design
    // system, instead of only seeing the flattened text above.
    if (/\.pptx$/i.test(name) && !pptxDeckBrief) {
      try {
        const ingested = await ingestPptx(f.buffer, name)
        if (ingested) pptxDeckBrief = pptxDeckToBrief(ingested)
      } catch (e: Loose) {
        logger.warn(`ingestão de pptx falhou (${name})`, { err: e })
      }
    }
  }

  return { parsed: true, payload, prompt, opts, model, systemPrompt, enabledToolRefs, sessionId, projectId, ephemeral, isEphemeral, attachNames, attachBlocks, imageAttachments, mediaProcessedFiles, mediaUsageTotal, fileCandidates, pptxDeckBrief, bundleManifests, archiveRefusal }
}

// runChat: opens the stream, writes the user message (creating the session on a first message), runs the turn and finishes it.
async function runChat(req: Loose, res: Loose, t: Loose, send: Loose, cancel: Loose, st: ChatState, p: Loose): Promise<void> {
  const { payload, prompt, opts, model, systemPrompt, enabledToolRefs, projectId, ephemeral, isEphemeral, attachNames, attachBlocks, imageAttachments, mediaProcessedFiles, mediaUsageTotal, fileCandidates, pptxDeckBrief, bundleManifests, archiveRefusal } = p
  let sessionId: Loose = p.sessionId
  // open SSE
  // the client left before the stream opened: nothing to answer, nothing written
  if (cancel.gone) return
  // a refused archive ends the turn as an SSE error with its code (the client maps it to a message); nothing is written
  if (archiveRefusal) {
    openSse(res)
    res.write(`data: ${JSON.stringify({ type: 'error', error: archiveRefusal, code: archiveRefusal })}\n\n`)
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`)
    res.end()
    return
  }
  // detached (runner): a chat that exists starts its run now (409 turn_busy / 429 turn_limit BEFORE the stream opens); a NEW chat has no id yet,
  // so only its limit is checked here and its run begins right after the session is created
  if (res.detached) {
    if (sessionId) {
      if (!(await beginRun(res, req, 'chat', sessionId, { lang: msgLang(opts.responseLang, opts.uiLang) }))) return
    } else {
      try {
        await res.admit(req.email, req.token)
      } catch (e: Loose) {
        if (!(e instanceof TurnRunError)) throw e
        return res.status(429).json({ error: 'turn_limit' })
      }
    }
  }
  openSse(res)

  const fullContent = attachBlocks.length
    ? prompt + ATTACH_MARKER + attachBlocks.join('\n\n')
    : prompt

  // The session (on a first message) and the user message, written together
  // or (the client already left) not at all. Kept by a later cancel: the
  // unanswered user message is what /continue recovers.
  let isNew = false
  let chartStatePromise: Loose
  const wrote: Loose = await cancel.commit(async () => {
    // create session lazily on first message
    if (!sessionId) {
      isNew = true
      sessionId = await createSession(
        req.email,
        req.token,
        provisionalTitle(prompt, attachNames), // the sidebar entry's title until generateTitle() replaces it
        // smart routing: a chat that opted into Auto keeps the sentinel on the session (the resolved `model` is only the
        // placeholder default), so reopening it still routes. The client sends `auto` only while routing is available.
        opts.auto ? 'auto' : model,
        systemPrompt,
        enabledToolRefs,
        projectId as Loose,
        ephemeral
      )
      st.sessionId = sessionId
      // the chat's UC skill modes picked before its first message (SK2); an existing chat changes them with PATCH
      const firstModes = parseSkillModes(payload.skillModes)
      if (firstModes && Object.keys(firstModes).length) await updateSession(req.email, req.token, sessionId, { skill_modes: firstModes })
      setUsageSession(sessionId) // releases the held media/intent ledger rows
      bufferTurnUsage(req.usageScope)
      t.span.setAttribute('session.id', String(sessionId))
      // nobody else can know this id yet; held so GET /api/sessions/:id shows busy
      st.release = turnLock.acquire(sessionId, { by: req.email })
    }

    // Kick off the reads that DON'T depend on the user-message write, so they
    // overlap with it instead of running serially: chart candidates (session
    // lifetime — a report compiled several turns after the Genie calls that
    // fetched the numbers still needs them to resolve its prism-block fences).
    // The selected deck template is NOT fetched here — it's a heavy render-cut
    // payload (MBs of jsonb) only the deck flow uses, so prepareTurn resolves
    // it lazily, and only when this turn is actually about a deck (caps.deck).
    chartStatePromise = isNew
      ? Promise.resolve({ nextId: 1, items: [] })
      : getSessionChartCandidates(req.email, req.token, sessionId)
    // a cancel below must not leave this read's rejection unhandled
    chartStatePromise.catch(() => {})

    // the user-message write MUST land before we read the history back
    await addMessage(req.email, req.token, {
      sessionId,
      role: 'user',
      content: fullContent,
      attachments: attachNames.length ? JSON.stringify(attachNames.map((n: string, i: number) => bundleManifests.get(i) ?? n)) : null,
    })
  })
  if (!wrote.committed || cancel.gone) return
  // a NEW chat's run begins now that its session exists (the stream is already open, so the run is announced at once)
  if (
    res.detached &&
    !res.run &&
    !(await beginRun(res, req, 'chat', sessionId, {
      onOpen: false,
      skipLimit: true,
      lang: msgLang(opts.responseLang, opts.uiLang),
      preamble: [{ type: 'meta', sessionId: String(sessionId), isNew, ...(isNew ? { title: provisionalTitle(prompt, attachNames) } : {}), request_id: String(req.id || '') }],
    }))
  )
    return

  // request_id: the x-request-id of this response, to find the turn's logs and trace
  // title: a new chat's provisional one, so the client lists it before the first token
  send({ type: 'meta', sessionId: String(sessionId), isNew, ...(isNew ? { title: provisionalTitle(prompt, attachNames) } : {}), request_id: String(req.id || '') })

  // now resolve everything needed to build the conversation, concurrently:
  // the just-written history plus the chart candidates started above
  const [chartState, history] = await Promise.all([
    chartStatePromise,
    listMessages(req.email, req.token, sessionId),
  ])
  if (fileCandidates.length) {
    allocateCandidateIds(chartState, fileCandidates)
  }

  const ctx = await prepareTurn({
    route: 'chat',
    interactive: true, // a person started this turn from the chat
    req,
    res,
    send,
    sessionId,
    history,
    userText: prompt,
    opts,
    chartState,
    classifyOpts: { hasPptxAttachment: !!pptxDeckBrief, hasImageAttachment: imageAttachments.length > 0 },
    pptxDeckBrief,
    imageAttachments,
    signal: cancel.signal,
    cancel,
  })
  t.span.setAttribute('caps', capsAttr(ctx.caps))
  t.span.setAttribute('model', String(ctx.model || '')) // the model that answers (routing may have replaced the request's)
  const result = await runAssistantTurn(ctx)
  if (result.error) t.failed = result.error
  const finished = await finishTurn(ctx, result, {
    cancel,
    message: { mediaProcessing: computeMediaProcessing(mediaProcessedFiles, model, mediaUsageTotal) },
    blocksEvent: { sessionId: String(sessionId) },
  })
  t.saved = !!finished.assistantMsg
  t.messageId = finished.assistantMsg?.id ?? null

  // Post-answer work: the semantic-search embedding and (first exchange) the
  // title. Both are GATEWAY calls (embed + generateTitle) — the DB pool
  // doesn't speed them up — and they used to run SERIALLY here, stacking ~4s
  // of dead air AFTER the answer was fully streamed. They're independent, so
  // run them concurrently: the tail becomes max(embed, title) instead of the
  // sum. The `title` still streams as its own event so the client applies it
  // live; a failure in either is logged, never fatal to the turn. Skipped when
  // the client left: no answer was saved, so there is nothing to embed or title.
  // A client that leaves DURING the tail cancels it too: the turn signal aborts
  // the embed/title requests and no embedding, title or session update is
  // written after the cancel (cancel.guard).
  if (cancel.gone) return
  const { signal } = cancel
  const quiet = (what: Loose) => (e: Loose) => {
    if (!signal.aborted) logger.warn(what, { err: e })
  }
  // a temporary chat (W3-6) is never embedded or indexed (the helpers refuse too)
  const embedTask = isEphemeral ? null : updateSessionEmbedding(req, sessionId, history, { signal }).catch(quiet('embedding update failed'))
  // per-message embeddings (history retrieval + pgvector search). Independent
  // of the session-level embedding; runs concurrently on the tail, best-effort.
  const msgIndexTask = isEphemeral ? null : indexSessionMessages(req, sessionId, { signal }).catch(quiet('message embedding index failed'))
  const titleTask: Loose = (async () => {
    if (isNew) {
      const title = await generateAiTitle(req.token, prompt || attachNames.join(', '), result.answer, { signal })
      if (title) {
        await cancel.guard(() => updateSession(req.email, req.token, sessionId, { title }))
        send({ type: 'title', title, sessionId: String(sessionId) })
      } else {
        // no AI title: the persisted provisional title stays; only bump the session
        await cancel.guard(() => updateSession(req.email, req.token, sessionId, {}))
      }
    } else {
      await cancel.guard(() => updateSession(req.email, req.token, sessionId, {}))
    }
  })().catch(quiet('title/session update failed'))
  await Promise.all([embedTask, msgIndexTask, titleTask])

  send({ type: 'done' })
  res.end()
  if (finished.assistantMsg && !cancel.gone && !cancel.stopped && !t.failed) runCompletionHooks({ req, sessionId: String(sessionId), route: '/api/chat', userText: prompt })
}


export default function registerTurnRoutes(app: Loose) {
  registerScheduledTurnStarter(startScheduledTurn)
  // ---- streaming chat ----
  app.post('/api/chat', auth, guardUpload(upload.array('files'), uploadBudget, CHAT_UPLOAD_LIMITS), rebindUsageScope, turnRoute('/api/chat', async (req: Loose, res: Loose, t: Loose) => {
    const st: ChatState = { release: null, sessionId: null }
    const send: Loose = heartbeatSend(res, () => st.release)
    const cancel: Loose = (t.cancel = createTurnCancel(res, () => st.release, () => st.sessionId))
    try {
      await ensureReady(req)
      const parsed = await parseChatRequest(req, res, t, cancel, st)
      if (!parsed?.parsed) return
      await runChat(req, res, t, send, cancel, st, parsed)
    } catch (e: Loose) {
      failTurn(res, send, e, t)
    } finally {
      // a cancelled turn leaves no usage row; any other ending writes what it spent
      if (cancel.gone) dropTurnUsage(req.usageScope)
      else flushTurnUsage(req.usageScope)
      st.release?.()
    }
  }))

  // ---- recovery: answer a trailing UNANSWERED user message ----
  // A turn can leave a user message with no assistant reply — the server crashed
  // or the token expired mid-generation, so /api/chat persisted the user row but
  // never created the answer. There's no assistant message to "regenerate", so
  // the user is stuck. This generates the missing reply as a fresh assistant
  // message (its own variant group), building history exactly like /api/chat.
  app.post('/api/sessions/:id/continue', auth, turnRoute('/api/sessions/:id/continue', async (req: Loose, res: Loose, t: Loose) => {
    let release: Loose = null
    const send: Loose = heartbeatSend(res, () => release)
    const sessionId = req.params.id
    const cancel: Loose = (t.cancel = createTurnCancel(res, () => release, () => sessionId))
    try {
      await ensureReady(req)

      t.span.setAttribute('session.id', String(sessionId))
      const opts = await turnOptionsFor(req, req.body)
      if (rejectBadReasoningEffort(res, opts, req.body)) return
      t.span.setAttribute('model', String(opts.model || ''))

      // SH7 admission before the stream and the lock: rank 2 (a live viewer is 403 share_read_only, a stranger 404)
      if (sendRefusal(res, await admit(req.email, req.token, sessionId, 2))) return
      // owner-scoped load first (empty = not the caller's), then the lock; read
      // again under the lock so a turn that just finished is not answered twice
      if (!(await listMessages(req.email, req.token, sessionId)).length) return res.status(404).json({ error: 'sessão vazia' })
      if (!(release = lockSession(res, sessionId, req.email))) return
      // a cancelled turn may still be writing its answer: read the history after it
      await awaitSessionDrain(sessionId)
      const history = await listMessages(req.email, req.token, sessionId)
      if (!history.length) return res.status(404).json({ error: 'sessão vazia' })
      // cost ledger (only ever summed per user_email), after the owner-scoped load;
      // the turn's rows are buffered until it commits, dropped if it is cancelled
      setUsageSession(sessionId)
      bufferTurnUsage(req.usageScope)
      // only valid when the conversation actually ends on an unanswered user
      // message — otherwise there's nothing missing to fill in
      if (history[history.length - 1].role !== 'user') {
        return res.status(409).json({ error: 'a última mensagem já foi respondida' })
      }

      // the client left before the stream opened: nothing to answer, nothing written
      if (cancel.gone) return
      if (!(await beginRun(res, req, 'continue', sessionId, { lang: msgLang(opts.responseLang, opts.uiLang) }))) return
      openSse(res)

      const ctx = await prepareTurn({
        route: 'continue',
        interactive: true, // a person started this turn from the chat
        req,
        res,
        send,
        sessionId,
        history,
        // the last (unanswered) user message drives capability gating
        userText: history[history.length - 1]?.content || '',
        opts,
        chartState: await getSessionChartCandidates(req.email, req.token, sessionId),
        signal: cancel.signal,
        cancel,
      })
      t.span.setAttribute('caps', capsAttr(ctx.caps))
      t.span.setAttribute('model', String(ctx.model || '')) // the model that answers (routing may have replaced the request's)
      const result = await runAssistantTurn(ctx)
      if (result.error) t.failed = result.error
      const { assistantMsg } = await finishTurn(ctx, result, { cancel })
      t.saved = !!assistantMsg
      t.messageId = assistantMsg?.id ?? null
      if (cancel.gone) return
      if (assistantMsg) send({ type: 'variant', messageId: assistantMsg.id })

      // touch updated_at, unless the client left meanwhile (nothing after a cancel)
      await cancel.guard(() => updateSession(req.email, req.token, sessionId, {})).catch((e: Loose) => {
        if (!cancel.gone) throw e
      })
      if (cancel.gone) return
      send({ type: 'done' })
      res.end()
      if (assistantMsg && !t.failed && !cancel.stopped) {
        runCompletionHooks({ req, sessionId: String(sessionId), route: '/api/sessions/:id/continue', userText: history[history.length - 1]?.content || '' })
      }
    } catch (e: Loose) {
      failTurn(res, send, e, t)
    } finally {
      // a cancelled turn leaves no usage row; any other ending writes what it spent
      if (cancel.gone) dropTurnUsage(req.usageScope)
      else flushTurnUsage(req.usageScope)
      release?.()
    }
  }))

  // ---- in-place regeneration: replaces one assistant turn, keeping every
  // earlier attempt as a browsable version instead of overwriting it ----
  app.post('/api/sessions/:id/messages/:messageId/regenerate', auth, turnRoute('/api/sessions/:id/messages/:messageId/regenerate', async (req: Loose, res: Loose, t: Loose) => {
    let release: Loose = null
    const send: Loose = heartbeatSend(res, () => release)
    const sessionId = req.params.id
    const cancel: Loose = (t.cancel = createTurnCancel(res, () => release, () => sessionId))
    try {
      await ensureReady(req)

      t.span.setAttribute('session.id', String(sessionId))
      const opts = await turnOptionsFor(req, req.body)
      if (rejectBadReasoningEffort(res, opts, req.body)) return
      t.span.setAttribute('model', String(opts.model || ''))

      const { variantGroup, messages: history } = await listMessagesBeforeMessage(
        req.email,
        req.token,
        sessionId,
        req.params.messageId
      )
      if (!variantGroup) return res.status(404).json({ error: 'mensagem não encontrada' })
      // regenerating replaces the answer every member sees: in a project chat,
      // manage or owner (W2-3, D4; viewers add turns with /chat and /continue)
      const access = await historyRewriteAccess(req.email, req.token, sessionId)
      if (!access) return res.status(404).json({ error: 'mensagem não encontrada' })
      if (!access.allowed) return res.status(403).json({ error: 'live' in access && access.live ? 'share_read_only' : 'forbidden' })
      // after the owner-scoped load; the history before the regenerated message
      // cannot change under a later turn, so it needs no re-read
      if (!(release = lockSession(res, sessionId, req.email))) return
      // a cancelled turn may still be writing its answer: write after it
      await awaitSessionDrain(sessionId)
      // cost ledger (only ever summed per user_email), after the owner-scoped load;
      // the turn's rows are buffered until it commits, dropped if it is cancelled
      setUsageSession(sessionId)
      bufferTurnUsage(req.usageScope)

      // the client left before the stream opened: nothing to answer, nothing written
      if (cancel.gone) return
      if (!(await beginRun(res, req, 'regenerate', sessionId, { lang: msgLang(opts.responseLang, opts.uiLang) }))) return
      openSse(res)

      const ctx = await prepareTurn({
        route: 'regenerate',
        interactive: true, // a person started this turn from the chat
        req,
        res,
        send,
        sessionId,
        history,
        // capability gating keyed on the last user turn being regenerated + the
        // history's blocks (so an in-progress deck/spreadsheet flow keeps its policy)
        userText: [...history].reverse().find((m) => m.role === 'user')?.content || '',
        opts,
        // no new attachment on a regenerate turn, but candidates from earlier in
        // the session (past attachments/Genie calls) are still fair game
        chartState: await getSessionChartCandidates(req.email, req.token, sessionId),
        signal: cancel.signal,
        cancel,
      })
      t.span.setAttribute('caps', capsAttr(ctx.caps))
      t.span.setAttribute('model', String(ctx.model || '')) // the model that answers (routing may have replaced the request's)
      const result = await runAssistantTurn(ctx)
      if (result.error) t.failed = result.error
      const { assistantMsg } = await finishTurn(ctx, result, { cancel, message: { variantGroup } })
      t.saved = !!assistantMsg
      t.messageId = assistantMsg?.id ?? null
      if (cancel.gone) return
      if (assistantMsg) send({ type: 'variant', messageId: assistantMsg.id, variantGroup })

      // touch updated_at, unless the client left meanwhile (nothing after a cancel)
      await cancel.guard(() => updateSession(req.email, req.token, sessionId, {})).catch((e: Loose) => {
        if (!cancel.gone) throw e
      })
      if (cancel.gone) return
      send({ type: 'done' })
      res.end()
      if (assistantMsg && !t.failed && !cancel.stopped) {
        const userText = [...history].reverse().find((m) => m.role === 'user')?.content || ''
        runCompletionHooks({ req, sessionId: String(sessionId), route: '/api/sessions/:id/messages/:messageId/regenerate', userText })
      }
    } catch (e: Loose) {
      failTurn(res, send, e, t)
    } finally {
      // a cancelled turn leaves no usage row; any other ending writes what it spent
      if (cancel.gone) dropTurnUsage(req.usageScope)
      else flushTurnUsage(req.usageScope)
      release?.()
    }
  }))
}
