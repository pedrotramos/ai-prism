// The thumbnail routes (v2-scope charts-c7, design-charts §5.6): one 640x360 SVG per deck, spreadsheet or document, composed on the server, cached in the browser and in process.
//
//   GET /api/artifacts/:kind/:id/thumbnail?r=&t=   the head as of revision r. A moved head is served as the CURRENT head with `no-store`; at r it is
//                                                  `private, max-age=31536000, immutable`
//   GET /api/artifacts/:kind/:id/thumbnail?v=<n>   sealed version n (a legacy row, version_no 0, maps v1 to the head): immutable
//   GET /api/shares/:token/thumbnail?v=<n>         a version a `versions` share lists, or the head of a live artifact share: `private, no-cache` + ETag, so a revoked
//                                                  share is a 404 on revalidation and is never served from the browser cache
//
// "Missing" and "not yours" are ONE 404 (the body names nothing). The access query runs first, under withTx (RLS) with the owner/membership rule in its WHERE; the in-process
// cache is read only after it succeeded (the key never stands in for authorization). There is no admin path (D6). `?t=` is a cache buster for the browser only: the cache key
// takes the design-system key from the SERVER's own read of the caller's selected template. 204 = nothing to draw (empty artifact, over the size cap, switched off): the
// client keeps its icon tile. Every response is an image/svg+xml with a CSP that blocks everything (`sandbox`, `default-src 'none'`), so opening the URL directly runs nothing.
import { createHash } from 'node:crypto'
import { authed } from './authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { withTx as realWithTx } from '../db/pool.ts'
import { getSelectedDeckTemplate as realGetTemplate } from '../db.ts'
import * as db from '../db/thumbnails.ts'
import { composeThumbnail } from '../thumbnails/compose.ts'
import type { ThumbSource } from '../thumbnails/compose.ts'
import { thumbnailCache, thumbnailKey } from '../thumbnails/cache.ts'
import type { ThumbnailCache } from '../thumbnails/cache.ts'
import { thumbnailFlag } from '../thumbnails/urls.ts'
import { isShareToken } from '../shareAccess.ts'
import { logger } from '../log.ts'
import { deckTemplateKey } from '../../shared/deckTokenStyle.ts'
import type { FrameTemplate } from '../../shared/deckTokenStyle.ts'
import { THUMB_KINDS, thumbnailsEnabled } from '../../shared/thumbnails.ts'
import type { ThumbKind } from '../../shared/thumbnails.ts'

const ID_RE = /^\d{1,18}$/
const VERSION_RE = /^[1-9]\d{0,8}$/
const REVISION_RE = /^\d{1,12}$/

/** The CSP of every thumbnail response: nothing loads, nothing runs, the document is sandboxed. */
export const THUMB_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox"

type Tx = <T>(email: string, token: string, fn: (c: never) => Promise<T>) => Promise<T>
interface ThumbRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  withTx?: Tx
  readAccess?: typeof db.readThumbAccess
  readSource?: typeof db.readThumbSource
  openShare?: typeof db.openThumbShare
  readShareSource?: typeof db.readShareThumbSource
  getTemplate?: (email: string, token: string) => Promise<(FrameTemplate & { id?: string | number | null }) | null>
  cache?: ThumbnailCache
  /** ARTIFACT_THUMBNAILS, read per request */
  flag?: () => string | undefined
}

const isKind = (k: unknown): k is ThumbKind => (THUMB_KINDS as readonly string[]).includes(k as string)

