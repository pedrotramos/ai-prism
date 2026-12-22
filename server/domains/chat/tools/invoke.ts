import { execStatement, warehouseId } from '../../../warehouse.ts'
import { withToolSpan } from '../../../telemetry.ts'
import { askGenie, askGenieOne } from '../../genie/genie.ts'
import { getGenieConversationId, setGenieConversationId } from '../../../db/genieSeed.ts'
import { askGenieSeeded } from '../../genie/genieSeed.ts'
import { chartCandidatesFromRows } from '../analysis.ts'
import { callMcpTool, McpToolError } from '../../mcp/mcpClient.ts'
import { fetchUiResource, uiHostsFromEnv, MCP_APPS_LIMITS } from '../../mcp/mcpApps.ts'
import { logger } from '../../../log.ts'
import { currentRunAs } from '../../../runIdentity.ts'
import { describeVectorIndexColumns, queryVectorIndexRows } from '../vectorSearch.ts'
import { randomUUID } from 'node:crypto'
import { generateImage } from '../../../llm.ts'
import { putImageDataUrl, deleteImageFile } from '../../../imageStore.ts'
import { fetchWebPage, urlInPriorContext, urlInUserText, looksLikeCredentialUrl, type UrlProvenance } from '../../web/web.ts'
import { logEgress } from '../../../egressLog.ts'
import { searchWeb, renderWebSearchForModel, webSearchSourceSeeds } from '../../web/webSearch/index.ts'
import { webSearchEngine } from '../../web/webSearchEngine.ts'
import { invokeArtifactTool, ARTIFACT_TOOL_KIND } from '../../artifacts/artifactTools.ts'
import { invokeScheduleTool, SCHEDULE_TOOL_KIND } from '../../schedules/scheduleTool.ts'
import { defaultAgentRegistry, invokeAgentTool } from '../../agents/agents/sources.ts'
import type { ImageDeps, Json, ToolCtx, ToolResolver } from './types.ts'
import { GENIE_ONE_SPACE_ID, pythonFqName } from './common.ts'
import { coerceArg, quoteIdent } from './ucFunctions.ts'
import { genieOneSeeds, genieSpaceSeeds, mcpSourceSeeds, ucFunctionSourceSeeds, vectorSourceSeeds, webFetchSourceSeeds } from './sources.ts'

// Localized strings for the image tool's success/error result text — this text
// is shown in the tool chip AND fed back to the model, so it should match the
// user's chosen response language. 'auto'/unknown → pt (the app's default).
interface ImageMsgs {
  okOne: string
  okMany: (n: number) => string
  insertOne: string
  insertMany: string
  missingScope: string
  writeFailed: string
  noImage: string
  noModel: string
  generic: string
}

