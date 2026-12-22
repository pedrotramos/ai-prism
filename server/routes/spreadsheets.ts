import { authed } from './authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import * as dbDeckTemplates from '../db/deckTemplates.ts'
import * as dbDecks from '../db/decks.ts'
import * as dbSpreadsheets from '../db/spreadsheets.ts'
import * as dbUsageLedger from '../db/usageLedger.ts'
import { completeWithUsage } from '../llm.ts'
import { setUsageSession, setUsageKind } from '../usage.ts'
import { sanitizeSpreadsheet, parseInlineImages, MAX_TWEAK_IMAGES } from '../domains/chat/blocks.ts'
import { renderXlsx } from '../xlsx-export.ts'
import { getUserModels, resolveModelId } from '../models.ts'
import { auth as realAuth } from '../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { attachImagesToLastUserTurn } from '../domains/chat/turn.ts'
import { extractJson } from '../lib/tweak.ts'
import { setArtifactHeaders } from '../domains/artifacts/artifactHeaders.ts'
import { refuseReadOnly } from '../lib/artifactReadOnly.ts'
import { readBaseRevision, refuseBadRevision, refuseMissingBase, sendBusy, sendConflict, warnMissingBase } from '../lib/artifactRevision.ts'
import { logger } from '../log.ts'
import { keepLease } from '../domains/artifacts/artifactLease.ts'
import { isLeaseBusy } from '../lib/artifactBusy.ts'
import { readStudioWrite } from '../lib/studioWrite.ts'

// blocks.js is JS: its inferred return type omits the optional `instructions`
interface SanitizedSpreadsheet {
  title: unknown
  sheets: unknown
  instructions?: unknown
}

interface SpreadsheetRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  getSelectedDeckTemplate?: typeof dbDeckTemplates.getSelectedDeckTemplate
  artifactSessionId?: typeof dbUsageLedger.artifactSessionId
  getSpreadsheet?: typeof dbSpreadsheets.getSpreadsheet
  updateSpreadsheet?: typeof dbSpreadsheets.updateSpreadsheet
  claimSpreadsheetTweak?: typeof dbSpreadsheets.claimSpreadsheetTweak
  releaseSpreadsheetTweak?: typeof dbSpreadsheets.releaseSpreadsheetTweak
  artifactBusy?: typeof dbDecks.artifactBusy
}

