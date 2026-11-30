// Admin routes for Unity Catalog skills (SK1): the source schemas, discovery, release (pin), re-release, un-release, the diff
// against the source and the re-sync. Admin only (requireAdmin); every mutation is audited in its own transaction
// (server/db/ucSkills.ts) and listed in ADMIN_MUTATION_ROUTES.
//
// Reads of the SOURCE (listing a schema, reading SKILL.md) use the ADMIN's own token through the Files API: UC decides what the
// admin may see. Only the optional metadata (etag, description) and the "is the skills API on" probe use the app service
// principal. A release copies the text into Lakebase; the live source is never what steers the model.
import type { Express, Request, RequestHandler, Response } from 'express'
import { authed } from './authed.ts'
import { auth as defaultAuth } from '../middleware/auth.ts'
import { requireAdmin as defaultRequireAdmin } from '../middleware/requireAdmin.ts'
import { appServiceToken } from '../db.ts'
import { workspaceHost } from '../authz.ts'
import { logger } from '../log.ts'
import { createSkillsSource, parseSourceUri, probeSkillsApi, sha256Hex, SourceError } from '../ucSkills/source.ts'
import type { ProbeState, UcSkillsSource } from '../ucSkills/source.ts'
import { buildRelease, detectChange, diffLines } from '../ucSkills/releases.ts'
import {
  UC_SKILL_SOURCES_MAX,
  getRelease,
  listReleases,
  readSources,
  recordSync,
  releaseSkill,
  unreleaseSkill,
  writeSources,
  SourceHasReleasesError,
} from '../db/ucSkills.ts'
import type { ReleaseRow } from '../db/ucSkills.ts'

export interface UcSkillsRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  /** the adapter for a source URI (tests inject a fake workspace) */
  makeSource?: (uri: string) => UcSkillsSource
  /** the skills-API probe for a source URI */
  probe?: (uri: string) => Promise<{ state: ProbeState }>
}

const defaultDeps = () => ({ host: workspaceHost(), spToken: () => appServiceToken().catch(() => null) as Promise<string | null> })

function normalizeSources(input: unknown): string[] | null {
  if (!Array.isArray(input) || input.length > UC_SKILL_SOURCES_MAX) return null
  const out: string[] = []
  for (const s of input) {
    const p = parseSourceUri(s)
    if (!p) return null
    const uri = String(s).trim()
    if (!out.includes(uri)) out.push(uri)
  }
  return out
}

const STATUS_FOR: Record<string, number> = { not_found: 404, forbidden: 403, bad_frontmatter: 422, too_large: 422, invalid_skill: 400, invalid_source: 400, unavailable: 502 }

