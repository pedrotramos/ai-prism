// Sharing (ui-polish-r3 SH5, design §2 "Interfaces"). A chat or an artifact is shared with named workspace users or groups as a SNAPSHOT
// (the default: a frozen copy, always view only: D87). LIVE sharing (SH7, migration 0030) follows the admin
// setting `sharing.live` (off by default: create answers 403 sharing_disabled until it is on); recipients get a role (view, edit, manage) capped
// by `sharing.maxRole` (403 role_not_allowed), and the source's routes enforce the rank (server/routeClassification.ts).
//
//   GET    /api/shares/preview?mode=&sessionId= | artifactKind=&artifactId=   { dataSources (with keys), requiresAcknowledgment, sharedToolPayloads,
//                                                                              toolPayloadsPresent, snapshotBytes, existingShares }
//   POST   /api/shares                         { mode?, kind, sessionId | artifact, recipients, expiresIn?: {value, unit: hours|days}|null (null = never), expiresInDays? (legacy), includeToolPayloads?, acknowledgedSources,
//                                                access?: edit | manage | all_versions | versions, versionNos?, baseRevision? }
//                                              → 201 { token, url, mode, expiresAt, dataSources, access? }
//                                              `access` (versioning-v5; deck, spreadsheet and document only) names the mode and the role itself: edit / manage / all_versions are LIVE
//                                              (role edit / manage / view), versions is a snapshot whose manifest is v2 and whose `versionNos` (1..20, sealed) are rows of share_versions.
//                                              A legacy artifact (version_no 0) gets its v1 in this transaction (baseRevision = the revision the sharer saw: 409 <kind>_conflict / <kind>_busy).
//   GET    /api/shares?direction=out|in&sourceKind=&cursor=&limit=      { items: ShareSummary[], nextCursor }
//   GET    /api/shares/:token                  the snapshot (or the live pointer); ONE 404 body for every way of not being able to read it
//   PATCH  /api/shares/:token                  owner: { expiresIn } | { expiresInDays }  → { expiresAt: string | null }
//   DELETE /api/shares/:token                  owner: revoke, idempotent → 204
//   GET    /api/shares/:token/recipients       rank >= 1
//   POST   /api/shares/:token/recipients       { kind, principal, role? } snapshot: the owner only, role 'view'
//   PATCH  /api/shares/:token/recipients/:kind/:principal   { role }   live only (a snapshot answers 400 invalid_role)
//   DELETE /api/shares/:token/recipients/:kind/:principal   the owner, a live manager, or the recipient herself (leave) → 204
//   POST   /api/shares/:token/fork             rank >= 1, policy allowCopy: a chat or artifact of the caller's own → 201 ({ versionNo } for a `versions` share: 400 version_required)
//   GET    /api/shares/:token/versions[/:n[/export]] and POST …/versions/:n/export   a `versions` share's listed versions (server/domains/artifacts/routes/shareVersions.ts)
//   GET    /api/shares/:token/images/:imageId  an image of the snapshot, by its id only
//
// Errors: 400 sources_changed | invalid_recipient | invalid_role | expiry_out_of_range | never_expire_disabled | snapshot_too_large (and the malformed-request
// codes), 400 invalid_access | share_versions_invalid | version_required, 403 sharing_disabled | not_owner | role_not_allowed | copy_disabled | artifact_read_only, 404 source_not_found (a source that is not the caller's) or
// share_not_found (every failure to read a share: missing, malformed, expired, revoked, not a recipient, mode switched off: the same body),
// 409 use_project_membership | ephemeral_chat | too_many_recipients | <kind>_busy | <kind>_conflict, 503 scim_unavailable.
// Recipients are resolved through SCIM with the CALLER's token (fail closed, server/principal.ts). Counts and kinds only reach admin_audit.
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, Response } from 'express'
import { randomUUID } from 'node:crypto'
import { auth } from '../../../middleware/auth.ts'
import { ensureReady } from '../../../middleware/ensureReady.ts'
import { decodeCursor } from '../../../audit.ts'
import { normalizePrincipal } from '../../../access.ts'
import { ScimUnavailableError, validatePrincipal as realValidatePrincipal } from '../../../principal.ts'
import { getImageBytes as realGetImageBytes, putImageDataUrl } from '../../../imageStore.ts'
import { setArtifactHeaders } from '../artifactHeaders.ts'
import { previewSession } from '../../../db/sharePreview.ts'
import * as shares from '../../../db/shares.ts'
import { resolveExpiry } from '../shareExpiry.ts'
import { accessGrant, isShareToken, parseShareAccess, roleRank, SHARE_ROLES } from '../shareAccess.ts'
import registerShareVersionRoutes from './shareVersions.ts'
import type { ShareRole } from '../shareAccess.ts'
import { snapshotImageFile, SHARE_SNAPSHOT_MAX_BYTES } from '../shareSnapshot.ts'
import { auditDenied, auditView } from '../shareAudit.ts'
import { logger } from '../../../log.ts'

