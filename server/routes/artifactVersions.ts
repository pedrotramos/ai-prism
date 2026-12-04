// The versions API (versioning-v3, design-versioning.md §4.7, §4.9, §12). Every route runs under withTx (identity + RLS) and repeats the owner / membership rule in
// its WHERE (server/db/artifactVersions.ts, artifactVersionsApi.ts). "Missing" and "not yours" are the same 404, so an id never confirms that an artifact exists.
// No error body carries content (no title, no slide, no cell, no markdown, no lease token); the messages are in pt, en and es (Accept-Language, pt by default).
//
//   GET  /api/artifacts/:kind/:id/state                  read   200 ArtifactState (phase only while the lease is live, retryAfterMs then; never the claim) | 404 artifact_not_found
//   GET  /api/artifacts/:kind/:id/versions?cursor=       read   200 { items, draft, phase, nextCursor } newest first, 50 per page, keyset cursor; a legacy row (version_no 0) lists a
//                                                               synthetic v1 | 400 invalid_cursor | 404 artifact_not_found
//   GET  /api/artifacts/:kind/:id/versions/:n            read   200 ArtifactVersion (with content) | 404 version_not_found (missing, still open, another artifact's, or unreadable)
//   GET  /api/artifacts/:kind/:id/versions/:n/export     read   the version rendered by the existing renderers: spreadsheet → .xlsx; document → .docx or ?format=md.
//                                                               A deck has no server-side native renderer: it is the POST below | 400 export_unsupported
//   POST /api/artifacts/deck/:id/versions/:n/export      read   { slides: paint-ops, embedFonts? } → the native .pptx of THAT version (renderPptxFromOps), exactly like
//                                                               POST /api/decks/:id/export-html does for the head; the client extracts the ops off the rendered version
//   POST /api/artifacts/:kind/:id/versions               write  If-Match HEADER required (a body baseRevision does not count). "Save version": seals the draft as vN+1 → 200 { versionNo, revision, created }
//   POST /api/artifacts/:kind/:id/versions/:n/restore    write  If-Match HEADER required. Seals the draft, then vN+1 = vK → 200 { versionNo, revision, created: true }
//          Both writes: 428 revision_required | 400 <kind>_revision_invalid | 404 artifact_not_found | 403 artifact_read_only | 409 <kind>_conflict {revision}
//          | 409 <kind>_busy {phase, retryAfterMs} (a lease held by someone else, or the database's 55006: the same helper the save routes use). They take no lease.
//   :kind is deck | spreadsheet | document (an image has no versions: 400 invalid_kind); 400 invalid_id | invalid_version for a malformed path.
import { authed } from './authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import * as api from '../db/artifactVersionsApi.ts'
import { getSelectedDeckTemplate as realGetTemplate } from '../db.ts'
import { readArtifactBusy } from '../artifactLease.ts'
import { renderXlsx as realRenderXlsx } from '../xlsx-export.ts'
import { renderDocx as realRenderDocx } from '../docx-export.ts'
import { renderPptxFromOps as realRenderPptxFromOps } from '../decks.ts'
import { setArtifactHeaders } from '../artifactHeaders.ts'
import { isLeaseBusy } from '../lib/artifactBusy.ts'
import { readBaseRevision } from '../lib/deckRevision.ts'
import { sendVersionBusy, sendVersionConflict, sendVersionError, sendVersionRevisionInvalid } from '../lib/versionErrors.ts'
import { logger } from '../log.ts'
import { VERSIONED_KINDS } from '../../shared/artifactVersions.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'

const ID_RE = /^\d{1,18}$/
const VERSION_RE = /^[1-9]\d{0,8}$/
const CURSOR_RE = /^\d{1,9}$/

interface VersionRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  getState?: typeof api.getState
  listVersions?: typeof api.listVersions
  getVersion?: typeof api.getVersion
  sealDraft?: typeof api.sealDraft
  restoreVersion?: typeof api.restoreVersion
  readBusy?: typeof readArtifactBusy
  getTemplate?: typeof realGetTemplate
  renderXlsx?: typeof realRenderXlsx
  renderDocx?: typeof realRenderDocx
  renderPptxFromOps?: typeof realRenderPptxFromOps
}

/** a name safe for a download, from a version's title */
const safeName = (title: unknown, fallback: string) => String(title || fallback).replace(/[^\w-]+/g, '_').slice(0, 60) || fallback