export default function registerUcSkillsRoutes(app: Express, deps: UcSkillsRouteDeps = {}) {
  const auth = deps.auth || defaultAuth
  const requireAdmin = deps.requireAdmin || defaultRequireAdmin
  const makeSource = deps.makeSource || ((uri: string) => createSkillsSource(uri, defaultDeps()))
  const probe = deps.probe || ((uri: string) => probeSkillsApi(uri, defaultDeps()))

  // answers a failure without echoing a message (it could name a path or carry upstream text)
  const fail = (res: Response, e: unknown) => {
    if (e instanceof SourceHasReleasesError) return res.status(409).json({ error: e.code, code: e.code, sources: e.sources })
    if (e instanceof SourceError) return res.status(STATUS_FOR[e.code] || 502).json({ error: e.code, code: e.code })
    logger.warn('uc-skills route failed', { err: e })
    return res.status(500).json({ error: 'internal_error', code: 'internal_error' })
  }
  const idParam = (req: Request): number | null => {
    const n = Number(req.params.id)
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }

  // sources + every release + the probe of each source (the tab states "preview off or schema missing" honestly from it)
  app.get('/api/admin/uc-skills', auth, requireAdmin, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const [sources, releases] = await Promise.all([readSources(email, token), listReleases(email, token)])
      const probes: Record<string, { state: ProbeState }> = {}
      await Promise.all(
        sources.map(async (s) => {
          probes[s] = await probe(s).catch(() => ({ state: 'unavailable' as ProbeState }))
        })
      )
      res.json({ sources, releases, probes })
    } catch (e) {
      fail(res, e)
    }
  })

  app.put('/api/admin/uc-skills/sources', auth, requireAdmin, async (req, res) => {
    try {
      const sources = normalizeSources(req.body?.sources)
      if (!sources) return res.status(400).json({ error: 'invalid_sources', code: 'invalid_sources' })
      await writeSources(authed(req), sources)
      res.json({ ok: true, sources })
    } catch (e) {
      fail(res, e)
    }
  })

  // what a configured source holds, each skill with its state against the releases
  app.get('/api/admin/uc-skills/discover', auth, requireAdmin, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const source = String(req.query.source || '')
      if (!parseSourceUri(source) || !(await readSources(email, token)).includes(source)) return res.status(400).json({ error: 'invalid_source', code: 'invalid_source' })
      let refs
      try {
        refs = await makeSource(source).list(token)
      } catch (e) {
        if (e instanceof SourceError && (e.code === 'not_found' || e.code === 'forbidden' || e.code === 'unavailable')) {
          return res.json({ source, skills: [], error: e.code })
        }
        throw e
      }
      const byName = new Map((await listReleases(email, token)).filter((r) => r.source === source).map((r) => [r.skillName, r]))
      const skills = refs.map((r) => {
        const rel = byName.get(r.name)
        return { name: r.name, state: rel ? rel.status : 'new', releaseId: rel?.id }
      })
      res.json({ source, skills })
    } catch (e) {
      fail(res, e)
    }
  })

  // pin a skill: read it with the admin's token, copy SKILL.md and our sha256 into Lakebase
  app.post('/api/admin/uc-skills/release', auth, requireAdmin, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const source = String(req.body?.source || '')
      const skill = String(req.body?.skill || '')
      if (!parseSourceUri(source) || !skill) return res.status(400).json({ error: 'invalid_source', code: 'invalid_source' })
      if (!(await readSources(email, token)).includes(source)) return res.status(400).json({ error: 'invalid_source', code: 'invalid_source' })
      const cand = await buildRelease(makeSource(source), token, { name: skill })
      const release = await releaseSkill(authed(req), source, cand)
      res.json({ release })
    } catch (e) {
      fail(res, e)
    }
  })

  app.delete('/api/admin/uc-skills/:id', auth, requireAdmin, async (req, res) => {
    try {
      const id = idParam(req)
      if (!id) return res.status(400).json({ error: 'invalid_id', code: 'invalid_id' })
      await unreleaseSkill(authed(req), id)
      res.json({ ok: true })
    } catch (e) {
      fail(res, e)
    }
  })

  // the pinned text against what the source holds now
  app.get('/api/admin/uc-skills/:id/diff', auth, requireAdmin, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const id = idParam(req)
      if (!id) return res.status(400).json({ error: 'invalid_id', code: 'invalid_id' })
      const row = await getRelease(email, token, id)
      if (!row) return res.status(404).json({ error: 'not_found', code: 'not_found' })
      const current = await makeSource(row.source).readBundle(token, { name: row.skillName })
      res.json({ id, pinnedSha256: row.sha256, currentSha256: sha256Hex(current.skillMd), lines: diffLines(row.skillMd, current.skillMd) })
    } catch (e) {
      fail(res, e)
    }
  })

  // compare every live release with its source (our sha256); a difference flips it to `changed`, the pin stays
  app.post('/api/admin/uc-skills/resync', auth, requireAdmin, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const live = (await listReleases(email, token)).filter((r: ReleaseRow) => r.status !== 'unreleased')
      let changed = 0
      let errors = 0
      for (const r of live) {
        try {
          const seen = await detectChange(makeSource(r.source), token, { sha256: r.sha256, skill_name: r.skillName })
          if (await recordSync(authed(req), r.id, { sha256: seen.sha256, etag: seen.etag })) changed++
        } catch {
          errors++ // a skill the admin can no longer read stays as it was: nothing is flipped on a failed read
        }
      }
      res.json({ checked: live.length, changed, errors })
    } catch (e) {
      fail(res, e)
    }
  })
}