function imageErrMsgs(lang: string) {
  const C: Record<string, ImageMsgs> = {
    pt: {
      okOne: 'Imagem gerada com sucesso',
      okMany: (n: number) => `Foram geradas ${n} imagens`,
      insertOne: 'Insira-a na resposta com um bloco ```prism-block``` do tipo "image", ex.:',
      insertMany: 'Insira cada uma com um bloco ```prism-block``` do tipo "image" usando o "imageRef" correspondente.',
      missingScope:
        'ERRO: o app não tem permissão para gravar imagens (falta o escopo OAuth "files"). ' +
        'Peça a um administrador para reimplantar o app com esse escopo; depois faça login novamente. Avise isso ao usuário.',
      writeFailed: 'ERRO: falha ao gravar a imagem no Volume. Avise o usuário e sugira tentar de novo.',
      noImage: 'ERRO: o modelo não retornou nenhuma imagem. Avise o usuário e sugira reformular o pedido.',
      noModel: 'ERRO: nenhum modelo de imagem está habilitado. Avise o usuário para pedir a um administrador.',
      generic: 'ERRO ao gerar a imagem',
    },
    en: {
      okOne: 'Image generated successfully',
      okMany: (n: number) => `${n} images were generated`,
      insertOne: 'Insert it into the reply with an "image" ```prism-block```, e.g.:',
      insertMany: 'Insert each one with an "image" ```prism-block``` using the matching "imageRef".',
      missingScope:
        'ERROR: the app is not allowed to write images (missing the "files" OAuth scope). ' +
        'Ask an administrator to redeploy the app with that scope, then sign in again. Tell the user this.',
      writeFailed: 'ERROR: failed to write the image to the Volume. Tell the user and suggest retrying.',
      noImage: 'ERROR: the model returned no image. Tell the user and suggest rephrasing the request.',
      noModel: 'ERROR: no image model is enabled. Tell the user to ask an administrator.',
      generic: 'ERROR generating the image',
    },
    es: {
      okOne: 'Imagen generada con éxito',
      okMany: (n: number) => `Se generaron ${n} imágenes`,
      insertOne: 'Insértala en la respuesta con un bloque ```prism-block``` de tipo "image", p. ej.:',
      insertMany: 'Inserta cada una con un bloque ```prism-block``` de tipo "image" usando el "imageRef" correspondiente.',
      missingScope:
        'ERROR: la app no tiene permiso para escribir imágenes (falta el scope OAuth "files"). ' +
        'Pide a un administrador que vuelva a desplegar la app con ese scope y vuelve a iniciar sesión. Avísale esto al usuario.',
      writeFailed: 'ERROR: no se pudo escribir la imagen en el Volume. Avisa al usuario y sugiere reintentar.',
      noImage: 'ERROR: el modelo no devolvió ninguna imagen. Avisa al usuario y sugiere reformular la solicitud.',
      noModel: 'ERROR: no hay ningún modelo de imagen habilitado. Avisa al usuario que lo pida a un administrador.',
      generic: 'ERROR al generar la imagen',
    },
  }
  return C[lang] || C.pt!
}

/**
 * Executes a resolved tool call and returns `{ resultText, chartCandidates }`
 * — resultText is the tool message content (and what's shown in the tool
 * chip), chartCandidates is [] except for Genie, where a query result is
 * turned into the same deterministic chart-candidate shape spreadsheet
 * uploads produce, so the model can actually reference it in a prism-block.
 * `ctx.sessionId`/`ctx.email` let the Genie resolver continue the same
 * Genie conversation across turns in this chat session.
 */
export function invokeTool(token: string, resolver: ToolResolver, args: Json, ctx: ToolCtx = {}) {
  // tool.call span: name, kind, duration, status; never the arguments
  // a WRITE MCP call handles the turn signal itself (C-07): `abortable` would stop waiting at once and leave the call running unrecorded
  if (resolver.kind === 'mcp-external' && resolver.toolClass !== 'read') return withToolSpan(resolver, () => invokeToolRaw(token, resolver, args, ctx))
  return withToolSpan(resolver, () => abortable(ctx.signal, () => invokeToolRaw(token, resolver, args, ctx)))
}

/**
 * C-07: a write MCP call that was dispatched and whose outcome is unknown (the turn was stopped, or the call timed out, before a reply): the remote
 * may or may not have committed. It carries `uncertain: true` so the turn records the call as `uncertain` and tells the user, instead of a silent
 * success or failure.
 */
export class McpCallUncertain extends Error {
  readonly uncertain = true
  readonly code = 'mcp_call_uncertain'
  readonly tool: string
  readonly reason: 'aborted' | 'timeout'
  constructor(tool: string, reason: 'aborted' | 'timeout') {
    super(`[mcp_call_uncertain] The call to ${tool} was sent, but ${reason === 'aborted' ? 'the turn was stopped' : 'it timed out'} before a reply: whether it took effect is UNKNOWN. Do not repeat it; check the result with a read-only tool or ask the user.`)
    this.name = 'McpCallUncertain'
    this.tool = tool
    this.reason = reason
  }
}

/** How long one MCP tool call may take (the SDK's own default is 60 s too); MCP_CALL_TIMEOUT_MS. */
const mcpCallTimeoutMs = () => {
  const n = Number(process.env.MCP_CALL_TIMEOUT_MS)
  return Number.isFinite(n) && n >= 1000 ? Math.min(Math.floor(n), 600_000) : 60_000
}