const ID_RE = /^[0-9]{1,18}$/
const MAX_RECIPIENTS_AT_CREATE = 50
const SCIM_CONCURRENCY = 6
const NOT_FOUND = { error: 'share_not_found' }

export interface ShareRouteDeps {
  validatePrincipal?: typeof realValidatePrincipal
  getImageBytes?: typeof realGetImageBytes
  copyImage?: shares.ForkDeps['copyImage']
  /** the snapshot cap (tests only) */
  maxSnapshotBytes?: () => number | undefined
}

/** The default image copy: the bytes of the share's file, written under the forker's own folder with the app's storage identity. */
const defaultCopyImage =
  (getBytes: typeof realGetImageBytes): shares.ForkDeps['copyImage'] =>
  async (token, email, file) => {
    const bytes = await getBytes(String(token), file.volumePath)
    const dataUrl = `data:${file.contentType};base64,${bytes.toString('base64')}`
    const put = await putImageDataUrl(String(token), shares.newImagePath(email, file.contentType), dataUrl)
    return { volumePath: put.volumePath, contentType: put.contentType }
  }

function send(res: Response, result: unknown, okStatus = 200) {
  const refused = result as { status?: number; error?: string; extra?: Record<string, unknown> } | null | undefined
  if (refused && typeof refused.status === 'number' && refused.error) return res.status(refused.status).json({ error: refused.error, ...(refused.extra || {}) })
  return res.status(okStatus).json(result)
}

