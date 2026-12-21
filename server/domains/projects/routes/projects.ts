// Projects (W2-3, design D4): CRUD, members (users and SCIM groups), files and
// the chats in a project.
//
//   GET    /api/projects                                   { projects (with her role), limits }
//   POST   /api/projects                                   { name, description?, instructions? } → 201
//   GET    /api/projects/:id                               { project } (role included)
//   PATCH  /api/projects/:id                               manage+: name / description / instructions
//   DELETE /api/projects/:id                               owner: the project AND its chats
//   GET    /api/projects/:id/members                       members
//   POST   /api/projects/:id/members                       manage+: { kind: user|group, principal, role } → 201 (the principal is resolved through
//                                                          SCIM with the caller's token: unknown → 400 invalid_recipient, SCIM down → 503
//                                                          scim_unavailable + Retry-After, token may not filter SCIM → 201 with unverified: true)
//   PATCH  /api/projects/:id/members/:kind/:principal      manage+: { role } (owner rows: owner)
//   DELETE /api/projects/:id/members/:kind/:principal      manage+, or the member herself (leave)
//   GET    /api/projects/:id/files                         members: the list (no content) + what a chat reads of each (context)
//   GET    /api/projects/:id/files/:fileId                 members: one file with its extracted text
//   POST   /api/projects/:id/files                         manage+: multipart `files` (PROJECT_FILE_LIMITS) → 201. A `.zip` (ARCHIVE_UPLOADS not off) is
//                                                          extracted by the archive pool and each readable member becomes a row named `archive/path`:
//                                                          200 { files, skipped: [{ path, reason }] } (members past the free slots are skipped
//                                                          `over_count`), 409 too_many_files only when the project is already full, a refused
//                                                          archive 400 { error: zip_* } (413 zip_too_large, 503 zip_busy|zip_unavailable) with no row
//   DELETE /api/projects/:id/files/:fileId                 manage+
//   GET    /api/projects/:id/sessions                      members: the project's chats
//   POST   /api/projects/:id/sessions                      view+: { sessionId, acknowledge? } moves the caller's own chat in (409
//                                                          acknowledgment_required with its dataSources while it holds OBO data)
//   DELETE /api/projects/:id/sessions/:sessionId           the chat's creator with manage+: back to personal
//
// Member, role and chat changes write a project.* row to admin_audit (D84); sharing.projects = 'off' (admin) refuses a new member
// and a move in with 403 sharing_disabled.
//
// Statuses: 404 for a non-member (app admins included: no implicit access, and
// a project's existence never leaks), 403 for a member whose role is too low,
// 409 for conflicts (duplicate member, last owner, file cap), 400 for invalid
// input. The rules live in server/access.js; server/db/projects.js applies them
// inside the write's own transaction, and row-level security (migration 0005)
// enforces them again in the database.
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, Response } from 'express'
import path from 'node:path'
import * as projects from '../../../db/projects.ts'
import { decide, normalizePrincipal, PROJECT_ROLES } from '../../../access.ts'
import { ScimUnavailableError, validatePrincipal } from '../../../principal.ts'
import { auth } from '../../../middleware/auth.ts'
import { deleteImageFiles } from '../../../imageStore.ts'
import { ensureReady } from '../../../middleware/ensureReady.ts'
import { projectFileUpload, fixFilename, PROJECT_FILE_LIMITS, guardUpload, uploadBudget } from '../../../middleware/index.ts'
import { extractText, SUPPORTED_EXTENSIONS, MAX_CHARS_PER_FILE } from '../../chat/files.ts'
import { memoryTokens } from '../../memory/memory.ts'
import { PROJECT_CONTEXT_LIMITS, installProjectContext, projectContextDeps } from '../projectContext.ts'
import { logger } from '../../../log.ts'
import { runExtraction } from '../../chat/archive/pool.ts'
import { ArchiveError } from '../../chat/archive/zipGuard.ts'
import type { SkippedMember } from '../../chat/archive/zipGuard.ts'