// `deps` overrides the collaborators in tests; production passes nothing.
export default function registerArtifactVersionRoutes(app: Express, deps: VersionRouteDeps = {}) {
  const {
    auth = realAuth,
    ensureReady = realEnsureReady,
    getState = api.getState,
    listVersions = api.listVersions,
    getVersion = api.getVersion,
    sealDraft = api.sealDraft,
    restoreVersion = api.restoreVersion,
    readBusy = readArtifactBusy,
    getTemplate = realGetTemplate,
    renderXlsx = realRenderXlsx,
    renderDocx = realRenderDocx,
    renderPptxFromOps = realRenderPptxFromOps,
  } = deps

  /** The kind and id of the path, or the 400 that says which is wrong (an image, an unknown kind, a non-numeric id). */
  function target(req: Request, res: Response): { kind: VersionedKind; id: string } | null {
    const kind = req.params.kind as string
    const id = req.params.id as string
    if (!(VERSIONED_KINDS as readonly string[]).includes(kind)) return void sendVersionError(req, res, 400, 'invalid_kind'), null
    if (!ID_RE.test(id)) return void sendVersionError(req, res, 400, 'invalid_id'), null
    return { kind: kind as VersionedKind, id }
  }
  function versionOf(req: Request, res: Response): number | null {
    const n = req.params.n as string
    if (!VERSION_RE.test(n)) return void sendVersionError(req, res, 400, 'invalid_version'), null
    return Number(n)
  }
  /** A database failure: nothing of it reaches the client (the log has the detail, never content). */
  function fail(req: Request, res: Response, what: string, e: unknown) {
    // the caller lost access while the request was in flight: the same 404 as "not yours"
    const lost = (e as { code?: string } | null)?.code === '42501' || /row-level security/i.test(String((e as Error | null)?.message || ''))
    if (lost) return sendVersionError(req, res, 404, 'artifact_not_found')
    logger.warn(`artifact versions: ${what} failed`, { err: e })
    return sendVersionError(req, res, 500, 'internal_error')
  }
  const ident = (req: Request) => ({ email: authed(req).email, token: authed(req).token })

  // ---- reads ----------------------------------------------------------------------------------------------------------------------------------------

  app.get('/api/artifacts/:kind/:id/state', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      const state = await getState(email, token, t.kind, t.id)
      if (!state) return sendVersionError(req, res, 404, 'artifact_not_found')
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(state)
    } catch (e) {
      fail(req, res, 'state', e)
    }
  })

  app.get('/api/artifacts/:kind/:id/versions', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    const cursor = req.query.cursor
    if (cursor !== undefined && (typeof cursor !== 'string' || !CURSOR_RE.test(cursor))) return sendVersionError(req, res, 400, 'invalid_cursor')
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      const page = await listVersions(email, token, t.kind, t.id, { cursor: cursor as string | undefined })
      if (!page) return sendVersionError(req, res, 404, 'artifact_not_found')
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(page)
    } catch (e) {
      fail(req, res, 'list', e)
    }
  })

  app.get('/api/artifacts/:kind/:id/versions/:n', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    const n = versionOf(req, res)
    if (n == null) return
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      const v = await getVersion(email, token, t.kind, t.id, n)
      if (!v) return sendVersionError(req, res, 404, 'version_not_found')
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(v)
    } catch (e) {
      fail(req, res, 'get version', e)
    }
  })

  // ---- export: the existing renderers, fed with the VERSION's content (never the head's) -------------------------------------------------------------

  app.get('/api/artifacts/:kind/:id/versions/:n/export', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    const n = versionOf(req, res)
    if (n == null) return
    const fmt = String(req.query.format ?? '').toLowerCase()
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      if (t.kind === 'deck') {
        // the native .pptx is assembled from paint-ops the CLIENT extracts off the rendered slides: there is nothing to render by GET
        const known = await getVersion(email, token, 'deck', t.id, n)
        if (!known) return sendVersionError(req, res, 404, 'version_not_found')
        return sendVersionError(req, res, 400, 'export_unsupported')
      }
      if (t.kind === 'spreadsheet' ? fmt !== '' && fmt !== 'xlsx' : fmt !== '' && !['docx', 'md', 'markdown'].includes(fmt)) return sendVersionError(req, res, 400, 'invalid_format')
      const v = await getVersion(email, token, t.kind, t.id, n)
      if (!v) return sendVersionError(req, res, 404, 'version_not_found')
      const content = (v.content && typeof v.content === 'object' ? v.content : {}) as Record<string, unknown>
      if (t.kind === 'spreadsheet') {
        // the workbook wears the caller's selected design system, as the head's export does
        const template = await getTemplate(email, token)
        const buf = await renderXlsx({ title: v.title, ...((content.spec && typeof content.spec === 'object' ? content.spec : {}) as object) } as never, template)
        setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${safeName(v.title, 'planilha')}.xlsx` })
        return void res.send(buf)
      }
      const markdown = typeof content.markdown === 'string' ? content.markdown : ''
      if (fmt === 'md' || fmt === 'markdown') {
        setArtifactHeaders(res, { contentType: 'text/markdown; charset=utf-8', filename: `${safeName(v.title, 'documento')}.md` })
        return void res.send(markdown)
      }
      const buf = await renderDocx({ title: v.title, markdown })
      setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: `${safeName(v.title, 'documento')}.docx` })
      res.send(buf)
    } catch (e) {
      fail(req, res, 'export', e)
    }
  })

  app.post('/api/artifacts/:kind/:id/versions/:n/export', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    const n = versionOf(req, res)
    if (n == null) return
    // only a deck has a native pptx to assemble from the client's paint-ops; the others export by GET
    if (t.kind !== 'deck') return sendVersionError(req, res, 400, 'export_unsupported')
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      const v = await getVersion(email, token, 'deck', t.id, n)
      if (!v) return sendVersionError(req, res, 404, 'version_not_found')
      const slides = Array.isArray(req.body?.slides) ? req.body.slides : []
      if (!slides.length) return sendVersionError(req, res, 400, 'no_slides')
      // a guard against a client that extracted the ops off the wrong deck (the head's while the user looks at v3), and the bound on the work: the count of slide
      // entries must be the version's own (never more than what was stored), whatever the bytes. Checked before the renderer or the template are touched.
      const stored = (v.content as { slides?: unknown } | null)?.slides
      if (slides.length !== (Array.isArray(stored) ? stored.length : 0) || !slides.every((s: unknown) => s != null && typeof s === 'object' && !Array.isArray(s))) return sendVersionError(req, res, 400, 'export_slides_mismatch')
      // high-fidelity option: embed the design system's font files so the deck renders in the brand face where the font isn't installed
      const embedFonts = req.body?.embedFonts === true
      const template = embedFonts ? await getTemplate(email, token) : null
      const buf = await renderPptxFromOps({ title: v.title }, slides, { embedFonts, fontAssets: template?.fontAssets || [] })
      setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', filename: `${safeName(v.title, 'apresentacao')}.pptx` })
      res.send(buf)
    } catch (e) {
      fail(req, res, 'export', e)
    }
  })

  // ---- writes: save version, restore (no lease; one transaction each) -------------------------------------------------------------------------------

  /** Answers a write's outcome: 200 {versionNo, revision} or the refusal, in the same shape the save routes use. */
  function answer(req: Request, res: Response, kind: VersionedKind, r: Awaited<ReturnType<typeof api.sealDraft>>) {
    if (r.ok) return res.json({ versionNo: r.versionNo, revision: r.revision, created: r.created })
    switch (r.reason) {
      case 'not_found': return sendVersionError(req, res, 404, 'artifact_not_found')
      case 'version_not_found': return sendVersionError(req, res, 404, 'version_not_found')
      case 'read_only': return sendVersionError(req, res, 403, 'artifact_read_only')
      case 'conflict': return sendVersionConflict(req, res, kind, r.revision)
      case 'busy': return sendVersionBusy(req, res, kind, { phase: r.phase, retryAfterMs: r.retryAfterMs })
    }
  }
  /** The 409 of the database's own lock (55006): a lease was taken between the check and the write. The lease is read under the caller's RLS. */
  async function busyFromLock(req: Request, res: Response, kind: VersionedKind, id: string) {
    const { email, token } = ident(req)
    return sendVersionBusy(req, res, kind, await readBusy(email, token, kind, id).catch(() => null))
  }
  /**
   * If-Match is required, as a HEADER: a write that names no base would be a silent last-writer-wins on an artifact other people can edit. `readBaseRevision`
   * falls back to a body `baseRevision` (the save routes keep that for old tabs); these routes are new and have no old tabs, so the body is hidden from it.
   */
  function base(req: Request, res: Response, kind: VersionedKind): number | null {
    // If-Match compares STRONGLY (RFC 9110 §13.1.1): a weak validator (W/"9") can never satisfy it. The shared parser strips the `W/` prefix (the save routes
    // are lenient with old tabs), so these new routes refuse it here, with the same answer as any other malformed If-Match, before the parser sees it.
    if (/^\s*w\//i.test(req.get('if-match') ?? '')) return void sendVersionRevisionInvalid(req, res, kind), null
    const rev = readBaseRevision({ get: (name: string) => req.get(name), body: null })
    if (rev.invalid) return void sendVersionRevisionInvalid(req, res, kind), null
    if (rev.base == null) return void sendVersionError(req, res, 428, 'revision_required'), null
    return rev.base
  }

  app.post('/api/artifacts/:kind/:id/versions', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    const b = base(req, res, t.kind)
    if (b == null) return
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      answer(req, res, t.kind, await sealDraft(email, token, t.kind, t.id, b))
    } catch (e) {
      if (isLeaseBusy(e)) return void (await busyFromLock(req, res, t.kind, t.id))
      fail(req, res, 'save version', e)
    }
  })

  app.post('/api/artifacts/:kind/:id/versions/:n/restore', auth, async (req, res) => {
    const t = target(req, res)
    if (!t) return
    const n = versionOf(req, res)
    if (n == null) return
    const b = base(req, res, t.kind)
    if (b == null) return
    try {
      await ensureReady(authed(req))
      const { email, token } = ident(req)
      answer(req, res, t.kind, await restoreVersion(email, token, t.kind, t.id, n, b))
    } catch (e) {
      if (isLeaseBusy(e)) return void (await busyFromLock(req, res, t.kind, t.id))
      fail(req, res, 'restore', e)
    }
  })
}
