import { authed } from './authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import * as dbDecks from '../db/decks.ts'
import * as dbDocuments from '../db/documents.ts'
import * as dbUsageLedger from '../db/usageLedger.ts'
import { completeWithUsage } from '../llm.ts'
import { setUsageSession, setUsageKind } from '../usage.ts'
import { sanitizeDocument } from '../domains/chat/blocks.ts'
import { renderDocx } from '../docx-export.ts'
import { getUserModels, resolveModelId } from '../models.ts'
import { auth as realAuth } from '../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { extractJson } from '../lib/tweak.ts'
import { setArtifactHeaders } from '../domains/artifacts/artifactHeaders.ts'
import { refuseReadOnly } from '../lib/artifactReadOnly.ts'
import { readBaseRevision, refuseBadRevision, refuseMissingBase, sendBusy, sendConflict, warnMissingBase } from '../lib/artifactRevision.ts'
import { logger } from '../log.ts'
import { keepLease } from '../domains/artifacts/artifactLease.ts'
import { isLeaseBusy } from '../lib/artifactBusy.ts'
import { readStudioWrite } from '../lib/studioWrite.ts'

interface DocumentRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  artifactSessionId?: typeof dbUsageLedger.artifactSessionId
  getDocument?: typeof dbDocuments.getDocument
  updateDocument?: typeof dbDocuments.updateDocument
  claimDocumentTweak?: typeof dbDocuments.claimDocumentTweak
  releaseDocumentTweak?: typeof dbDocuments.releaseDocumentTweak
  artifactBusy?: typeof dbDecks.artifactBusy
}