const ID_RE = /^[0-9]{1,18}$/
const LIMITS: Record<string, number> = { name: 200, description: 2000, instructions: 20000 }

function send(res: Response, result: unknown, okStatus = 200) {
  const refused = result as { status?: number; error?: string; extra?: Record<string, unknown> } | null | undefined
  if (refused && refused.status) return res.status(refused.status).json({ error: refused.error, ...(refused.extra || {}) })
  return res.status(okStatus).json(result)
}

function fail(res: Response, e: unknown, what: string) {
  logger.warn(`projects: ${what} failed`, { err: e })
  res.status(500).json({ error: 'internal_error' })
}

/** { fields } or { error } for the project body; `partial` = PATCH (all optional). */
export function readProjectFields(body: unknown, { partial = false }: { partial?: boolean } = {}) {
  const b: Record<string, unknown> = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const fields: Record<string, string> = {}
  for (const k of ['name', 'description', 'instructions']) {
    if (b[k] === undefined) continue
    if (typeof b[k] !== 'string') return { error: `invalid_${k}` }
    fields[k] = k === 'name' ? b[k].trim() : b[k]
    if ((fields[k] as string).length > (LIMITS[k] as number)) return { error: `${k}_too_long` }
  }
  if ((!partial || fields.name !== undefined) && !fields.name) return { error: 'invalid_name' }
  if (partial && !Object.keys(fields).length) return { error: 'nothing_to_update' }
  return { fields }
}

/** A stored file name: the last path segment, no control characters, ≤ 255 chars. */
export function safeFileName(raw: unknown): string | null {
  const decoded = fixFilename(String(raw || ''))
  // eslint-disable-next-line no-control-regex
  const base = (decoded.split(/[\\/]/).pop() as string).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!base || base === '.' || base === '..') return null
  return base.slice(0, 255)
}

/** ARCHIVE_UPLOADS=off turns the archive path off (design B.8). B31-2 owns the shared flag; this reads the same variable. */
function archiveUploadsOn(): boolean {
  return String(process.env.ARCHIVE_UPLOADS ?? 'on').trim().toLowerCase() !== 'off'
}

const MEMBER_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  md: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  yaml: 'application/yaml',
  yml: 'application/yaml',
}

/** The row name of an archive member: `<archive stem>/<validated relative path>`, never above the column's 512 characters. */
export function archiveMemberName(archiveName: string, memberPath: string): string {
  // eslint-disable-next-line no-control-regex
  const stem = (safeFileName(archiveName) ?? 'arquivo').replace(/\.zip$/i, '').replace(/[\u0000-\u001f\u007f]/g, '') || 'arquivo'
  const full = `${stem}/${memberPath}`
  if (full.length <= 512) return full
  // keep the tail (the file name and its extension) when the path is too long
  return `${stem.slice(0, 60)}/…${memberPath.slice(-(512 - Math.min(stem.length, 60) - 2))}`
}

const ARCHIVE_STATUS: Record<string, number> = { zip_too_large: 413, zip_busy: 503, zip_unavailable: 503, zip_timeout: 504 }

function member(req: Request) {
  const kind = (req.params.kind as string)
  return { kind, principal: normalizePrincipal(kind, (req.params.principal as string)) }
}

// multer errors (size / count) are 413 here: nothing is read past the limit
function receiveFiles(req: Request, res: Response): Promise<boolean> {
  return new Promise((resolve) => {
    res.once('close', () => resolve(false)) // the upload guard answered 413/503 itself and never calls back
    guardUpload(projectFileUpload.array('files'), uploadBudget, PROJECT_FILE_LIMITS)(req, res, (e?: unknown) => {
      const err = e as { name?: string; code?: string } | null | undefined
      if (!err) return resolve(true)
      const tooBig = err?.name === 'MulterError' && ['LIMIT_FILE_SIZE', 'LIMIT_FILE_COUNT'].includes(err.code as string)
      res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'payload_too_large' : 'invalid_upload' })
      resolve(false)
    })
  })
}

interface UploadedFile {
  originalname?: string
  buffer: Buffer
  mimetype?: string
  size: number
}