const fail = (res: Response, e: unknown, what: string) => {
  logger.warn(`shares: ${what} failed`, { err: e })
  res.status(500).json({ error: 'internal_error' })
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** { source } or a 400 code, from a body or a query. */
function readSource(b: Record<string, unknown>): { source: shares.SourceInput } | { error: string } {
  if (b.kind === 'chat') {
    return typeof b.sessionId === 'string' && ID_RE.test(b.sessionId) ? { source: { kind: 'chat', sessionId: b.sessionId } } : { error: 'invalid_session_id' }
  }
  if (b.kind === 'artifact') {
    const a = obj(b.artifact)
    const kind = a.kind
    if (typeof kind !== 'string' || !(shares.ARTIFACT_KINDS as readonly string[]).includes(kind) || typeof a.id !== 'string' || !ID_RE.test(a.id)) return { error: 'invalid_artifact' }
    return { source: { kind: 'artifact', artifactKind: kind as shares.ArtifactKind, artifactId: a.id } }
  }
  return { error: 'invalid_kind' }
}

/** The recipients of a create, shaped and bounded (SCIM comes later). */
function readRecipients(raw: unknown, mode: string, owner: string): { recipients: shares.RecipientInput[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_RECIPIENTS_AT_CREATE) return { error: 'invalid_recipient' }
  const seen = new Set<string>()
  const out: shares.RecipientInput[] = []
  for (const x of raw) {
    const r = obj(x)
    if (r.kind !== 'user' && r.kind !== 'group') return { error: 'invalid_recipient' }
    const principal = normalizePrincipal(r.kind, r.principal)
    if (!principal || (r.kind === 'user' && principal === owner.toLowerCase())) return { error: 'invalid_recipient' }
    // D87: a snapshot has no role but view
    const role = r.role === undefined ? 'view' : r.role
    if (typeof role !== 'string' || !(SHARE_ROLES as readonly string[]).includes(role) || (mode === 'snapshot' && role !== 'view')) return { error: 'invalid_role' }
    const key = `${r.kind}:${principal}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind: r.kind, principal, role: role as ShareRole })
  }
  return { recipients: out }
}

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i] as T)
      }
    })
  )
  return out
}

export default function registerShareRoutes(app: Express, deps: ShareRouteDeps = {}) {
  const validatePrincipal = deps.validatePrincipal ?? realValidatePrincipal
  const getImageBytes = deps.getImageBytes ?? realGetImageBytes
  const copyImage = deps.copyImage ?? defaultCopyImage(getImageBytes)
  const maxSnapshotBytes = deps.maxSnapshotBytes ?? (() => undefined)

  const scimUnavailable = (res: Response, e: unknown) => {
    logger.warn('shares: a recipient could not be verified (SCIM unavailable); refused (fail closed)', { err: e })
    res.setHeader('Retry-After', '5')
    return res.status(503).json({ error: 'scim_unavailable', retryable: true })
  }

  /** The principal as stored: SCIM's normalized form, or the typed one when neither identity may filter SCIM here ('unverified'). */
  async function verified(kind: string, principal: string, token: string): Promise<string | 'invalid'> {
    const v = await validatePrincipal(kind, principal, token)
    return v === 'invalid' ? 'invalid' : v === 'unverified' ? principal : v
  }

  // ---- preview -----------------------------------------------------------------------------------------------------
  app.get('/api/shares/preview', auth, async (req, res) => {
    try {
      const q = req.query
      const hasArtifact = typeof q.artifactKind === 'string' || typeof q.artifactId === 'string'
      await ensureReady(authed(req))
      if (!hasArtifact) {
        // the SH1 call (a chat, no mode): kept as it shipped, now with the acknowledgment keys of the share dialog
        const sid = typeof q.sessionId === 'string' ? q.sessionId : ''
        if (!ID_RE.test(sid)) return res.status(400).json({ error: 'invalid_session_id' })
        if (typeof q.mode === 'string') {
          const out = await shares.previewShare(authed(req).email, authed(req).token, { kind: 'chat', sessionId: sid })
          return send(res, shares.isRefusal(out) ? { status: out.status === 404 ? 404 : out.status, error: out.error === 'source_not_found' ? 'session_not_found' : out.error } : out)
        }
        const preview = await previewSession(authed(req).email, authed(req).token, sid)
        if (!preview) return res.status(404).json({ error: 'session_not_found' })
        return res.json({ ...preview, dataSources: preview.dataSources.map((d) => ({ ...d, key: `${d.kind}:${d.label}` })) })
      }
      const src = readSource({ kind: 'artifact', artifact: { kind: q.artifactKind, id: q.artifactId } })
      if ('error' in src) return res.status(400).json({ error: src.error })
      const out = await shares.previewShare(authed(req).email, authed(req).token, src.source)
      return send(res, out)
    } catch (e) {
      fail(res, e, 'preview')
    }
  })

  // ---- create ------------------------------------------------------------------------------------------------------
  app.post('/api/shares', auth, async (req, res) => {
    try {
      const b = obj(req.body)
      const email = authed(req).email
      const acc = parseShareAccess(b)
      if (!acc.ok) return res.status(400).json({ error: acc.error })
      const grant = acc.access ? accessGrant(acc.access) : null
      // an `access` names the mode itself: a `mode` that says otherwise is a contradiction, not a preference
      if (grant && b.mode !== undefined && b.mode !== grant.mode) return res.status(400).json({ error: 'invalid_mode' })
      const mode = grant ? grant.mode : b.mode === undefined ? 'snapshot' : b.mode
      if (mode !== 'snapshot' && mode !== 'live') return res.status(400).json({ error: 'invalid_mode' })
      const src = readSource(b)
      if ('error' in src) return res.status(400).json({ error: src.error })
      // access is for the artifacts that have versions: not for a chat, not for an image
      if (grant && (src.source.kind !== 'artifact' || !(shares.VERSIONED_ARTIFACT_KINDS as readonly string[]).includes(src.source.artifactKind))) return res.status(400).json({ error: 'invalid_access' })
      const baseRevision = b.baseRevision === undefined ? null : b.baseRevision
      if (baseRevision !== null && (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 1)) return res.status(400).json({ error: 'invalid_request' })
      // the recipients' role is what the access grants; one that says otherwise is refused
      const rawRecipients = grant && Array.isArray(b.recipients) ? b.recipients.map((x) => (x && typeof x === 'object' && !Array.isArray(x) && (x as Record<string, unknown>).role === undefined ? { ...(x as object), role: grant.role } : x)) : b.recipients
      const rec = readRecipients(rawRecipients, mode, email)
      if ('error' in rec) return res.status(400).json({ error: rec.error })
      if (grant && rec.recipients.some((r) => r.role !== grant.role)) return res.status(400).json({ error: 'invalid_role' })
      const ack = b.acknowledgedSources
      if (!Array.isArray(ack) || ack.length > 200 || ack.some((x) => typeof x !== 'string')) return res.status(400).json({ error: 'invalid_request' })
      if (b.includeToolPayloads !== undefined && typeof b.includeToolPayloads !== 'boolean') return res.status(400).json({ error: 'invalid_request' })
      const expiry = { expiresIn: b.expiresIn, expiresInDays: b.expiresInDays }
      await ensureReady(authed(req))

      // the source and the admin policy first: nothing about recipients is looked up for a source that is not hers
      const ok = await shares.authorizeCreate(email, authed(req).token, { mode, source: src.source, includeToolPayloads: b.includeToolPayloads === true, recipients: rec.recipients })
      if (shares.isRefusal(ok)) return send(res, ok)
      const checked = resolveExpiry(expiry, ok.policy)
      if (!checked.ok) return res.status(400).json({ error: checked.error })

      // recipients: SCIM with the caller's token, fail closed
      let principals: string[]
      try {
        principals = await mapLimited(rec.recipients, SCIM_CONCURRENCY, (r) => verified(r.kind, r.principal, authed(req).token))
      } catch (e) {
        if (!(e instanceof ScimUnavailableError)) throw e
        return scimUnavailable(res, e)
      }
      if (principals.some((p) => p === 'invalid')) return res.status(400).json({ error: 'invalid_recipient' })
      const recipients = rec.recipients.map((r, i) => ({ ...r, principal: principals[i] as string }))

      const out = await shares.createShare(email, authed(req).token, {
        mode,
        source: src.source,
        recipients,
        expiry,
        includeToolPayloads: b.includeToolPayloads === true,
        acknowledgedSources: ack as string[],
        maxSnapshotBytes: maxSnapshotBytes() ?? SHARE_SNAPSHOT_MAX_BYTES,
        access: acc.access,
        versionNos: acc.versionNos,
        baseRevision,
      })
      return send(res, out, 201)
    } catch (e) {
      fail(res, e, 'create')
    }
  })

  // ---- list --------------------------------------------------------------------------------------------------------
  app.get('/api/shares', auth, async (req, res) => {
    try {
      const q = req.query
      const direction = q.direction === undefined ? 'out' : q.direction
      if (direction !== 'out' && direction !== 'in') return res.status(400).json({ error: 'invalid_direction' })
      const sourceKind = q.sourceKind === undefined ? null : q.sourceKind
      if (sourceKind !== null && sourceKind !== 'chat' && sourceKind !== 'artifact') return res.status(400).json({ error: 'invalid_kind' })
      let cursor: { at: string; id: string } | null = null
      if (q.cursor !== undefined) {
        cursor = decodeCursor(q.cursor)
        if (!cursor) return res.status(400).json({ error: 'invalid_cursor' })
      }
      const limit = q.limit === undefined ? undefined : Number(q.limit)
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) return res.status(400).json({ error: 'invalid_limit' })
      await ensureReady(authed(req))
      res.json(await shares.listMyShares(authed(req).email, authed(req).token, { direction, sourceKind, cursor, limit }))
    } catch (e) {
      fail(res, e, 'list')
    }
  })

  // ---- read --------------------------------------------------------------------------------------------------------
  const notFound = async (req: Request, res: Response, shareId: unknown, reason: 'not_found' | 'rank_too_low' = 'not_found') => {
    await auditDenied(authed(req).email, authed(req).token, shareId, reason)
    return res.status(404).json(NOT_FOUND)
  }

  app.get('/api/shares/:token', auth, async (req, res) => {
    try {
      const t = req.params.token
      res.setHeader('Cache-Control', 'private, no-store')
      if (!isShareToken(t)) return await notFound(req, res, null)
      await ensureReady(authed(req))
      const r = await shares.readShare(authed(req).email, authed(req).token, t)
      if (!r) return await notFound(req, res, null)
      if (!r.isOwner) await auditView(authed(req).email, authed(req).token, r.id)
      res.json(r.body)
    } catch (e) {
      fail(res, e, 'read')
    }
  })

  // ---- expiry and revoke ---------------------------------------------------------------------------------------------
  /** A write refusal: the share is the caller's to see (a 403) or it is not (the one 404 body). */
  const refusal = async (req: Request, res: Response, out: shares.Refusal, shareId: unknown = null) => {
    if (out.status === 404 && out.error === 'share_not_found') return notFound(req, res, shareId)
    if (out.status === 403) await auditDenied(authed(req).email, authed(req).token, shareId, 'rank_too_low')
    return send(res, out)
  }
  /** The id of a share the caller can see (for the denial row's target), or null. */
  const idOf = async (req: Request, t: string): Promise<string | null> => {
    const r = await shares.readShareId(authed(req).email, authed(req).token, t)
    return r
  }

  app.patch('/api/shares/:token', auth, async (req, res) => {
    try {
      const t = req.params.token
      if (!isShareToken(t)) return await notFound(req, res, null)
      const body = obj(req.body)
      await ensureReady(authed(req))
      if (body.expiresIn === undefined && typeof body.expiresInDays !== 'number') return res.status(400).json({ error: 'expiry_out_of_range' })
      const out = await shares.setExpiry(authed(req).email, authed(req).token, t, { expiresIn: body.expiresIn, expiresInDays: body.expiresInDays })
      if (shares.isRefusal(out)) return await refusal(req, res, out, out.status === 403 ? await idOf(req, t) : null)
      res.json(out)
    } catch (e) {
      fail(res, e, 'expiry')
    }
  })

  app.delete('/api/shares/:token', auth, async (req, res) => {
    try {
      const t = req.params.token
      if (!isShareToken(t)) return await notFound(req, res, null)
      await ensureReady(authed(req))
      const out = await shares.revokeShare(authed(req).email, authed(req).token, t)
      if (shares.isRefusal(out)) return await refusal(req, res, out, out.status === 403 ? await idOf(req, t) : null)
      res.status(204).end()
    } catch (e) {
      fail(res, e, 'revoke')
    }
  })

  // ---- recipients --------------------------------------------------------------------------------------------------
  app.get('/api/shares/:token/recipients', auth, async (req, res) => {
    try {
      const t = req.params.token
      res.setHeader('Cache-Control', 'private, no-store')
      if (!isShareToken(t)) return await notFound(req, res, null)
      await ensureReady(authed(req))
      const out = await shares.listRecipients(authed(req).email, authed(req).token, t)
      if (shares.isRefusal(out)) return await refusal(req, res, out)
      res.json(out)
    } catch (e) {
      fail(res, e, 'recipients list')
    }
  })

  app.post('/api/shares/:token/recipients', auth, async (req, res) => {
    try {
      const t = req.params.token
      if (!isShareToken(t)) return await notFound(req, res, null)
      const b = obj(req.body)
      if (b.kind !== 'user' && b.kind !== 'group') return res.status(400).json({ error: 'invalid_recipient' })
      const principal = normalizePrincipal(b.kind, b.principal)
      if (!principal) return res.status(400).json({ error: 'invalid_recipient' })
      const role = b.role === undefined ? 'view' : b.role
      await ensureReady(authed(req))
      if (typeof role !== 'string' || !roleRank(role)) {
        // a stranger still gets the 404 (a share's existence never leaks), everybody else the role error
        if (!(await idOf(req, t))) return await notFound(req, res, null)
        return res.status(400).json({ error: 'invalid_role' })
      }
      // role and rank are checked before SCIM is asked about anybody
      const gate = await shares.checkRecipientWrite(authed(req).email, authed(req).token, t, role)
      if (shares.isRefusal(gate)) return await refusal(req, res, gate, gate.status === 403 ? await idOf(req, t) : null)
      let verdict: string
      try {
        verdict = await verified(b.kind, principal, authed(req).token)
      } catch (e) {
        if (!(e instanceof ScimUnavailableError)) throw e
        return scimUnavailable(res, e)
      }
      if (verdict === 'invalid') return res.status(400).json({ error: 'invalid_recipient' })
      const out = await shares.addRecipient(authed(req).email, authed(req).token, t, { kind: b.kind, principal: verdict, role: role as ShareRole })
      if (shares.isRefusal(out)) return await refusal(req, res, out, out.status === 403 ? await idOf(req, t) : null)
      res.status(out.added ? 201 : 200).json(out)
    } catch (e) {
      fail(res, e, 'recipient add')
    }
  })

  const member = (req: Request) => {
    const kind = req.params.kind as string
    return { kind, principal: normalizePrincipal(kind, req.params.principal as string) }
  }

  app.patch('/api/shares/:token/recipients/:kind/:principal', auth, async (req, res) => {
    try {
      const t = req.params.token
      if (!isShareToken(t)) return await notFound(req, res, null)
      const m = member(req)
      const role = obj(req.body).role
      await ensureReady(authed(req))
      if (!m.principal || (m.kind !== 'user' && m.kind !== 'group')) return res.status(400).json({ error: 'invalid_recipient' })
      const out = await shares.setRecipientRole(authed(req).email, authed(req).token, t, m.kind, m.principal, (typeof role === 'string' ? role : '') as ShareRole)
      if (shares.isRefusal(out)) return await refusal(req, res, out, out.status === 403 ? await idOf(req, t) : null)
      res.json(out)
    } catch (e) {
      fail(res, e, 'recipient role')
    }
  })

  app.delete('/api/shares/:token/recipients/:kind/:principal', auth, async (req, res) => {
    try {
      const t = req.params.token
      if (!isShareToken(t)) return await notFound(req, res, null)
      const m = member(req)
      await ensureReady(authed(req))
      if (!m.principal || (m.kind !== 'user' && m.kind !== 'group')) return res.status(400).json({ error: 'invalid_recipient' })
      const out = await shares.removeRecipient(authed(req).email, authed(req).token, t, m.kind, m.principal)
      if (shares.isRefusal(out)) return await refusal(req, res, out, out.status === 403 ? await idOf(req, t) : null)
      res.status(204).end()
    } catch (e) {
      fail(res, e, 'recipient remove')
    }
  })

  // ---- fork --------------------------------------------------------------------------------------------------------
  app.post('/api/shares/:token/fork', auth, async (req, res) => {
    try {
      const t = req.params.token
      if (!isShareToken(t)) return await notFound(req, res, null)
      await ensureReady(authed(req))
      const out = await shares.forkShare(authed(req).email, authed(req).token, t, { copyImage }, { versionNo: obj(req.body).versionNo })
      if (shares.isRefusal(out)) return await refusal(req, res, out, out.status === 403 ? await idOf(req, t) : null)
      res.status(201).json(out)
    } catch (e) {
      fail(res, e, 'fork')
    }
  })

  // ---- the versions of a `versions` share (versioning-v5) ----------------------------------------------------------
  registerShareVersionRoutes(app, (req, res, shareId) => notFound(req, res, shareId))

  // ---- images ------------------------------------------------------------------------------------------------------
  app.get('/api/shares/:token/images/:imageId', auth, async (req, res) => {
    try {
      const t = req.params.token
      const imageId = req.params.imageId as string
      if (!isShareToken(t) || !ID_RE.test(imageId)) return await notFound(req, res, null)
      await ensureReady(authed(req))
      const file = await shares.readShareImage(authed(req).email, authed(req).token, t, imageId, snapshotImageFile)
      if (!file) return await notFound(req, res, null)
      let bytes: Buffer
      try {
        // the file the snapshot recorded, read with the app's storage identity (server/imageStore.ts); never a client-supplied path
        bytes = await getImageBytes(authed(req).token, file.volumePath)
      } catch (e) {
        logger.warn('shares: image read failed', { err: e })
        return res.status(502).json({ error: 'image_unavailable' })
      }
      setArtifactHeaders(res, { contentType: file.contentType, fallbackName: `image-${randomUUID().slice(0, 8)}.png`, inlineRaster: true })
      res.setHeader('Cache-Control', 'private, no-cache')
      res.send(bytes)
    } catch (e) {
      fail(res, e, 'image')
    }
  })
}