// `deps` overrides the collaborators in tests; production passes nothing.
export default function registerSpreadsheetRoutes(app: Express, deps: SpreadsheetRouteDeps = {}) {
  const {
    auth = realAuth,
    ensureReady = realEnsureReady,
    getSelectedDeckTemplate = dbDeckTemplates.getSelectedDeckTemplate,
    artifactSessionId = dbUsageLedger.artifactSessionId,
    getSpreadsheet = dbSpreadsheets.getSpreadsheet,
    updateSpreadsheet = dbSpreadsheets.updateSpreadsheet,
    claimSpreadsheetTweak = dbSpreadsheets.claimSpreadsheetTweak,
    releaseSpreadsheetTweak = dbSpreadsheets.releaseSpreadsheetTweak,
    artifactBusy = dbDecks.artifactBusy,
  } = deps
  // ---- spreadsheets (tabular sibling of decks) ----
  app.get('/api/spreadsheets/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const spreadsheet = await getSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string))
      if (!spreadsheet) return res.status(404).json({ error: 'planilha não encontrada' })
      res.json({ spreadsheet })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  app.get('/api/spreadsheets/:id/export', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const spreadsheet = await getSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string))
      if (!spreadsheet) return res.status(404).json({ error: 'planilha não encontrada' })
      // the workbook wears the user's selected design system (same as decks)
      const template = await getSelectedDeckTemplate(authed(req).email, authed(req).token)
      const buf = await renderXlsx(spreadsheet, template)
      const safeName = (spreadsheet.title || 'planilha').replace(/[^\w-]+/g, '_').slice(0, 60) || 'planilha'
      setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${safeName}.xlsx` })
      res.send(buf)
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // The write matched no row: someone saved first (a stale base), the AI-edit lease was no longer ours
  // (`fenced`), or the row is gone (swept by the retention job since the read).
  async function afterLostWrite(req: Request, res: Response, base: number | null | undefined, fenced = false) {
    const now = await getSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string))
    if (!now) return res.status(404).json({ error: 'planilha não encontrada' })
    if (base != null && now.revision !== base) return sendConflict(res, 'spreadsheet', now)
    // another edit holds it (an AI edit, the chat's own turn): 409 spreadsheet_busy {phase, retryAfterMs}, the lease read under the caller's RLS
    const busy = await artifactBusy(authed(req).email, authed(req).token, 'spreadsheet', (req.params.id as string)).catch(() => null)
    if (busy) return sendBusy(res, 'spreadsheet', busy)
    if (fenced) return sendBusy(res, 'spreadsheet') // the lease lapsed during a slow model call and a successor holds it
    return res.status(404).json({ error: 'planilha não encontrada' })
  }
  const releaseLease = async (req: Request, claim: unknown) => {
    try {
      await releaseSpreadsheetTweak(authed(req).email, authed(req).token, (req.params.id as string), claim)
    } catch (e) {
      logger.warn('spreadsheet tweak lease release failed', { err: e })
    }
  }

  // Studio: persist a full edited spec (revalidated by the same sanitizer as
  // generation, so a hand-edit can never write a shape the renderer can't lay out).
  app.patch('/api/spreadsheets/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const existing = await getSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string))
      if (!existing) return res.status(404).json({ error: 'planilha não encontrada' })
      if (refuseReadOnly(res, existing)) return
      // optimistic concurrency (SH4): the save names the revision it was based on
      const rev = readBaseRevision(req)
      if (refuseBadRevision(res, 'spreadsheet', rev)) return
      if (refuseMissingBase(res, rev, existing)) return // live-shared: a save names its base (SH7)
      if (rev.base == null) warnMissingBase('spreadsheet', 'PATCH /api/spreadsheets/:id')
      const sanitized = sanitizeSpreadsheet({ type: 'spreadsheet', ...(req.body || {}) }) as SanitizedSpreadsheet | null
      if (!sanitized) return res.status(400).json({ error: 'planilha inválida' })
      const spec: SanitizedSpreadsheet = { title: sanitized.title, sheets: sanitized.sheets }
      if (sanitized.instructions) spec.instructions = sanitized.instructions
      const saved = await updateSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string), sanitized.title, spec, rev.base as null, null as null, readStudioWrite(req.body))
      if (!saved) return afterLostWrite(req, res, rev.base)
      res.json({ spreadsheet: { id: String((req.params.id as string)), ...spec, revision: saved.revision } })
    } catch (e) {
      // the database's own lock (55006): a lease was taken between the check and the write: the same 409 spreadsheet_busy, never a 500
      if (isLeaseBusy(e)) return sendBusy(res, 'spreadsheet', await artifactBusy(authed(req).email, authed(req).token, 'spreadsheet', (req.params.id as string)).catch(() => null))
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // Natural-language "tweak" (mirrors /api/decks/:id/tweak): the Studio sends an
  // instruction, optionally scoped to one sheet; the model returns the revised
  // spec JSON, revalidated by sanitizeSpreadsheet and persisted. One focused edit,
  // synchronous and non-streaming. Formulas stay position-free (token) refs — the
  // same contract SPREADSHEET_POLICY teaches — so the renderer resolves them.
  const SS_TWEAK_MAX_TOKENS = 16384
  app.post('/api/spreadsheets/:id/tweak', auth, async (req, res) => {
    // the AI-edit lease this request holds (SH4), until its write clears it or the finally gives it back,
    // and given back BEFORE any answer that did not write goes out (a client that retries at once never
    // meets its own stale lease)
    let held: { claim: string; revision: number; stop?: () => void } | null = null
    const sendJson = res.json.bind(res)
    res.json = (body: unknown) => {
      if (!held) return sendJson(body)
      const lease = held
      held = null
      lease.stop?.() // the renewal ends before the lease is given back
      releaseLease(req, lease.claim).finally(() => sendJson(body))
      return res
    }
    try {
      await ensureReady(authed(req))
      const ss = await getSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string))
      if (!ss) return res.status(404).json({ error: 'planilha não encontrada' })
      if (refuseReadOnly(res, ss)) return // before any model call
      // a tweak based on a workbook that has moved on conflicts before the model is called
      const rev = readBaseRevision(req)
      if (refuseBadRevision(res, 'spreadsheet', rev)) return
      if (refuseMissingBase(res, rev, ss)) return
      if (rev.base == null) warnMissingBase('spreadsheet', 'POST /api/spreadsheets/:id/tweak')
      else if (rev.base !== ss.revision) return sendConflict(res, 'spreadsheet', ss)
      // more attachments than the model request carries: say so (the client shows its own
      // localized copy for the code) instead of dropping the extra ones in silence
      if (Array.isArray(req.body?.images) && req.body.images.length > MAX_TWEAK_IMAGES) {
        return res.status(400).json({
          code: 'spreadsheet_too_many_images',
          limit: MAX_TWEAK_IMAGES,
          error: `no máximo ${MAX_TWEAK_IMAGES} imagens por edição com IA`,
        })
      }
      setUsageKind('tweak') // cost ledger: an AI edit, charged to the sheet's chat
      setUsageSession(await artifactSessionId(authed(req).email, authed(req).token, 'spreadsheet', (req.params.id as string)))
      const instruction = String(req.body?.instruction || '').trim().slice(0, 2000)
      if (!instruction) return res.status(400).json({ error: 'instrução vazia' })
      const sheetIndex = Number.isInteger(req.body?.sheetIndex) ? req.body.sheetIndex : null
      const scoped = sheetIndex != null && ss.sheets?.[sheetIndex] ? ss.sheets[sheetIndex] : null

      const system =
        (scoped
          ? 'Você edita UMA ABA de uma planilha (workbook) do AI Prism, representada em JSON. O schema é o dos blocos `spreadsheet`: a aba tem "name", "purpose"?, "freeze"?, "blocks" (lista ordenada de title/note/section/spacer/table) e "charts"?.'
          : 'Você edita uma PLANILHA (workbook) inteira do AI Prism, representada em JSON ({"title","instructions"?,"sheets":[...]}, schema dos blocos `spreadsheet`).') +
        ' Aplique SOMENTE a alteração pedida, preservando todo o resto intacto (colunas, roles, formatos, dropdowns, nomes de abas que não precisar mudar). ' +
        'REGRA CRÍTICA DE FÓRMULAS: nunca use referências A1 absolutas (ex.: "=B14-C14"). Use tokens que o app resolve: [@Coluna] (mesma linha), [Aba!Coluna] (coluna inteira de outra aba), [#nome] (célula nomeada). ' +
        'Nunca invente dados numéricos novos — para um template, deixe entradas vazias e fórmulas prontas. ' +
        'Responda APENAS com o JSON atualizado' + (scoped ? ' DESSA aba' : ' do workbook') + ', sem cercas de markdown e sem comentários.'

      const target = scoped || { title: ss.title, instructions: ss.instructions, sheets: ss.sheets }
      const strippedJson = JSON.stringify(target)
      if (strippedJson.length > 60_000) {
        return res.status(422).json({ error: 'a planilha é grande demais para editar de uma vez — edite uma aba por vez' })
      }
      const user = `JSON atual:\n${strippedJson}\n\nInstrução: ${instruction}`

      // reference images (item 9) — spreadsheets use them ONLY as visual reference
      // (no insertion into cells), so the raster vision channel is all we need.
      const visionInput = parseInlineImages(req.body?.images).filter((im) => im.vision).map((im) => ({ dataUrl: im.vision }))
      const systemWithImages = system + (visionInput.length ? ' O usuário anexou imagem(ns) de referência — use-as como guia ao aplicar a instrução.' : '')

      // preview mode (mirrors decks): return the edited spec WITHOUT persisting so the Studio can show it
      // with Accept/Discard; the client persists on accept via PATCH /api/spreadsheets/:id. Only a plain
      // (non-preview) tweak saves here, and only that one takes the lease: a second simultaneous edit
      // from the same base is refused BEFORE the model is called, spending nothing.
      const preview = req.body?.preview === true
      // versioning-v2: the lease is taken in BOTH modes (a preview holds it while the model, and later the visual review, work), BEFORE the model is called;
      // the holder renews it every 30 s and gives it back on every way out
      {
        const got = await claimSpreadsheetTweak(authed(req).email, authed(req).token, (req.params.id as string), rev.base as null)
        if (!got) return afterLostWrite(req, res, rev.base, true)
        held = { ...got, stop: keepLease({ email: String(authed(req).email), token: authed(req).token, kind: 'spreadsheet', id: String(req.params.id), claim: got.claim, revision: got.revision }) }
      }
      // the final write must still find the revision the lease was taken at (a save in between wins)
      const writeBase = held ? held.revision : rev.base

      await getUserModels(authed(req))
      const model = resolveModelId(req.body?.model)
      const ssMessages = [
        { role: 'system', content: systemWithImages },
        { role: 'user', content: user },
      ]
      attachImagesToLastUserTurn(ssMessages, visionInput)
      const { text: out, usage: ssUsage } = await completeWithUsage(authed(req).token, model, ssMessages, { maxTokens: SS_TWEAK_MAX_TOKENS, temperature: 0.2 })

      const parsed = extractJson(out)
      if (parsed == null) return res.status(422).json({ error: 'o modelo não devolveu um JSON válido — tente reformular a instrução' })

      let nextSpec
      if (scoped) {
        const sheets = [...ss.sheets]
        sheets[sheetIndex] = parsed
        nextSpec = { type: 'spreadsheet', title: ss.title, instructions: ss.instructions, sheets }
      } else {
        nextSpec = { type: 'spreadsheet', ...parsed }
      }
      const revalidated = sanitizeSpreadsheet(nextSpec) as SanitizedSpreadsheet | null
      if (!revalidated) return res.status(422).json({ error: 'a edição resultou em uma planilha inválida' })
      const spec: SanitizedSpreadsheet = { title: revalidated.title, sheets: revalidated.sheets }
      if (revalidated.instructions) spec.instructions = revalidated.instructions
      // the model call took seconds: someone may have saved, or the chat been swept, meanwhile
      let revision = ss.revision
      if (!preview) {
        const saved = await updateSpreadsheet(authed(req).email, authed(req).token, (req.params.id as string), revalidated.title, spec, writeBase as null, (held?.claim ?? null))
        if (!saved) return afterLostWrite(req, res, writeBase, held != null)
        held.stop?.()
        held = null // the write cleared the lease
        revision = saved.revision
      }
      res.json({ spreadsheet: { id: String((req.params.id as string)), ...spec, revision }, usage: ssUsage, model, preview })
    } catch (e) {
      if (isLeaseBusy(e)) return sendBusy(res, 'spreadsheet', await artifactBusy(authed(req).email, authed(req).token, 'spreadsheet', (req.params.id as string)).catch(() => null))
      res.status(500).json({ error: (e as Error).message })
    } finally {
      // a way out that sent no answer through res.json: still give the lease back
      if (held) {
        held.stop?.()
        await releaseLease(req, held.claim)
      }
    }
  })
}