/** The limits the Projects UI shows, read from the constants that enforce them (never duplicated in the client). */
export function projectLimits() {
  return {
    nameMaxChars: LIMITS.name,
    descriptionMaxChars: LIMITS.description,
    instructionsMaxChars: LIMITS.instructions,
    fileMaxBytes: PROJECT_FILE_LIMITS.fileSize,
    filesPerUpload: PROJECT_FILE_LIMITS.files,
    filesPerProject: projects.MAX_FILES_PER_PROJECT,
    extractedCharsPerFile: MAX_CHARS_PER_FILE,
    contextFilesMaxTokens: PROJECT_CONTEXT_LIMITS.filesMaxTokens,
    supportedExtensions: SUPPORTED_EXTENSIONS,
  }
}

export default function registerProjectRoutes(app: Express) {
  // the project's instructions and files reach the turn (after org instructions, before memory)
  installProjectContext()

  app.get('/api/projects', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      res.json({ projects: await projects.listProjects(authed(req).email, authed(req).token), limits: projectLimits() })
    } catch (e) {
      fail(res, e, 'list')
    }
  })

  app.post('/api/projects', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const { fields, error } = readProjectFields(req.body)
      if (error) return res.status(400).json({ error })
      res.status(201).json({ project: await projects.createProject(authed(req).email, authed(req).token, fields as Parameters<typeof projects.createProject>[2]) })
    } catch (e) {
      fail(res, e, 'create')
    }
  })

  app.get('/api/projects/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      send(res, await projects.getProject(authed(req).email, authed(req).token, (req.params.id as string)))
    } catch (e) {
      fail(res, e, 'get')
    }
  })

  app.patch('/api/projects/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const { fields, error } = readProjectFields(req.body, { partial: true })
      if (error) {
        // a non-member learns nothing, not even that her body was invalid
        const role = await projects.getProjectRole(authed(req).email, authed(req).token, (req.params.id as string))
        return role ? res.status(400).json({ error }) : res.status(404).json({ error: 'project_not_found' })
      }
      send(res, await projects.updateProject(authed(req).email, authed(req).token, (req.params.id as string), fields!))
    } catch (e) {
      fail(res, e, 'update')
    }
  })

  app.delete('/api/projects/:id', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const result = await projects.deleteProject(authed(req).email, authed(req).token, (req.params.id as string))
      if (result.status) return send(res, result)
      // the rows are gone (committed); now the Volume files, best-effort and 4 at a time:
      // a failure never fails the request, it is counted in one warning
      const { total, failed } = await deleteImageFiles(authed(req).token, result.imagePaths)
      if (failed) logger.warn('limpeza de imagens do projeto falhou em parte', { projectId: (req.params.id as string), total, failed })
      send(res, { ok: true })
    } catch (e) {
      fail(res, e, 'delete')
    }
  })

  // ---- members ----
  app.get('/api/projects/:id/members', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      send(res, await projects.listMembers(authed(req).email, authed(req).token, (req.params.id as string)))
    } catch (e) {
      fail(res, e, 'members list')
    }
  })

  app.post('/api/projects/:id/members', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const b = req.body || {}
      const principal = normalizePrincipal(b.kind, b.principal)
      const bad = !principal ? 'invalid_principal' : !PROJECT_ROLES.includes(b.role) ? 'invalid_role' : null
      const projectId = req.params.id as string
      const role = await projects.getProjectRole(authed(req).email, authed(req).token, projectId)
      if (bad) return role ? res.status(400).json({ error: bad }) : res.status(404).json({ error: 'project_not_found' })
      // SCIM is asked only of someone who may add members at all: a non-member learns nothing, a viewer is refused first
      const status = decide(role, 'manageMembers')
      if (status !== 200) return res.status(status).json({ error: status === 404 ? 'project_not_found' : 'forbidden' })
      let verdict: string
      try {
        verdict = await validatePrincipal(b.kind, principal, authed(req).token)
      } catch (e) {
        if (!(e instanceof ScimUnavailableError)) throw e
        logger.warn('projects: member principal could not be verified (SCIM unavailable); refused (fail closed)', { err: e })
        res.setHeader('Retry-After', '5')
        return res.status(503).json({ error: 'scim_unavailable', retryable: true })
      }
      if (verdict === 'invalid') return res.status(400).json({ error: 'invalid_recipient' })
      const result = await projects.addMember(authed(req).email, authed(req).token, projectId, { kind: b.kind, principal: verdict === 'unverified' ? (principal as string) : verdict, role: b.role })
      const refused = (result as { status?: number }).status
      send(res, !refused && verdict === 'unverified' ? { ...(result as object), unverified: true } : result, 201)
    } catch (e) {
      fail(res, e, 'member add')
    }
  })

  app.patch('/api/projects/:id/members/:kind/:principal', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const m = member(req)
      const role = req.body?.role
      if (!m.principal || !PROJECT_ROLES.includes(role)) {
        const mine = await projects.getProjectRole(authed(req).email, authed(req).token, (req.params.id as string))
        return mine ? res.status(400).json({ error: !m.principal ? 'invalid_principal' : 'invalid_role' }) : res.status(404).json({ error: 'project_not_found' })
      }
      send(res, await projects.updateMemberRole(authed(req).email, authed(req).token, (req.params.id as string), { ...m, principal: m.principal as string, role }))
    } catch (e) {
      fail(res, e, 'member update')
    }
  })

  app.delete('/api/projects/:id/members/:kind/:principal', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const m = member(req)
      if (!m.principal) {
        const mine = await projects.getProjectRole(authed(req).email, authed(req).token, (req.params.id as string))
        return mine ? res.status(400).json({ error: 'invalid_principal' }) : res.status(404).json({ error: 'project_not_found' })
      }
      send(res, await projects.removeMember(authed(req).email, authed(req).token, (req.params.id as string), m as { kind: string; principal: string }))
    } catch (e) {
      fail(res, e, 'member remove')
    }
  })

  // ---- files ----
  app.get('/api/projects/:id/files', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      send(res, await projects.listFiles(authed(req).email, authed(req).token, (req.params.id as string), projectContextDeps()))
    } catch (e) {
      fail(res, e, 'files list')
    }
  })

  app.get('/api/projects/:id/files/:fileId', auth, async (req, res) => {
    try {
      if (!ID_RE.test((req.params.fileId as string))) return res.status(404).json({ error: 'file_not_found' })
      await ensureReady(authed(req))
      send(res, await projects.getFile(authed(req).email, authed(req).token, (req.params.id as string), (req.params.fileId as string)))
    } catch (e) {
      fail(res, e, 'file get')
    }
  })

  app.post('/api/projects/:id/files', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      // the role first: a non-member's or viewer's bytes are never read
      const role = await projects.getProjectRole(authed(req).email, authed(req).token, (req.params.id as string))
      if (!role) return res.status(404).json({ error: 'project_not_found' })
      if (role === 'view') return res.status(403).json({ error: 'forbidden' })
      if (!(await receiveFiles(req, res))) return
      const uploads: UploadedFile[] = (req as Request & { files?: UploadedFile[] }).files || [] // multer (untyped) puts the files here
      if (!uploads.length) return res.status(400).json({ error: 'no_files' })
      const files: Array<{ name: string; mime: string | null; sizeBytes: number; contentText: string; contextTokens: number }> = []
      const skipped: SkippedMember[] = []
      let sawArchive = false
      let slots: number | null = null
      for (const f of uploads) {
        const name = safeFileName(f.originalname)
        const ext = name && name.includes('.') ? path.extname(name).slice(1).toLowerCase() : ''
        if (ext === 'zip' && name && archiveUploadsOn()) {
          sawArchive = true
          if (slots === null) {
            const s = await projects.fileSlots(authed(req).email, authed(req).token, (req.params.id as string))
            if ('status' in s) return send(res, s)
            slots = s.slots
          }
          const free = slots - files.length
          if (free <= 0) return res.status(409).json({ error: 'too_many_files' })
          const ac = new AbortController()
          const onClose = () => ac.abort()
          res.once('close', onClose)
          let result
          try {
            result = await runExtraction({ buf: f.buffer, maxMembers: free, textChars: MAX_CHARS_PER_FILE * free, email: authed(req).email }, ac.signal)
          } catch (e) {
            if (!(e instanceof ArchiveError)) throw e
            logger.info('archive_ingest', { route: 'project', outcome: `refused:${e.code}` })
            if (e.retryAfter) res.setHeader('Retry-After', String(e.retryAfter))
            return res.status(e.status ?? ARCHIVE_STATUS[e.code] ?? 400).json({ error: e.code, ...(e.skipped?.length ? { skipped: e.skipped } : {}) })
          } finally {
            res.off('close', onClose)
          }
          for (const m of result.members) {
            files.push({ name: archiveMemberName(name, m.path), mime: MEMBER_MIME[m.ext] || 'text/plain', sizeBytes: m.bytes, contentText: m.text, contextTokens: memoryTokens(m.text) })
          }
          skipped.push(...result.skipped)
          logger.info('archive_ingest', { route: 'project', outcome: 'ok', entries: result.entries, read: result.members.length, skipped: result.skipped.length, inflated_bytes: result.inflatedBytes })
          continue
        }
        if (!name || !SUPPORTED_EXTENSIONS.includes(ext)) return res.status(400).json({ error: 'unsupported_file', name: name || null })
        const contentText = await extractText(name, f.buffer)
        files.push({ name, mime: f.mimetype || null, sizeBytes: f.size, contentText, contextTokens: memoryTokens(contentText) })
      }
      const result = await projects.addFiles(authed(req).email, authed(req).token, (req.params.id as string), files, { partial: sawArchive })
      if ('status' in result && result.status) return send(res, result)
      const { files: stored, overflow } = result as { files: unknown[]; overflow: string[] }
      if (!sawArchive) return res.status(201).json({ files: stored })
      send(res, { files: stored, skipped: [...skipped, ...overflow.map((p) => ({ path: p, reason: 'over_count' }))] }, 200)
    } catch (e) {
      fail(res, e, 'files add')
    }
  })

  app.delete('/api/projects/:id/files/:fileId', auth, async (req, res) => {
    try {
      if (!ID_RE.test((req.params.fileId as string))) return res.status(404).json({ error: 'file_not_found' })
      await ensureReady(authed(req))
      send(res, await projects.deleteFile(authed(req).email, authed(req).token, (req.params.id as string), (req.params.fileId as string)))
    } catch (e) {
      fail(res, e, 'file delete')
    }
  })

  // ---- chats in the project ----
  app.get('/api/projects/:id/sessions', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      send(res, await projects.listProjectSessions(authed(req).email, authed(req).token, (req.params.id as string)))
    } catch (e) {
      fail(res, e, 'sessions list')
    }
  })

  app.post('/api/projects/:id/sessions', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const sid = String(req.body?.sessionId ?? '')
      if (!ID_RE.test(sid)) {
        const role = await projects.getProjectRole(authed(req).email, authed(req).token, (req.params.id as string))
        return role ? res.status(400).json({ error: 'invalid_session_id' }) : res.status(404).json({ error: 'project_not_found' })
      }
      send(res, await projects.attachSession(authed(req).email, authed(req).token, (req.params.id as string), sid, { acknowledge: req.body?.acknowledge === true }))
    } catch (e) {
      fail(res, e, 'session attach')
    }
  })

  app.delete('/api/projects/:id/sessions/:sessionId', auth, async (req, res) => {
    try {
      if (!ID_RE.test((req.params.sessionId as string))) return res.status(404).json({ error: 'session_not_found' })
      await ensureReady(authed(req))
      send(res, await projects.detachSession(authed(req).email, authed(req).token, (req.params.id as string), (req.params.sessionId as string)))
    } catch (e) {
      fail(res, e, 'session detach')
    }
  })
}