export default function registerArtifactThumbnailRoutes(app: Express, deps: ThumbRouteDeps = {}) {
  const {
    auth = realAuth,
    ensureReady = realEnsureReady,
    withTx = realWithTx as unknown as Tx,
    readAccess = db.readThumbAccess,
    readSource = db.readThumbSource,
    openShare = db.openThumbShare,
    readShareSource = db.readShareThumbSource,
    getTemplate = realGetTemplate as ThumbRouteDeps['getTemplate'] & object,
    cache = thumbnailCache,
    flag = thumbnailFlag,
  } = deps

  const secure = (res: Response) => {
    res.setHeader('Content-Security-Policy', THUMB_CSP)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  }
  /** the one 404 of a route: it names nothing of the artifact or the share */
  const notFound = (res: Response, error: string) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.status(404).json({ error })
  }
  /** nothing to draw: no body, never cached (the artifact may fill up, the switch may flip) */
  const empty = (res: Response) => {
    secure(res)
    res.setHeader('Cache-Control', 'private, no-store')
    res.status(204).end()
  }
  const svgBody = (res: Response, svg: string, cacheControl: string) => {
    secure(res)
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8')
    res.setHeader('Cache-Control', cacheControl)
    res.status(200).send(svg)
  }
  const fail = (res: Response, error: string, what: string, e: unknown) => {
    // the caller lost access while the request was in flight: the same 404 as "not yours"
    const lost = (e as { code?: string } | null)?.code === '42501' || /row-level security/i.test(String((e as Error | null)?.message || ''))
    if (lost) return notFound(res, error)
    logger.warn(`artifact thumbnails: ${what} failed`, { err: e })
    res.setHeader('Cache-Control', 'private, no-store')
    return res.status(500).json({ error: 'internal_error' })
  }
  /** the caller's selected design system (cached by the template lookup); a failure draws with the defaults */
  const templateOf = async (req: Request) => {
    try {
      return (await getTemplate(authed(req).email, authed(req).token)) ?? null
    } catch {
      return null
    }
  }
  const versionQuery = (req: Request): number | null | 'bad' => {
    const v = req.query.v
    if (v === undefined) return null
    return typeof v === 'string' && VERSION_RE.test(v) ? Number(v) : 'bad'
  }

  /** Cache or compose: the SVG ('' = nothing to draw), stored under `key`. */
  const render = (key: string, hit: string | undefined, source: ThumbSource | null, template: FrameTemplate | null): string => {
    if (hit !== undefined) return hit
    const svg = source ? (composeThumbnail(source, template) ?? '') : ''
    cache.set(key, svg)
    return svg
  }

  app.get('/api/artifacts/:kind/:id/thumbnail', auth, async (req, res) => {
    const NF = 'artifact_not_found'
    const kind = req.params.kind
    const id = req.params.id as string
    if (!isKind(kind) || !ID_RE.test(id)) return notFound(res, NF)
    const v = versionQuery(req)
    if (v === 'bad') return notFound(res, NF)
    const r = typeof req.query.r === 'string' && REVISION_RE.test(req.query.r) ? Number(req.query.r) : null
    try {
      await ensureReady(authed(req))
      if (!thumbnailsEnabled(kind, flag())) return empty(res)
      const template = await templateOf(req)
      const tkey = deckTemplateKey(template)
      const { email, token } = authed(req)
      const out = await withTx(email, token, async (c) => {
        const head = await readAccess(c, email, kind, id) // the ACCESS query: nothing below runs for a caller who cannot read
        if (!head) return null
        // a legacy row has no version rows: its v1 IS the head, and any other number is not there
        if (head.versionNo === 0 && v != null && v !== 1) return null
        const versionNo = v != null && head.versionNo !== 0 ? v : null
        const key = thumbnailKey(kind, id, versionNo != null ? { versionNo } : { revision: head.revision }, tkey)
        const hit = cache.get(key)
        if (hit !== undefined) return { head, key, versionNo, hit, source: null }
        const source = await readSource(c, email, kind, id, { versionNo }) // the CONTENT query
        return source ? { head, key, versionNo, hit: undefined, source } : null
      })
      if (!out) return notFound(res, NF)
      const svg = render(out.key, out.hit, out.source, template)
      if (!svg) return empty(res)
      const immutable = out.versionNo != null || (r != null && r === out.head.revision)
      return svgBody(res, svg, immutable ? 'private, max-age=31536000, immutable' : 'private, no-store')
    } catch (e) {
      return fail(res, NF, 'artifact route', e)
    }
  })

  app.get('/api/shares/:token/thumbnail', auth, async (req, res) => {
    const NF = 'share_not_found'
    const shareToken = req.params.token
    if (!isShareToken(shareToken)) return notFound(res, NF)
    const v = versionQuery(req)
    if (v === 'bad') return notFound(res, NF)
    try {
      await ensureReady(authed(req))
      const template = await templateOf(req)
      const tkey = deckTemplateKey(template)
      const { email, token } = authed(req)
      const out = await withTx(email, token, async (c) => {
        const share = await openShare(c, email, shareToken)
        if (!share) return null
        if (share.access === 'versions') {
          // a `versions` share has no head: only the versions it lists
          if (v == null) return null
          const key = thumbnailKey(share.kind, share.artifactId, { versionNo: v }, tkey)
          const hit = cache.get(key)
          if (hit !== undefined) return { kind: share.kind, key, hit, source: null }
          const source = await readShareSource(c, share.shareId, v)
          return source ? { kind: share.kind, key, hit: undefined, source } : null
        }
        // a live artifact share reaches the head through the artifact read rule
        const head = await readAccess(c, email, share.kind, share.artifactId)
        if (!head) return null
        const key = thumbnailKey(share.kind, share.artifactId, { revision: head.revision }, tkey)
        const hit = cache.get(key)
        if (hit !== undefined) return { kind: share.kind, key, hit, source: null }
        const source = await readSource(c, email, share.kind, share.artifactId, { versionNo: null })
        return source ? { kind: share.kind, key, hit: undefined, source } : null
      })
      if (!out) return notFound(res, NF)
      if (!thumbnailsEnabled(out.kind, flag())) return empty(res)
      const svg = render(out.key, out.hit, out.source, template)
      if (!svg) return empty(res)
      const etag = `"${createHash('sha1').update(svg).digest('hex').slice(0, 24)}"`
      secure(res)
      res.setHeader('Cache-Control', 'private, no-cache')
      res.setHeader('ETag', etag)
      if (req.headers['if-none-match'] === etag) return void res.status(304).end()
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8')
      return void res.status(200).send(svg)
    } catch (e) {
      return fail(res, NF, 'share route', e)
    }
  })
}
