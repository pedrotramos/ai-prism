// White-label UI Branding routes:
//
//   GET    /api/branding                        → { branding } (any authenticated user)
//   GET    /api/branding/fonts.css?f=<font>     → same-origin stylesheet for curated brand fonts (server/domains/branding/brandingFonts.ts)
//   GET    /api/branding/fonts/s/:family/:v/:file → one proxied font file (fonts.gstatic.com allowlisted path)
//   PUT    /api/admin/branding                  → { branding } (admin only, audited)
//   DELETE /api/admin/branding                  → { branding } (admin only, reset to default, audited)
//   POST   /api/admin/branding/extract-url      → AI Branding Agent from company website URL (admin only)
//   POST   /api/admin/branding/extract-folder   → AI Branding Agent from local brand folder/files (admin only)

import { authed } from '../../../routes/authed.ts'
import type { Express, Response } from 'express'
import { auth } from '../../../middleware/auth.ts'
import { requireAdmin } from '../../../middleware/requireAdmin.ts'
import { ensureReady } from '../../../middleware/ensureReady.ts'
import { getUiBranding, resetUiBranding, saveUiBranding } from '../../../db/branding.ts'
import { extractBrandingFromFolder, extractBrandingFromUrl } from '../brandingAgent.ts'
import type { FolderExtractInput } from '../brandingAgent.ts'
import { DEFAULT_BRANDING, validateBrandingPayload } from '../../../../shared/branding.ts'
import { logger } from '../../../log.ts'
import { cleanBrandingImages } from '../sanitizeDsHtml.ts'
import { redactUrlsInText } from '../../../../shared/branding.ts'
import { brandFontFile, brandFontsCss, curatedFontFamilies } from '../brandingFonts.ts'

function fail(res: Response, e: unknown, what: string) {
  logger.warn(`${what} failed`, { err: e })
  res.status(500).json({ error: 'internal_error' })
}

export default function registerBrandingRoutes(app: Express) {
  app.get('/api/branding', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const branding = await getUiBranding(authed(req).email, authed(req).token)
      res.json({ branding })
    } catch (e) {
      // Never break app startup if DB is waking up; return default branding cleanly.
      logger.warn('branding read failed, serving defaults', { err: e })
      res.json({ branding: DEFAULT_BRANDING })
    }
  })

  // The egress CSP only allows fonts and stylesheets from 'self', so brand fonts are proxied (curated families only).
  app.get('/api/branding/fonts.css', auth, async (req, res) => {
    const families = curatedFontFamilies(req.query.f)
    try {
      const css = await brandFontsCss(families)
      res.set('Cache-Control', 'private, max-age=86400').type('text/css').send(css)
    } catch (e) {
      // a missing font falls back to the CSS stack; never an error page in a stylesheet slot
      logger.warn('brand fonts stylesheet failed', { err: e })
      res.status(502).type('text/css').send('')
    }
  })

  app.get('/api/branding/fonts/s/:family/:version/:file', auth, async (req, res) => {
    const path = `s/${req.params.family}/${req.params.version}/${req.params.file}`
    try {
      const body = await brandFontFile(path)
      if (!body) return res.status(404).end()
      res.set('Cache-Control', 'private, max-age=31536000, immutable').type('font/woff2').send(body)
    } catch (e) {
      logger.warn('brand font file failed', { err: e })
      res.status(502).end()
    }
  })

  app.put('/api/admin/branding', auth, requireAdmin, async (req, res) => {
    // logos are cleaned (parsed + allowlisted) first; the shared gate inside validateBrandingPayload is then reject-only
    const { branding, error } = validateBrandingPayload(cleanBrandingImages(req.body))
    if (error) return res.status(400).json({ error })
    try {
      const saved = await saveUiBranding(authed(req).email, authed(req).token, branding!, {
        admin: authed(req).isAdmin === true,
      })
      res.json({ branding: saved })
    } catch (e) {
      fail(res, e, 'admin branding save')
    }
  })

  app.delete('/api/admin/branding', auth, requireAdmin, async (req, res) => {
    try {
      const branding = await resetUiBranding(authed(req).email, authed(req).token, {
        admin: authed(req).isAdmin === true,
      })
      res.json({ branding })
    } catch (e) {
      fail(res, e, 'admin branding reset')
    }
  })

  app.post('/api/admin/branding/extract-url', auth, requireAdmin, async (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : ''
    const language = typeof req.body?.language === 'string' ? req.body.language.trim().slice(0, 10) : undefined
    if (!url) return res.status(400).json({ error: 'url is required' })
    try {
      const result = await extractBrandingFromUrl(url, {
        email: authed(req).email,
        token: authed(req).token,
        isAdmin: authed(req).isAdmin === true,
        language,
      })
      res.json(result)
    } catch (e) {
      const msg = (e as Error)?.message || 'Failed to analyze URL'
      // SSRF blocks, invalid URLs, or unreachable hosts surface as 400/422 with a clear message
      if (/URL|HTTP|privado|local|inválid|obrigatóri|timeout|ETIMEDOUT|ENOTFOUND|respondeu HTTP/i.test(msg)) {
        return res.status(422).json({ error: redactUrlsInText(msg) })
      }
      fail(res, e, 'admin branding extract-url')
    }
  })

  app.post('/api/admin/branding/extract-folder', auth, requireAdmin, async (req, res) => {
    const body = req.body as FolderExtractInput | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'body must be an object' })
    }
    const hasFiles = Array.isArray(body.files) && body.files.length > 0
    const hasAssets = Array.isArray(body.assets) && body.assets.length > 0
    const hasPptx = Boolean(body.pptxSummary)
    if (!hasFiles && !hasAssets && !hasPptx) {
      return res.status(400).json({ error: 'no brand files or assets provided' })
    }
    try {
      const result = await extractBrandingFromFolder(body, {
        email: authed(req).email,
        token: authed(req).token,
        isAdmin: authed(req).isAdmin === true,
        language: typeof body.language === 'string' ? body.language.trim().slice(0, 10) : undefined,
      })
      res.json(result)
    } catch (e) {
      fail(res, e, 'admin branding extract-folder')
    }
  })
}