// `ctx.signal` is the turn's AbortSignal. A cancelled turn stops waiting for its
// tool at once (rejects with AbortError), so the turn unwinds and frees its
// session lock; an already-aborted signal never starts the tool. Backends that
// take the signal themselves (the image endpoint) also stop their request; the
// others (Genie polling, SQL statements, MCP calls) still run to their own end
// in the background, but nothing waits for or records their result.
function abortable<T>(signal: AbortSignal | undefined, fn: () => T | Promise<T>): Promise<T> | T {
  if (!signal) return fn()
  const reason = () => signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  if (signal.aborted) return Promise.reject(reason())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(reason())
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

const imageDeps: ImageDeps = { generateImage, putImageDataUrl, deleteImageFile }

/**
 * The generate_image tool. It writes the bytes to the Volume (the model needs a
 * ref to hand back) but inserts NO chat_images row: that row is written by
 * commitTurnAnswer in the answer's transaction (the same staging rule as the
 * artifact tools, W2-12), so a cancelled or failed turn never leaves a row for
 * an answer that does not exist. Each ref returned is `pending` (what the
 * commit inserts); a cancel after the write removes the file again.
 */
export async function generateImageStaged(token: string, args: Json, ctx: ToolCtx, deps: ImageDeps = imageDeps) {
  const { email, imageModel, baseImages, onProgress } = ctx
  const m = imageErrMsgs(ctx.lang as string)
  // the turn resolved this against the enabled set; there is no fallback to a (possibly disabled) default
  if (!imageModel) throw new Error(m.noModel)
  const model = imageModel
  // image endpoints run ~10–30s; tick the chip so it's not a silent spinner
  const startedAt = Date.now()
  const timer = onProgress ? setInterval(() => onProgress({ elapsedMs: Date.now() - startedAt }), 1000) : null
  const written: string[] = []
  try {
    // baseImages (data-URLs of images the user attached/pasted this turn) turn
    // this into an EDIT/img2img call — the model transforms the given image(s)
    // per the prompt instead of generating from scratch.
    const { dataUrls, usage } = await deps.generateImage(token, model, {
      prompt: args.prompt || '',
      baseImages: Array.isArray(baseImages) ? baseImages.map((b: Json) => b.dataUrl || b).filter(Boolean) : [],
      signal: ctx.signal,
    })
    const imageRefs: Json[] = []
    for (const dataUrl of dataUrls) {
      ctx.signal?.throwIfAborted()
      // bytes go under a per-user folder; the path is recorded at the answer commit
      const relPath = `${encodeURIComponent(email || 'anon')}/${randomUUID()}.png`
      const { volumePath, contentType } = await deps.putImageDataUrl(token, relPath, dataUrl)
      written.push(volumePath)
      // cancelled during the Volume write: the file goes too (the catch below)
      ctx.signal?.throwIfAborted()
      // Attach the generation model + usage so the image block can show its
      // cost estimate (usage covers the whole call; split evenly if the model
      // returned several images so the per-block numbers still sum correctly).
      const perImage =
        usage && dataUrls.length > 1
          ? {
              prompt_tokens: Math.round((usage.prompt_tokens || 0) / dataUrls.length),
              completion_tokens: Math.round((usage.completion_tokens || 0) / dataUrls.length),
              image_output_tokens: Math.round((usage.image_output_tokens || 0) / dataUrls.length),
              // the image tokens only show up in total_tokens (see estimateCost)
              total_tokens: Math.round((usage.total_tokens || 0) / dataUrls.length),
            }
          : usage
      imageRefs.push({
        ref: `img_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        imageId: null,
        pending: { prompt: args.prompt || '', model, volumePath, contentType },
        prompt: args.prompt || '',
        model,
        usage: perImage || null,
      })
    }
    const resultText =
      imageRefs.length === 1
        ? `${m.okOne} (ref: ${imageRefs[0].ref}). ${m.insertOne} {"type":"image","imageRef":"${imageRefs[0].ref}","caption":"..."}.`
        : `${m.okMany(imageRefs.length)} (refs: ${imageRefs.map((r) => r.ref).join(', ')}). ${m.insertMany}`
    return { resultText, chartCandidates: [], imageRefs }
  } catch (e: Json) {
    // nothing will reference the files written so far: remove them (best effort)
    if (written.length) await Promise.allSettled(written.map((p) => deps.deleteImageFile(token, p)))
    // a cancel is not a tool failure: it propagates unchanged
    if (e?.name === 'AbortError') throw e
    // Localize the known failure modes so the chip + the model's relay speak
    // the user's language. The missing-scope 403 is the actionable one.
    const raw = String(e?.message || e)
    let msg: string
    if (/scopes?:\s*files|required scopes/i.test(raw)) msg = m.missingScope
    else if (/Volume (write|read) failed/i.test(raw)) msg = m.writeFailed
    else if (/returned no image/i.test(raw)) msg = m.noImage
    else msg = `${m.generic}: ${raw.slice(0, 200)}`
    // thrown so runAssistantTurn marks the tool call as errored (red chip)
    throw new Error(msg)
  } finally {
    if (timer) clearInterval(timer)
  }
}

// MCP Apps: after the model's call to a tool that declared a UI resource, read it once (same URL, same token) and stage the record
// on the tool trace. Every failure leaves the plain tool result: the code and the CSP the server declared are logged, nothing is
// stored (graceful degradation is the spec's rule). Never under app_sp, never past the per-turn cap.
async function captureUiResource(token: string, resolver: ToolResolver, ctx: ToolCtx, resultText: string, structuredContent: unknown) {
  if (!resolver.ui || !ctx.uiCapture || currentRunAs() === 'app_sp') return null
  if (ctx.uiCapture.count >= MCP_APPS_LIMITS.appsPerTurn) return null
  if (/^ERROR:/.test(resultText)) return null // the call itself failed: there is no App to show
  const serviceName = String(resolver.ref?.connectionName || resolver.connectionName || '')
  const hosts = uiHostsFromEnv()
  const rec = await fetchUiResource(resolver.url as string, token, resolver.ui.resourceUri, {
    serviceName,
    toolName: String(resolver.mcpToolName || ''),
    ...hosts,
    structuredContent,
    signal: ctx.signal ?? null,
  })
  if ('error' in rec) {
    logger.warn(`mcp app ui resource skipped code=${rec.error} service=${serviceName}`)
    return null
  }
  ctx.uiCapture.count += 1
  logger.info(`mcp app ui resource captured service=${serviceName} sha256=${rec.sha256} bytes=${rec.html.length} csp=${JSON.stringify(rec.csp)}`)
  return rec
}

// ---- Sources (citations, C2) ----
// A source exists only if a tool produced it, and its metadata comes from the STRUCTURED data the tool already held (the
// SQL Genie executed, the Vector Search rows, the search items, the fetched URL, the resolver), never from model text and
// never from an external MCP result. Python, image generation and the artifact tools produce none: a computation is not
// a source. The turn registers these seeds (server/domains/chat/citations.ts) and assigns the ids.

async function invokeToolRaw(token: string, resolver: ToolResolver, args: Json, ctx: ToolCtx): Promise<Json> {
  if (resolver.kind === ARTIFACT_TOOL_KIND) return invokeArtifactTool(token, resolver, args, ctx)
  if (resolver.kind === SCHEDULE_TOOL_KIND) return invokeScheduleTool(resolver, args, ctx as Parameters<typeof invokeScheduleTool>[2])

  if (resolver.kind === 'python') {
    const { rows } = await execStatement(token, `SELECT ${pythonFqName()}(:code)`, [
      { name: 'code', type: 'STRING', value: args.code || '' },
    ])
    return { resultText: rows[0]?.[0] ?? '', chartCandidates: [] }
  }

  if (resolver.kind === 'image-gen') return generateImageStaged(token, args, ctx)

  if (resolver.kind === 'agent') {
    const lang = ctx.lang === 'en' || ctx.lang === 'es' ? ctx.lang : 'pt'
    return invokeAgentTool(resolver.registry ?? (await defaultAgentRegistry()), resolver.key!, args, {
      email: ctx.email as string, token, lang, sessionId: ctx.sessionId ?? null, signal: ctx.signal, turnStartedAt: ctx.turnStartedAt, onProgress: ctx.onProgress,
    })
  }

  if (resolver.kind === 'genie') {
    const { spaceId, title } = resolver.ref
    const { sessionId, email, onProgress } = ctx
    const existingConvId = sessionId ? await getGenieConversationId(email, token, sessionId, spaceId) : null
    // a conversation that starts now in a chat that already used Genie gets a short context with the question (SH2); one that exists never does
    const { value: asked, seed, claimToken } = await askGenieSeeded({
      email: email as string, token, sessionId, spaceId, lang: ctx.lang, signal: ctx.signal, question: args.question || '', existingConvId, seedDeps: ctx.seedDeps,
      ask: (message) => askGenie(token, spaceId, message, existingConvId, onProgress),
    })
    const { conversationId, resultText, queryRows } = asked
    // a cancelled turn records nothing, not even the Genie conversation to continue
    if (sessionId && conversationId !== existingConvId && !ctx.signal?.aborted) {
      await setGenieConversationId(email, token, sessionId, spaceId, conversationId, seed, { claimToken, replaces: existingConvId })
    }
    const chartCandidates = queryRows.length >= 2 ? chartCandidatesFromRows(title, queryRows) : []
    return { resultText, chartCandidates, sources: await genieSpaceSeeds({ token, spaceId, title, resultText, rowCount: queryRows.length, signal: ctx.signal }), ...(seed?.text ? { contextSeed: seed.text, contextSeedSource: seed.source, contextSeedChars: seed.chars } : {}) }
  }

  if (resolver.kind === 'genie-one') {
    const { sessionId, email, onProgress } = ctx
    const existingConvId = sessionId
      ? await getGenieConversationId(email, token, sessionId, GENIE_ONE_SPACE_ID)
      : null
    const { value: asked, seed, claimToken } = await askGenieSeeded({
      email: email as string, token, sessionId, spaceId: GENIE_ONE_SPACE_ID, lang: ctx.lang, signal: ctx.signal, question: args.question || '', existingConvId, seedDeps: ctx.seedDeps,
      ask: (message) => askGenieOne(token, message, existingConvId, onProgress),
    })
    const { conversationId, resultText, queryRows } = asked
    if (sessionId && conversationId !== existingConvId && !ctx.signal?.aborted) {
      await setGenieConversationId(email, token, sessionId, GENIE_ONE_SPACE_ID, conversationId, seed, { claimToken, replaces: existingConvId })
    }
    // Genie One returns tabular results as a markdown table inside resultText;
    // askGenieOne recovers it as rows so we can build the same deterministic
    // chart candidates a per-space Genie query or a spreadsheet upload would.
    const chartCandidates = queryRows?.length >= 2 ? chartCandidatesFromRows('Genie One', queryRows) : []
    return { resultText, chartCandidates, sources: await genieOneSeeds({ token, text: resultText, state: { conversation_id: conversationId, deep_link: asked.deepLink, query_items: asked.queryItems }, rowCount: queryRows?.length ?? 0, signal: ctx.signal }), ...(asked.resultRefs ? { resultRefs: asked.resultRefs } : {}), ...(seed?.text ? { contextSeed: seed.text, contextSeedSource: seed.source, contextSeedChars: seed.chars } : {}) }
  }

  if (resolver.kind === 'vector-search') {
    const { ref } = resolver
    const columns = await describeVectorIndexColumns(token, ref, { userEmail: ctx.email })
    const numResults = Number(args.num_results) > 0 ? Math.min(Number(args.num_results), 20) : 5
    const hit = await queryVectorIndexRows(token, ref.indexName, columns, args.query || '', numResults)
    return { resultText: hit.text, chartCandidates: [], sources: vectorSourceSeeds(ref.indexName, hit.columns, hit.rows) }
  }

  if (resolver.kind === 'mcp-external') {
    // C-07: the turn signal goes into the transport (the SDK sends notifications/cancelled and drops the request). A WRITE call that was
    // dispatched and then stopped or timed out is `uncertain`, never a quiet success or failure.
    const signal = ctx.signal
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    const isWrite = resolver.toolClass !== 'read'
    let called: { text: string; structuredContent: Record<string, unknown> | null }
    try {
      called = await callMcpTool(resolver.url as string, token, resolver.mcpToolName as string, args, { signal: signal ?? null, timeoutMs: mcpCallTimeoutMs(), throwOnError: true }) // set by buildToolDefs for this kind
    } catch (e) {
      if (isWrite && (e as { name?: string })?.name === 'AbortError') throw new McpCallUncertain(String(resolver.mcpToolName), 'aborted')
      if (!(e instanceof McpToolError) && (e as { name?: string })?.name === 'AbortError') throw e
      if (isWrite && e instanceof McpToolError && e.code === 'timeout') throw new McpCallUncertain(String(resolver.mcpToolName), 'timeout')
      // any other failure is the tool's own text, as before (an MCP error, a login link, a refused connection)
      const isToolError = e instanceof McpToolError && e.code === 'tool_error' // the tool answered isError: its own text, unprefixed, as before
      called = { text: isToolError ? (e as Error).message : `ERROR: ${(e as Error)?.message ?? e}`, structuredContent: null }
    }
    const { text, structuredContent } = called
    const uiResource = await captureUiResource(token, resolver, ctx, text, structuredContent)
    const sources = mcpSourceSeeds(resolver)
    return uiResource ? { resultText: text, chartCandidates: [], sources, uiResource } : { resultText: text, chartCandidates: [], sources }
  }

  if (resolver.kind === 'web-search') {
    // the only producer of the model-facing text is renderWebSearchForModel
    // (untrusted-content envelope); a failure throws WebSearchError, whose
    // fixed message the turn hands to the model as `ERROR: …`
    const result = await searchWeb(String(args.query ?? args.q ?? ''), {
      limit: args.limit,
      token,
      email: ctx.email,
      signal: ctx.signal,
      callId: ctx.toolCallId as string | null | undefined,
      env: await webSearchEngine.env(ctx.email as string, token as string),
    })
    return { resultText: renderWebSearchForModel(result), chartCandidates: [], sources: webSearchSourceSeeds(result) }
  }

  if (resolver.kind === 'web-fetch') {
    const url = String(args.url || '')
    const prov = ctx.urlProvenance
    const known = !!prov && urlInPriorContext(url, prov)
    // a credential-looking URL must come from the user's own words, not from a search result or the model
    if (!known || (looksLikeCredentialUrl(url) && !urlInUserText(url, prov as UrlProvenance))) {
      let host = ''
      try { host = new URL(url).hostname } catch { /* unparsable: nothing to log */ }
      if (host) logEgress({ surface: 'web_fetch', kind: 'url', hosts: [host] })
      return { resultText: JSON.stringify({ error: 'url_not_in_prior_context' }), chartCandidates: [] }
    }
    const page = await fetchWebPage(url, { maxChars: args.max_chars })
    return { resultText: JSON.stringify(page, null, 2), chartCandidates: [], sources: webFetchSourceSeeds(url, page.title) }
  }

  if (resolver.kind === 'mcp-external-error') {
    return { resultText: `ERROR: ${resolver.error}`, chartCandidates: [] }
  }

  const { ref } = resolver
  const paramNames = ref.params.map((_: unknown, i: number) => `p${i}`)
  const stmt = `SELECT ${quoteIdent(ref.catalog)}.${quoteIdent(ref.schema)}.${quoteIdent(ref.name)}(${paramNames.map((n: string) => `:${n}`).join(', ')})`
  const parameters = ref.params.map((p: Json, i: number) => ({
    name: paramNames[i],
    type: p.type,
    value: coerceArg(args[p.name], p.type),
  }))
  const { rows } = await execStatement(token, stmt, parameters, { warehouseId: warehouseId() })
  const val = rows[0]?.[0]
  return { resultText: val == null ? '(sem retorno)' : String(val), chartCandidates: [], sources: ucFunctionSourceSeeds(ref) }
}
