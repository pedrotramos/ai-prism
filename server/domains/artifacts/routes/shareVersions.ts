// The recipient routes of a `versions` share (versioning-v5, design-versioning.md §4.7, review/versioning-v3-arch.md "What the V5 brief must now say"). They mirror
// the V3 routes of an artifact and run the SAME core: the renderers and the localized errors of server/lib/versionExport.ts and server/lib/versionErrors.ts. What
// differs is the gate: the share (its token, validity, the admin switches) instead of the artifact, and the set: only the versions the share lists.
//
//   GET  /api/shares/:token/versions                  rank >= 1   200 { items: ArtifactVersionMeta[] }  the listed versions, newest first, metadata only
//   GET  /api/shares/:token/versions/:n               rank >= 1   200 ArtifactVersion (with content) | 404
//   GET  /api/shares/:token/versions/:n/export        rank >= 1   a spreadsheet's .xlsx, a document's .docx or ?format=md | 400 export_unsupported for a deck (after the read)
//   POST /api/shares/:token/versions/:n/export        rank >= 1   { slides: paint-ops, embedFonts? } → a deck version's native .pptx, the slide count guarded (400 export_slides_mismatch)
//
// ONE 404 body ({ error: 'share_not_found' }) for every way of not reading: a malformed token or number, an unlisted version, the head's number, a stranger, a revoked,
// expired or switched-off share, a share of another shape (a live or legacy-snapshot one). The 400s are about the request alone and come only for a version that was read
// (a bad ?format= is the exception: it names no version content). A `versions` recipient has no other route: /api/artifacts/* answers her 404 (there is no head policy for her).
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, Response } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import * as shares from '../../../db/shares.ts'
import { getSharedVersion, listSharedVersions } from '../../../db/shareVersions.ts'
import { getSelectedDeckTemplate as realGetTemplate } from '../../../db/deckTemplates.ts'
import { renderXlsx as realRenderXlsx } from '../../../xlsx-export.ts'
import { renderDocx as realRenderDocx } from '../../../docx-export.ts'
import { renderPptxFromOps as realRenderPptxFromOps } from '../../../decks.ts'
import { exportFormatOk, sendDeckVersionPptx, sendSheetOrDocExport } from '../../../lib/versionExport.ts'
import { sendVersionError } from '../../../lib/versionErrors.ts'
import { isShareToken } from '../shareAccess.ts'
import { logger } from '../../../log.ts'
import { thumbnailFlag } from '../thumbnails/urls.ts'
import { sharedThumbnailPath, thumbnailsEnabled } from '../../../../shared/thumbnails.ts'
import type { ThumbKind } from '../../../../shared/thumbnails.ts'

const VERSION_RE = /^[1-9]\d{0,8}$/

export interface ShareVersionRouteDeps {
  getTemplate?: typeof realGetTemplate
  renderXlsx?: typeof realRenderXlsx
  renderDocx?: typeof realRenderDocx
  renderPptxFromOps?: typeof realRenderPptxFromOps
}

/** `notFound` answers the share's one 404 (and records the denial row), as the other share routes do. */
export default function registerShareVersionRoutes(app: Express, notFound: (req: Request, res: Response, shareId: unknown) => Promise<unknown>, deps: ShareVersionRouteDeps = {}) {
  const { getTemplate = realGetTemplate, renderXlsx = realRenderXlsx, renderDocx = realRenderDocx, renderPptxFromOps = realRenderPptxFromOps } = deps
  const ready = realEnsureReady
  const who = (req: Request) => ({ email: authed(req).email, token: authed(req).token })
  const fail = (res: Response, what: string, e: unknown) => {
    logger.warn(`share versions: ${what} failed`, { err: e })
    res.status(500).json({ error: 'internal_error' })
  }

  app.get('/api/shares/:token/versions', realAuth, async (req, res) => {
    try {
      const t = req.params.token
      res.setHeader('Cache-Control', 'private, no-store')
      if (!isShareToken(t)) return void (await notFound(req, res, null))
      await ready(authed(req))
      const { email, token } = who(req)
      const found = await shares.withVersionsShare(email, token, t, async (c, s) => ({ items: await listSharedVersions(c, s.id), kind: s.artifactKind }))
      if (!found) return void (await notFound(req, res, null))
      // each version's preview, through the share route (it revalidates, so a revoked share stops serving them)
      const on = !!found.kind && found.kind !== 'image' && thumbnailsEnabled(found.kind as ThumbKind, thumbnailFlag())
      res.json({ items: found.items.map((m) => ({ ...m, thumbnailUrl: on ? sharedThumbnailPath(t, m.versionNo) : null })) })
    } catch (e) {
      fail(res, 'list', e)
    }
  })

  /** The listed version `:n` of the share in the path, or the response (the one 404) has been sent. */
  async function readListed(req: Request, res: Response) {
    const t = req.params.token
    const n = req.params.n as string
    res.setHeader('Cache-Control', 'private, no-store')
    if (!isShareToken(t) || !VERSION_RE.test(n)) return void (await notFound(req, res, null))
    await ready(authed(req))
    const { email, token } = who(req)
    const v = await shares.withVersionsShare(email, token, t, (c, s) => getSharedVersion(c, s.id, Number(n)))
    if (!v) return void (await notFound(req, res, null))
    return v
  }

  app.get('/api/shares/:token/versions/:n', realAuth, async (req, res) => {
    try {
      const v = await readListed(req, res)
      if (v) res.json(v)
    } catch (e) {
      fail(res, 'get version', e)
    }
  })

  app.get('/api/shares/:token/versions/:n/export', realAuth, async (req, res) => {
    try {
      const fmt = String(req.query.format ?? '').toLowerCase()
      const v = await readListed(req, res)
      if (!v) return
      // a deck has no server-side native renderer: it is the POST. The read came first, so an unlisted version is a 404, never this 400.
      if (v.kind === 'deck') return void sendVersionError(req, res, 400, 'export_unsupported')
      if (!exportFormatOk(v.kind, fmt)) return void sendVersionError(req, res, 400, 'invalid_format')
      const { email, token } = who(req)
      await sendSheetOrDocExport(res, v, fmt, { renderXlsx, renderDocx, getTemplate: () => getTemplate(email, token) })
    } catch (e) {
      fail(res, 'export', e)
    }
  })

  app.post('/api/shares/:token/versions/:n/export', realAuth, async (req, res) => {
    try {
      const v = await readListed(req, res)
      if (!v) return
      if (v.kind !== 'deck') return void sendVersionError(req, res, 400, 'export_unsupported')
      const { email, token } = who(req)
      await sendDeckVersionPptx(req, res, v, { renderPptxFromOps, getTemplate: () => getTemplate(email, token) })
    } catch (e) {
      fail(res, 'export', e)
    }
  })
}