// `deps` overrides the collaborators in tests; production passes nothing.
export default function registerDocumentRoutes(app: Express, deps: DocumentRouteDeps = {}) {
  const {
    auth = realAuth,
    ensureReady = realEnsureReady,
    artifactSessionId = dbUsageLedger.artifactSessionId,
    getDocument = dbDocuments.getDocument,
    updateDocument = dbDocuments.updateDocument,
    claimDocumentTweak = dbDocuments.claimDocumentTweak,
    releaseDocumentTweak = dbDocuments.releaseDocumentTweak,
    artifactBusy = dbDecks.artifactBusy,
  } = deps
  // ---- documents (prose sibling of decks/spreadsheets) ----
  app.get('/api/documents/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const document = await getDocument(authed(req).email, authed(req).token, (req.params.id as string))
      if (!document) return res.status(404).json({ error: 'documento não encontrado' })
      res.json({ document })
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // The write matched no row: someone saved first (a stale base), the AI-edit lease was no longer ours
  // (`fenced`), or the row is gone (swept by the retention job since the read).
  async function afterLostWrite(req: Request, res: Response, base: number | null | undefined, fenced = false) {
    const now = await getDocument(authed(req).email, authed(req).token, (req.params.id as string))
    if (!now) return res.status(404).json({ error: 'documento não encontrado' })
    if (base != null && now.revision !== base) return sendConflict(res, 'document', now)
    // another edit holds it (an AI edit, the chat's own turn): 409 document_busy {phase, retryAfterMs}, the lease read under the caller's RLS
    const busy = await artifactBusy(authed(req).email, authed(req).token, 'document', (req.params.id as string)).catch(() => null)
    if (busy) return sendBusy(res, 'document', busy)
    if (fenced) return sendBusy(res, 'document') // the lease lapsed during a slow model call and a successor holds it
    return res.status(404).json({ error: 'documento não encontrado' })
  }
  const releaseLease = async (req: Request, claim: unknown) => {
    try {
      await releaseDocumentTweak(authed(req).email, authed(req).token, (req.params.id as string), claim)
    } catch (e) {
      logger.warn('document tweak lease release failed', { err: e })
    }
  }

  // Studio: persist an edited document (title + markdown), revalidated by the same
  // sanitizer as generation so a hand-edit can't write an empty/oversized doc.
  app.patch('/api/documents/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const existing = await getDocument(authed(req).email, authed(req).token, (req.params.id as string))
      if (!existing) return res.status(404).json({ error: 'documento não encontrado' })
      if (refuseReadOnly(res, existing)) return
      // optimistic concurrency (SH4): the save names the revision it was based on
      const rev = readBaseRevision(req)
      if (refuseBadRevision(res, 'document', rev)) return
      if (refuseMissingBase(res, rev, existing)) return // live-shared: a save names its base (SH7)
      if (rev.base == null) warnMissingBase('document', 'PATCH /api/documents/:id')
      const sanitized = sanitizeDocument({ type: 'document', title: req.body?.title, markdown: req.body?.markdown })
      if (!sanitized) return res.status(400).json({ error: 'documento inválido' })
      const saved = await updateDocument(authed(req).email, authed(req).token, (req.params.id as string), sanitized.title, sanitized.markdown, rev.base as null, null as null, readStudioWrite(req.body))
      if (!saved) return afterLostWrite(req, res, rev.base)
      res.json({ document: { id: String((req.params.id as string)), title: sanitized.title, markdown: sanitized.markdown, revision: saved.revision } })
    } catch (e) {
      // the database's own lock (55006): a lease was taken between the check and the write: the same 409 document_busy, never a 500
      if (isLeaseBusy(e)) return sendBusy(res, 'document', await artifactBusy(authed(req).email, authed(req).token, 'document', (req.params.id as string)).catch(() => null))
      res.status(500).json({ error: (e as Error).message })
    }
  })

  // Natural-language "tweak" (mirrors decks/spreadsheets): the Studio sends an
  // instruction (content OR style); the model returns the full revised markdown,
  // revalidated and persisted. Synchronous, non-streaming.
  const DOC_TWEAK_MAX_TOKENS = 32768
  app.post('/api/documents/:id/tweak', auth, async (req, res) => {
    // the AI-edit lease this request holds (SH4); see POST /api/spreadsheets/:id/tweak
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
      const doc = await getDocument(authed(req).email, authed(req).token, (req.params.id as string))
      if (!doc) return res.status(404).json({ error: 'documento não encontrado' })
      if (refuseReadOnly(res, doc)) return // before any model call
      // a tweak based on a document that has moved on conflicts before the model is called
      const rev = readBaseRevision(req)
      if (refuseBadRevision(res, 'document', rev)) return
      if (refuseMissingBase(res, rev, doc)) return
      if (rev.base == null) warnMissingBase('document', 'POST /api/documents/:id/tweak')
      else if (rev.base !== doc.revision) return sendConflict(res, 'document', doc)
      setUsageKind('tweak') // cost ledger: an AI edit, charged to the document's chat
      setUsageSession(await artifactSessionId(authed(req).email, authed(req).token, 'document', (req.params.id as string)))
      const instruction = String(req.body?.instruction || '').trim().slice(0, 2000)
      if (!instruction) return res.status(400).json({ error: 'instrução vazia' })
      if ((doc.markdown || '').length > 120_000) {
        return res.status(422).json({ error: 'o documento é grande demais para editar de uma vez' })
      }
      const system =
        'Você edita um DOCUMENTO de texto do AI Prism, escrito em Markdown. Aplique a alteração pedida ' +
        '(de CONTEÚDO e/ou de ESTILO/tom/formatação), preservando o resto do documento e a estrutura ' +
        'markdown (títulos #, listas, tabelas, negrito/itálico, citações). Mantenha (ou melhore) a ' +
        'qualidade e o idioma do texto. Responda APENAS com um objeto JSON ' +
        '{"title":"...","markdown":"..."} — sem cercas de markdown ao redor do JSON e sem comentários.'
      const user = `Documento atual (JSON):\n${JSON.stringify({ title: doc.title, markdown: doc.markdown })}\n\nInstrução: ${instruction}`

      // Preview mode (mirrors decks/spreadsheets): return the edited document WITHOUT persisting so the
      // Studio can show it with Accept/Discard; the client persists on accept via PATCH. Only a plain
      // (non-preview) tweak saves here, and only that one takes the lease, BEFORE the model is called.
      const preview = req.body?.preview === true
      // versioning-v2: the lease is taken in BOTH modes (a preview holds it while the model, and later the visual review, work), BEFORE the model is called;
      // the holder renews it every 30 s and gives it back on every way out
      {
        const got = await claimDocumentTweak(authed(req).email, authed(req).token, (req.params.id as string), rev.base as null)
        if (!got) return afterLostWrite(req, res, rev.base, true)
        held = { ...got, stop: keepLease({ email: String(authed(req).email), token: authed(req).token, kind: 'document', id: String(req.params.id), claim: got.claim, revision: got.revision }) }
      }
      // the final write must still find the revision the lease was taken at (a save in between wins)
      const writeBase = held ? held.revision : rev.base

      await getUserModels(authed(req))
      const model = resolveModelId(req.body?.model)
      const { text: out, usage: docUsage } = await completeWithUsage(authed(req).token, model, [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ], { maxTokens: DOC_TWEAK_MAX_TOKENS, temperature: 0.3 })

      const parsed = extractJson(out) as { title?: string; markdown?: string } | null
      if (parsed == null) return res.status(422).json({ error: 'o modelo não devolveu um JSON válido — tente reformular a instrução' })
      const sanitized = sanitizeDocument({ type: 'document', title: parsed.title || doc.title, markdown: parsed.markdown })
      if (!sanitized) return res.status(422).json({ error: 'a edição resultou em um documento inválido' })
      // the model call took seconds: someone may have saved, or the chat been swept, meanwhile
      let revision = doc.revision
      if (!preview) {
        const saved = await updateDocument(authed(req).email, authed(req).token, (req.params.id as string), sanitized.title, sanitized.markdown, writeBase as null, (held?.claim ?? null))
        if (!saved) return afterLostWrite(req, res, writeBase, held != null)
        held.stop?.()
        held = null // the write cleared the lease
        revision = saved.revision
      }
      res.json({ document: { id: String((req.params.id as string)), title: sanitized.title, markdown: sanitized.markdown, revision }, usage: docUsage, model, preview })
    } catch (e) {
      if (isLeaseBusy(e)) return sendBusy(res, 'document', await artifactBusy(authed(req).email, authed(req).token, 'document', (req.params.id as string)).catch(() => null))
      res.status(500).json({ error: (e as Error).message })
    } finally {
      // a way out that sent no answer through res.json: still give the lease back
      if (held) {
        held.stop?.()
        await releaseLease(req, held.claim)
      }
    }
  })

  // Export: DOCX (rendered OOXML) or Markdown (raw). PDF is done client-side
  // (print), so no server route is needed for it.
  app.get('/api/documents/:id/export', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const document = await getDocument(authed(req).email, authed(req).token, (req.params.id as string))
      if (!document) return res.status(404).json({ error: 'documento não encontrado' })
      const fmt = String(req.query.format || 'docx').toLowerCase()
      const safeName = (document.title || 'documento').replace(/[^\w-]+/g, '_').slice(0, 60) || 'documento'
      if (fmt === 'md' || fmt === 'markdown') {
        setArtifactHeaders(res, { contentType: 'text/markdown; charset=utf-8', filename: `${safeName}.md` })
        return res.send(document.markdown || '')
      }
      const buf = await renderDocx(document)
      setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: `${safeName}.docx` })
      res.send(buf)
    } catch (e) {
      res.status(500).json({ error: (e as Error).message })
    }
  })
}
