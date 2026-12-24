// Shares: the queries and the transactions behind the share routes (ui-polish-r3 SH5, design §2). Every function runs in ONE withTx as the
// caller, so row-level security (migration 0027) decides what she can see; the checks below repeat the rules for a clean HTTP status.
//
// A refusal is a value, { status, error, extra? }, never a throw: the route turns it into the response (the server/db/projects.ts shape).
// Mutations write their share.* audit row in their own transaction (counts and kinds only).
import { randomUUID } from 'node:crypto'
import { withTx } from './pool.ts'
import { projectGroups } from '../access.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordAdminAction } from '../audit.ts'
import { MODELS } from '../llm.ts'
import { dataSourcesOfSession } from './sharePreview.ts'
import type { DataSource } from '../dataSources.ts'
import { readSharingPolicy } from '../domains/artifacts/sharingPolicy.ts'
import { DEFAULT_EXPIRY_DAYS, expiryLabel, resolveExpiry } from '../domains/artifacts/shareExpiry.ts'
import type { SharingPolicy } from '../domains/artifacts/sharingPolicy.ts'
import { canGrant, newShareToken, normalizeRoleFor, OWNER_RANK, requireRank, roleRank, SHARE_ROLES } from '../domains/artifacts/shareAccess.ts'
import type { ShareMode, ShareRole } from '../domains/artifacts/shareAccess.ts'
import { acknowledgmentKeys, buildSnapshot, publicSnapshot, SHARE_SNAPSHOT_MAX_BYTES, SnapshotTooLargeError } from '../domains/artifacts/shareSnapshot.ts'
import type { ArtifactInput, ShareSnapshot, ThreadMessage } from '../domains/artifacts/shareSnapshot.ts'
import { fetchActiveMessages } from '../db/messages.ts'
import { VersionsShareAbort, attachShareVersions, getSharedVersion, listSharedVersions, prepareVersionsShare, VERSIONS_MANIFEST, VERSIONS_MANIFEST_BYTES } from './shareVersions.ts'
import { withLeaseWrite } from '../domains/artifacts/artifactLease.ts'
import { shareAccessOf } from '../domains/artifacts/shareAccess.ts'
import type { ArtifactVersion, ShareAccess, VersionedKind } from '../../shared/artifactVersions.ts'
import {
  insertOwnedDeck,
  insertOwnedDocument,
  insertOwnedImage,
  insertOwnedMessage,
  insertOwnedSpreadsheet,
  insertOwnedToolCalls,
} from '../ownerScopedWrites.ts'

type Id = unknown
type Row = Record<string, any> // any: pg rows are untyped
export interface Refusal {
  status: number
  error: string
  extra?: Record<string, unknown>
}
const refuse = (status: number, error: string, extra?: Record<string, unknown>): Refusal => (extra ? { status, error, extra } : { status, error })
export const isRefusal = (v: unknown): v is Refusal => !!v && typeof v === 'object' && typeof (v as Refusal).status === 'number' && typeof (v as Refusal).error === 'string'

export const ARTIFACT_KINDS = Object.freeze(['deck', 'spreadsheet', 'document', 'image'] as const)
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]
/** the artifact kinds that have versions (an image has no edit path, so no history) */
export const VERSIONED_ARTIFACT_KINDS = Object.freeze(['deck', 'spreadsheet', 'document'] as const)
const TABLE: Record<ArtifactKind, string> = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents', image: 'chat_images' }
const BLOCK_ID: Record<ArtifactKind, string> = { deck: 'deckId', spreadsheet: 'spreadsheetId', document: 'documentId', image: 'imageId' }

export const MAX_RECIPIENTS_PER_SHARE = 200
export { DEFAULT_EXPIRY_DAYS }
const TITLE_MAX = 300

export type SourceInput = { kind: 'chat'; sessionId: string } | { kind: 'artifact'; artifactKind: ArtifactKind; artifactId: string }
export interface Source {
  input: SourceInput
  sessionId: string
  title: string
  inProject: boolean
  ephemeral: boolean
}
export interface RecipientInput {
  kind: 'user' | 'group'
  principal: string
  role: ShareRole
}

const me = (email: Ident): string => String(email ?? '').trim().toLowerCase()
const keyed = (d: DataSource): DataSource & { key: string } => ({ ...d, key: `${d.kind}:${d.label}` })

// ---- the source ---------------------------------------------------------------------------------------------------

/**
 * The source the caller may share, or a refusal: 404 source_not_found (it is not hers to see, or it does not exist), 403 not_owner
 * (a member of the project it is in, below manage), 409 ephemeral_chat. Her own chat, or a project chat of a project she manages
 * (snapshot only: the live case is refused by the caller of this function).
 */
export async function resolveSource(c: DbClient, email: Ident, input: SourceInput): Promise<Source | Refusal> {
  const notFound = refuse(404, 'source_not_found')
  let sessionId: string
  let artifactTitle: string | null = null
  if (input.kind === 'artifact') {
    const r = await c.query(`SELECT t.session_id, ${input.artifactKind === 'image' ? `coalesce(nullif(t.prompt, ''), 'Imagem')` : 't.title'} AS title FROM ${TABLE[input.artifactKind]} t WHERE t.id = $1`, [input.artifactId])
    if (!r.rows.length) return notFound
    sessionId = String(r.rows[0].session_id)
    artifactTitle = String(r.rows[0].title ?? '')
  } else {
    sessionId = input.sessionId
  }
  const s = await c.query(
    `SELECT s.id, s.title, s.user_email, s.project_id, s.ephemeral,
            CASE WHEN s.project_id IS NOT NULL THEN ai_prism.aip_project_rank(s.project_id) END AS prank
       FROM chat_sessions s WHERE s.id = $1`,
    [sessionId]
  )
  const x = s.rows[0]
  if (!x) return notFound
  const inProject = x.project_id != null
  if (!inProject && me(x.user_email) !== me(email)) return notFound
  if (inProject && Number(x.prank || 0) < 2) return Number(x.prank || 0) >= 1 ? refuse(403, 'not_owner') : notFound
  if (x.ephemeral === true) return refuse(409, 'ephemeral_chat')
  const title = (artifactTitle ?? String(x.title ?? '')).trim() || 'Sem título'
  return { input, sessionId, title: title.slice(0, TITLE_MAX), inProject, ephemeral: false }
}

/** The artifacts of a chat (or the one artifact) the caller may share, in the snapshot's input shape. */
async function loadArtifacts(c: DbClient, source: Source): Promise<ArtifactInput[]> {
  const want = (kind: ArtifactKind): string | null => (source.input.kind === 'artifact' ? (source.input.artifactKind === kind ? source.input.artifactId : null) : '')
  const out: ArtifactInput[] = []
  const filter = (kind: ArtifactKind) => {
    const w = want(kind)
    return w === null ? null : w === '' ? { sql: `session_id = $1`, params: [source.sessionId] } : { sql: `id = $1 AND session_id = $2`, params: [w, source.sessionId] }
  }
  const decks = filter('deck')
  if (decks) for (const x of (await c.query(`SELECT id, title, slides, meta FROM chat_decks WHERE ${decks.sql} ORDER BY id`, decks.params)).rows) out.push({ kind: 'deck', id: String(x.id), title: x.title, body: { slides: x.slides || [], meta: x.meta || {} } })
  const sheets = filter('spreadsheet')
  if (sheets) for (const x of (await c.query(`SELECT id, title, spec FROM chat_spreadsheets WHERE ${sheets.sql} ORDER BY id`, sheets.params)).rows) out.push({ kind: 'spreadsheet', id: String(x.id), title: x.title, body: { spec: x.spec || {} } })
  const docs = filter('document')
  if (docs) for (const x of (await c.query(`SELECT id, title, markdown FROM chat_documents WHERE ${docs.sql} ORDER BY id`, docs.params)).rows) out.push({ kind: 'document', id: String(x.id), title: x.title, body: { markdown: x.markdown || '' } })
  const imgs = filter('image')
  if (imgs) {
    for (const x of (await c.query(`SELECT id, prompt, model, volume_path, content_type FROM chat_images WHERE ${imgs.sql} ORDER BY id`, imgs.params)).rows) {
      out.push({ kind: 'image', id: String(x.id), title: String(x.prompt || 'Imagem').slice(0, TITLE_MAX), body: { prompt: x.prompt ?? null, model: x.model ?? null, contentType: x.content_type }, file: { volumePath: x.volume_path, contentType: x.content_type || 'image/png' } })
    }
  }
  return out
}

// ---- preview ------------------------------------------------------------------------------------------------------

export interface SharePreviewResult {
  dataSources: (DataSource & { key: string })[]
  requiresAcknowledgment: boolean
  sharedToolPayloads: SharingPolicy['sharedToolPayloads']
  toolPayloadsPresent: boolean
  snapshotBytes: number | null
  /** how many distinct people sent a message in the thread (1 for an artifact): the dialog says who is named when it is more than one */
  authorCount: number
  existingShares: ShareSummary[]
  /** SH8: what the dialog may offer: live only while the admin switch is on, and the highest role the admin allows */
  policy: { live: boolean; maxRole: SharingPolicy['maxRole']; maxExpiryDays: number; allowNeverExpire: boolean }
}

/** What sharing this source would send: the data sources (with their acknowledgment keys), the size, and the shares that already exist. */
export async function previewShare(email: Ident, token: Ident, input: SourceInput): Promise<SharePreviewResult | Refusal> {
  return withTx(email, token, async (c) => {
    const source = await resolveSource(c, email, input)
    if (isRefusal(source)) return source
    const policy = await readSharingPolicy(c)
    const dataSources = (await dataSourcesOfSession(c, source.sessionId)).map(keyed)
    const messages = source.input.kind === 'chat' ? ((await fetchActiveMessages(c, source.sessionId, email)) as ThreadMessage[]) : []
    const artifacts = await loadArtifacts(c, source)
    let snapshotBytes: number | null = null
    try {
      snapshotBytes = buildSnapshot({ sharer: me(email), messages, artifacts, includeToolPayloads: false, payloadsAllowed: false, maxBytes: Number.MAX_SAFE_INTEGER }).bytes
    } catch {
      snapshotBytes = null
    }
    // an unstamped message (sent_by NULL) is the chat creator's, the rule server/domains/chat/toolPayloads.ts authorOfMessage applies
    const chatOwner = String((await c.query(`SELECT user_email FROM chat_sessions WHERE id = $1`, [source.sessionId])).rows[0]?.user_email ?? '').trim().toLowerCase()
    const authorCount = Math.max(1, new Set(messages.map((m) => String(m.sent_by ?? chatOwner).trim().toLowerCase()).filter(Boolean)).size)
    const toolPayloadsPresent = messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
    const existing = await listShares(c, email, { direction: 'out', sourceSession: source.sessionId, artifact: source.input.kind === 'artifact' ? source.input : null, limit: 50 })
    return {
      dataSources,
      requiresAcknowledgment: dataSources.some((d) => d.obo),
      sharedToolPayloads: policy.sharedToolPayloads,
      toolPayloadsPresent,
      snapshotBytes,
      authorCount,
      existingShares: existing.items,
      policy: { live: policy.live === 'on', maxRole: policy.maxRole, maxExpiryDays: policy.maxExpiryDays, allowNeverExpire: policy.allowNeverExpire },
    }
  })
}

// ---- create -------------------------------------------------------------------------------------------------------

export interface CreateInput {
  mode: ShareMode
  source: SourceInput
  recipients: RecipientInput[]
  /** the request's `expiresIn` / legacy `expiresInDays`, resolved against the admin policy inside the transaction */
  expiry: { expiresIn?: unknown; expiresInDays?: unknown }
  includeToolPayloads: boolean
  acknowledgedSources: string[]
  maxSnapshotBytes?: number
  /** versioning-v5: what an artifact share grants. 'versions' lists `versionNos` (a snapshot with the v2 manifest); the others are live shares. null = the legacy shape */
  access?: ShareAccess | null
  versionNos?: number[] | null
  /** the revision of the artifact the sharer saw: a legacy artifact's v1 row is written with it (409 <kind>_conflict when stale) */
  baseRevision?: number | null
}

/** The checks that need the database and decide a refusal before any recipient is looked up in SCIM. */
export async function authorizeCreate(email: Ident, token: Ident, input: Pick<CreateInput, 'mode' | 'source' | 'includeToolPayloads'> & { recipients?: { role: ShareRole }[] }): Promise<{ policy: SharingPolicy } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, token, async (c) => {
    const source = await resolveSource(c, email, input.source)
    if (isRefusal(source)) return source
    // D88: people join a project chat through the project, never through a live share of it
    if (input.mode === 'live' && source.inProject) return refuse(409, 'use_project_membership')
    const policy = await readSharingPolicy(c)
    return gate(policy, input) ?? { policy }
  })
}

/**
 * The admin policy for a create. Live follows the admin setting like snapshot (SH7: its rank checks, turn admission and artifact edits
 * are enforced by the routes and by migration 0030): it is OFF until the admin turns `sharing.live` on. Tool payloads are a snapshot
 * option only (the table CHECK says so too).
 */
function gate(policy: SharingPolicy, input: Pick<CreateInput, 'mode' | 'source' | 'includeToolPayloads'> & { recipients?: { role: ShareRole }[] }): Refusal | null {
  if (policy[input.mode] !== 'on') return refuse(403, 'sharing_disabled')
  if (input.mode === 'live' && input.includeToolPayloads) return refuse(400, 'tool_payloads_snapshot_only')
  // maxRole caps what anybody is given (the database caps what anybody can do: aip_sharing_max_rank, 0030)
  if (input.recipients?.some((r) => roleRank(r.role) > roleRank(policy.maxRole))) return refuse(403, 'role_not_allowed')
  if ((input.source.kind === 'chat' ? policy.chats : policy.artifacts) !== 'on') return refuse(403, 'sharing_disabled')
  if (input.includeToolPayloads && policy.toolPayloads !== 'owner_choice') return refuse(403, 'sharing_disabled')
  return null
}

export interface CreatedShare {
  token: string
  url: string
  mode: ShareMode
  /** null: the share never expires */
  expiresAt: string | null
  dataSources: (DataSource & { key: string })[]
  access?: ShareAccess
}

export async function createShare(email: Ident, userToken: Ident, input: CreateInput): Promise<CreatedShare | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  try {
    return await createShareTx(email, userToken, input)
  } catch (e) {
    // a refusal found after the legacy v1 write: the transaction was rolled back (it threw), the client still gets the plain 4xx
    if (e instanceof VersionsShareAbort) return refuse(e.refusal.status, e.refusal.error, e.refusal.extra)
    throw e
  }
}

async function createShareTx(email: Ident, userToken: Ident, input: CreateInput): Promise<CreatedShare | Refusal> {
  return withTx(email, userToken, async (c) => {
    const source = await resolveSource(c, email, input.source)
    if (isRefusal(source)) return source
    if (input.mode === 'live' && source.inProject) return refuse(409, 'use_project_membership')
    const policy = await readSharingPolicy(c)
    const gated = gate(policy, input)
    if (gated) return gated
    const isLive = input.mode === 'live'
    if (isLive) {
      // the chat as it is NOW, under the shared lock an attach waits on (migration 0030): a chat that a concurrent attach just filed under a project
      // is refused cleanly here; the trigger aips_live_share_chat_lock repeats it for any other writer
      const now = await c.query(`SELECT project_id FROM chat_sessions WHERE id = $1 FOR SHARE`, [source.sessionId])
      if (now.rows[0]?.project_id != null) return refuse(409, 'use_project_membership')
    }
    const expiry = resolveExpiry(input.expiry, policy)
    if (!expiry.ok) return refuse(400, expiry.error)
    if (input.recipients.some((r) => r.kind === 'group') && policy.recipients === 'users_only') return refuse(400, 'invalid_recipient')

    const dataSources = (await dataSourcesOfSession(c, source.sessionId)).map(keyed)
    const have = new Set(acknowledgmentKeys(dataSources))
    const said = new Set(input.acknowledgedSources)
    if (have.size !== said.size || [...have].some((k) => !said.has(k))) return refuse(400, 'sources_changed', { dataSources })

    // a LIVE share freezes nothing: the recipients read the source itself (policies of 0027/0030), so there is no snapshot to build or to size
    let built: { snapshot: ShareSnapshot | null; bytes: number | null } = { snapshot: null, bytes: null }
    // a `versions` share freezes nothing either: its snapshot is the v2 manifest and the versions it lists are rows of share_versions. The selection is checked (and a
    // legacy artifact gets its v1 row) HERE, after every check that needs no write, and in this transaction: any later failure rolls the v1 back with the share.
    let versionIds: string[] = []
    const versioned = input.access === 'versions' && source.input.kind === 'artifact'
    if (versioned && source.input.kind === 'artifact') {
      if (input.mode !== 'snapshot' || !(['deck', 'spreadsheet', 'document'] as string[]).includes(source.input.artifactKind)) return refuse(400, 'invalid_access')
      const prep = await prepareVersionsShare(c, me(email), source.input.artifactKind as VersionedKind, source.input.artifactId, input.versionNos ?? [], input.baseRevision ?? null)
      if (!prep.ok) return refuse(prep.status, prep.error, prep.extra)
      versionIds = prep.versionIds
    }
    if (!isLive && versioned) {
      built = { snapshot: VERSIONS_MANIFEST as unknown as ShareSnapshot, bytes: VERSIONS_MANIFEST_BYTES }
    } else if (!isLive) {
      const messages = source.input.kind === 'chat' ? ((await fetchActiveMessages(c, source.sessionId, email)) as ThreadMessage[]) : []
      const artifacts = await loadArtifacts(c, source)
      try {
        built = buildSnapshot({
          sharer: me(email),
          messages,
          artifacts,
          includeToolPayloads: input.includeToolPayloads,
          payloadsAllowed: policy.toolPayloads === 'owner_choice',
          maxBytes: input.maxSnapshotBytes ?? SHARE_SNAPSHOT_MAX_BYTES,
        })
      } catch (e) {
        if (e instanceof SnapshotTooLargeError) return refuse(400, 'snapshot_too_large')
        throw e
      }
    }

    let row: Row | undefined
    for (let attempt = 0; attempt < 3 && !row; attempt++) {
      const r = await c.query(
        `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, include_tool_payloads, data_sources, snapshot, snapshot_bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, lower($8::text), CASE WHEN $9::int IS NULL THEN NULL ELSE now() + ($9::int * interval '1 hour') END, $10, $11::jsonb, $12::jsonb, $13)
         ON CONFLICT (token) DO NOTHING
         RETURNING id, token, expires_at`,
        [
          newShareToken(),
          input.mode,
          source.input.kind,
          source.sessionId,
          source.input.kind === 'artifact' ? source.input.artifactKind : null,
          source.input.kind === 'artifact' ? source.input.artifactId : null,
          source.title,
          email,
          expiry.hours,
          input.includeToolPayloads,
          JSON.stringify(dataSources.map(({ kind, label, obo, count }) => ({ kind, label, obo, count }))),
          built.snapshot ? JSON.stringify(built.snapshot) : null,
          built.bytes,
        ]
      )
      row = r.rows[0]
    }
    if (!row) throw new Error('could not allocate a share token')
    for (const r of input.recipients) {
      await c.query(
        `INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, $2, $3, $4, lower($5::text)) ON CONFLICT DO NOTHING`,
        [row.id, r.kind, r.principal, normalizeRoleFor({ kind: source.input.kind, artifactKind: source.input.kind === 'artifact' ? source.input.artifactKind : null }, r.role), email]
      )
    }
    await attachShareVersions(c, String(row.id), versionIds)
    const roles = { view: 0, edit: 0, manage: 0 }
    for (const r of input.recipients) roles[r.role]++
    await recordAdminAction(c, email, {
      action: 'share.create',
      target: `share:${row.id}`,
      details: {
        mode: input.mode,
        kind: source.input.kind,
        ...(source.input.kind === 'artifact' ? { artifactKind: source.input.artifactKind } : {}),
        ...(input.access ? { access: input.access, ...(versioned ? { versions: versionIds.length } : {}) } : {}),
        recipients: input.recipients.length,
        roles,
        sourceKinds: [...new Set(dataSources.map((d) => d.kind))],
        includeToolPayloads: input.includeToolPayloads,
        expiresIn: expiryLabel(expiry),
      },
    })
    return { token: row.token, url: `/#/s/${row.token}`, mode: input.mode, expiresAt: row.expires_at == null ? null : new Date(row.expires_at).toISOString(), dataSources, ...(input.access ? { access: input.access } : {}) }
  })
}

// ---- read ---------------------------------------------------------------------------------------------------------

export interface LoadedShare {
  id: string
  token: string
  mode: ShareMode
  kind: 'chat' | 'artifact'
  sessionId: string
  artifactKind: ArtifactKind | null
  artifactId: string | null
  title: string
  owner: string
  createdAt: Date
  expiresAt: Date | null
  revokedAt: Date | null
  snapshot: ShareSnapshot | null
  /** 4 owner, 1-3 recipient */
  rank: number
  /**
   * The caller created the share's CHAT but not the share (a project manager's snapshot of her project chat, F3, migration 0029): she
   * reads it and revokes it (rank 4) and nothing else; the writes below refuse her as `not_owner`.
   */
  sourceOwnerOnly: boolean
  valid: boolean
}

/** True for a share whose chat the caller (`$2`, an e-mail) created; row-level security (aips_source_owner_read) shows her such a row at all. */
const sourceOwnerSql = (emailParam: string): string => `EXISTS (SELECT 1 FROM chat_sessions sc WHERE sc.id = s.session_id AND lower(sc.user_email) = lower(${emailParam}::text))`

/** The share behind `shareToken` as the caller sees it (row-level security: hers, or one she is a valid recipient of), or null. */
export async function loadShare(c: DbClient, email: Ident, shareToken: string, { snapshot = false }: { snapshot?: boolean } = {}): Promise<LoadedShare | null> {
  const r = await c.query(
    `SELECT s.id, s.token, s.mode, s.kind, s.session_id, s.artifact_kind, s.artifact_id, s.title, s.created_by, s.created_at, s.expires_at, s.revoked_at,
            CASE WHEN $3::boolean THEN s.snapshot END AS snapshot,
            CASE WHEN s.created_by = lower($2::text) THEN 4 ELSE coalesce(ai_prism.aip_share_rank(s.id), 0) END AS rank,
            (s.created_by <> lower($2::text) AND ${sourceOwnerSql('$2')}) AS source_owner_only,
            (s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())) AS live_window
       FROM shares s WHERE s.token = $1`,
    [shareToken, email, snapshot]
  )
  const x = r.rows[0]
  if (!x || (!Number(x.rank) && !x.source_owner_only)) return null
  return {
    id: String(x.id),
    token: x.token,
    mode: x.mode,
    kind: x.kind,
    sessionId: String(x.session_id),
    artifactKind: x.artifact_kind ?? null,
    artifactId: x.artifact_id != null ? String(x.artifact_id) : null,
    title: x.title,
    owner: x.created_by,
    createdAt: x.created_at,
    expiresAt: x.expires_at,
    revokedAt: x.revoked_at ?? null,
    snapshot: x.snapshot ?? null,
    rank: x.source_owner_only ? Math.max(Number(x.rank), OWNER_RANK) : Number(x.rank),
    sourceOwnerOnly: x.source_owner_only === true,
    valid: x.live_window === true,
  }
}

/** A snapshot share of an artifact whose manifest is v2: the versions it lists are rows of share_versions, not a content copy (versioning-v5). */
export const isVersionsSnapshot = (s: Pick<LoadedShare, 'kind' | 'mode' | 'snapshot'>): boolean => s.kind === 'artifact' && s.mode === 'snapshot' && (s.snapshot as { v?: unknown } | null)?.v === 2

/**
 * The `versions` share behind a token as its reader (the owner or a valid recipient) sees it, inside her transaction, or null for EVERY other case (not a token, not
 * hers, revoked, expired, switched off, or a share of another shape): the recipient routes answer all of them with the one 404. The manifest is small, so reading it is cheap.
 */
export async function openVersionsShare(c: DbClient, email: Ident, shareToken: string): Promise<LoadedShare | null> {
  const s = await loadShare(c, email, shareToken, { snapshot: true })
  if (!s || !readable(s, await readSharingPolicy(c)) || !isVersionsSnapshot(s)) return null
  return s
}

/** Runs `fn` for the `versions` share of a token under the reader's identity (one transaction); null when there is no such share to read. */
export async function withVersionsShare<T>(email: Ident, token: Ident, shareToken: string, fn: (c: DbClient, share: LoadedShare) => Promise<T>): Promise<T | null> {
  return withTx(email, token, async (c) => {
    const s = await openVersionsShare(c, email, shareToken)
    return s ? fn(c, s) : null
  })
}

/** A share is readable now when it is in its window and its mode and kind are switched on (the owner's own link included). */
export function readable(s: LoadedShare, policy: SharingPolicy): boolean {
  return s.valid && policy[s.mode] === 'on' && (s.kind === 'chat' ? policy.chats : policy.artifacts) === 'on'
}

const roleName = (rank: number): ShareRole | 'owner' => (rank >= OWNER_RANK ? 'owner' : (SHARE_ROLES[rank - 1] ?? 'view'))

/** GET /api/shares/:token: the share as its recipient (or its owner) opens it, or null for every way of not being able to. */
export async function readShare(email: Ident, token: Ident, shareToken: string) {
  return withTx(email, token, async (c) => {
    const s = await loadShare(c, email, shareToken, { snapshot: true })
    if (!s) return null
    if (!readable(s, await readSharingPolicy(c))) return null
    if (s.mode === 'snapshot') {
      if (isVersionsSnapshot(s)) {
        // the versions it lists, metadata only: the manifest is not sent and the artifact's id is not named (a recipient has no head to reach)
        return {
          id: s.id,
          isOwner: s.rank >= OWNER_RANK,
          body: {
            mode: 'snapshot', kind: s.kind, access: 'versions', title: s.title, owner: s.owner, createdAt: s.createdAt, expiresAt: s.expiresAt, myRole: roleName(s.rank),
            artifact: { kind: s.artifactKind }, versions: await listSharedVersions(c, s.id),
          },
        }
      }
      return {
        id: s.id,
        isOwner: s.rank >= OWNER_RANK,
        body: { mode: 'snapshot', kind: s.kind, ...(s.kind === 'artifact' ? { access: 'legacy_snapshot' } : {}), title: s.title, owner: s.owner, createdAt: s.createdAt, expiresAt: s.expiresAt, myRole: roleName(s.rank), snapshot: publicSnapshot(s.snapshot) },
      }
    }
    const liveAccess = s.kind === 'artifact' ? shareAccessOf({ kind: 'artifact', mode: 'live', role: s.rank >= 3 ? 'manage' : s.rank === 2 ? 'edit' : 'view' }) : null
    return {
      id: s.id,
      isOwner: s.rank >= OWNER_RANK,
      body: { mode: 'live', kind: s.kind, ...(liveAccess ? { access: liveAccess } : {}), myRole: roleName(s.rank), ...(s.kind === 'chat' ? { sessionId: s.sessionId } : { artifact: { kind: s.artifactKind, id: s.artifactId } }) },
    }
  })
}

/** The volume file of an image a snapshot lists, for a reader who may read the share; null for everything else. */
export async function readShareImage(email: Ident, token: Ident, shareToken: string, imageId: string, fileOf: (snapshot: unknown, id: string) => { volumePath: string; contentType: string } | null) {
  return withTx(email, token, async (c) => {
    const s = await loadShare(c, email, shareToken, { snapshot: true })
    if (!s || s.mode !== 'snapshot' || !readable(s, await readSharingPolicy(c))) return null
    return fileOf(s.snapshot, imageId)
  })
}

// ---- list ---------------------------------------------------------------------------------------------------------

export interface ShareSummary {
  token: string
  mode: ShareMode
  kind: 'chat' | 'artifact'
  title: string
  owner: string
  createdAt: Date
  expiresAt: Date | null
  revokedAt: Date | null
  recipients: number
  myRole: ShareRole | 'owner'
  /** true when the caller created the share's chat but not the share: she may revoke it and nothing else (F3); her recipient count is hidden by row-level security, so it reads 0 */
  sourceOwnerOnly: boolean
  /** always null: the database keeps no per-recipient view date (arch #8) */
  lastViewedAt: Date | null
  /** SH8: what the share points at, so the app can open it (a recipient can read it already) or tell a manager which chat a row is about */
  sessionId: string | null
  artifact: { kind: ArtifactKind; id: string } | null
}

export const LIST_LIMIT = { default: 20, max: 50 }

interface ListOpts {
  direction: 'out' | 'in'
  sourceKind?: 'chat' | 'artifact' | null
  cursor?: { at: string; id: string } | null
  limit?: number
  sourceSession?: string | null
  artifact?: { artifactKind: ArtifactKind; artifactId: string } | null
}

export async function listShares(c: DbClient, email: Ident, o: ListOpts): Promise<{ items: ShareSummary[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(o.limit ?? LIST_LIMIT.default, 1), LIST_LIMIT.max)
  const params: unknown[] = [email]
  // out: shares she created, and (F3) shares of a chat she created; in: shares she is a valid recipient of
  const where: string[] = [
    o.direction === 'out'
      ? `(s.created_by = lower($1::text) OR ${sourceOwnerSql('$1')})`
      : `s.created_by <> lower($1::text) AND s.id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[])`,
  ]
  if (o.sourceKind) where.push(`s.kind = $${params.push(o.sourceKind)}`)
  if (o.sourceSession) where.push(`s.session_id = $${params.push(o.sourceSession)}`)
  if (o.artifact) where.push(`s.artifact_kind = $${params.push(o.artifact.artifactKind)} AND s.artifact_id = $${params.push(o.artifact.artifactId)}`)
  if (o.cursor) where.push(`(s.created_at, s.id) < ($${params.push(o.cursor.at)}::timestamptz, $${params.push(o.cursor.id)}::bigint)`)
  params.push(limit + 1)
  const r = await c.query(
    `SELECT s.id, s.token, s.mode, s.kind, s.title, s.created_by, s.created_at, s.expires_at, s.revoked_at, s.session_id, s.artifact_kind, s.artifact_id,
            to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key,
            (SELECT count(*)::int FROM share_recipients r WHERE r.share_id = s.id) AS recipients,
            CASE WHEN s.created_by = lower($1::text) THEN 4 ELSE coalesce(ai_prism.aip_share_rank(s.id), 1) END AS rank,
            (s.created_by <> lower($1::text) AND ${sourceOwnerSql('$1')}) AS source_owner_only
       FROM shares s WHERE ${where.join(' AND ')}
      ORDER BY s.created_at DESC, s.id DESC LIMIT $${params.length}`,
    params
  )
  const page = r.rows.slice(0, limit)
  const last = page[page.length - 1]
  const caller = me(email)
  const reaches = (x: Row): boolean => x.created_by === caller || x.source_owner_only === true || x.mode === 'live'
  return {
    items: page.map((x: Row) => ({
      token: x.token,
      mode: x.mode,
      kind: x.kind,
      title: x.title,
      owner: x.created_by,
      createdAt: x.created_at,
      expiresAt: x.expires_at,
      revokedAt: x.revoked_at ?? null,
      recipients: x.recipients,
      myRole: x.source_owner_only ? 'owner' : roleName(Number(x.rank)),
      sourceOwnerOnly: x.source_owner_only === true,
      lastViewedAt: null,
      // data minimization: a pointer only where the caller can already reach the source (her own rows, the chat she created, a live share she
      // is a valid recipient of). A snapshot recipient reaches the frozen copy through the token, never the source, so her row has none.
      sessionId: reaches(x) && x.kind === 'chat' && x.session_id != null ? String(x.session_id) : null,
      artifact: reaches(x) && x.kind === 'artifact' && x.artifact_id != null ? { kind: x.artifact_kind as ArtifactKind, id: String(x.artifact_id) } : null,
    })),
    nextCursor: r.rows.length > limit && last ? Buffer.from(JSON.stringify({ at: last.created_key, id: String(last.id) })).toString('base64url') : null,
  }
}

export async function listMyShares(email: Ident, token: Ident, o: ListOpts) {
  return withTx(email, token, (c) => listShares(c, email, o))
}

// ---- expiry and revoke --------------------------------------------------------------------------------------------

/** Owner only (403 not_owner for a recipient, 404 for a stranger). The window restarts from now; a revoked share stays revoked. */
export async function setExpiry(email: Ident, userToken: Ident, shareToken: string, request: { expiresIn?: unknown; expiresInDays?: unknown }): Promise<{ expiresAt: string | null } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, userToken, async (c) => {
    const s = await loadShare(c, email, shareToken)
    if (!s) return refuse(404, 'share_not_found')
    const status = requireRank(s.rank, OWNER_RANK)
    if (status === 403 || s.sourceOwnerOnly) return refuse(403, 'not_owner')
    if (s.revokedAt) return refuse(404, 'share_not_found')
    const policy = await readSharingPolicy(c)
    const expiry = resolveExpiry(request, policy)
    if (!expiry.ok) return refuse(400, expiry.error)
    const r = await c.query(
      `UPDATE shares SET expires_at = CASE WHEN $2::int IS NULL THEN NULL ELSE now() + ($2::int * interval '1 hour') END WHERE id = $1 AND revoked_at IS NULL RETURNING expires_at`,
      [s.id, expiry.hours]
    )
    if (!r.rows.length) return refuse(404, 'share_not_found')
    await recordAdminAction(c, email, { action: 'share.expiry_change', target: `share:${s.id}`, details: { by: 'owner', expiresIn: expiryLabel(expiry) } })
    return { expiresAt: r.rows[0].expires_at == null ? null : new Date(r.rows[0].expires_at).toISOString() }
  })
}

/** Owner only, idempotent: a share already revoked answers the same. The row stays for the retention sweep (7 days). */
export async function revokeShare(email: Ident, userToken: Ident, shareToken: string): Promise<{ revoked: true } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, userToken, async (c) => {
    const s = await loadShare(c, email, shareToken)
    if (!s) return refuse(404, 'share_not_found')
    if (requireRank(s.rank, OWNER_RANK) === 403) return refuse(403, 'not_owner')
    const r = await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id`, [s.id])
    if (r.rows.length) await recordAdminAction(c, email, { action: 'share.revoke', target: `share:${s.id}`, details: { by: 'owner' } })
    return { revoked: true }
  })
}

// ---- recipients ---------------------------------------------------------------------------------------------------

export async function listRecipients(email: Ident, userToken: Ident, shareToken: string) {
  return withTx(email, userToken, async (c) => {
    const s = await loadShare(c, email, shareToken)
    if (!s) return refuse(404, 'share_not_found')
    const r = await c.query(`SELECT kind, principal, role, added_by, added_at FROM share_recipients WHERE share_id = $1 ORDER BY added_at, principal`, [s.id])
    return r.rows.map((x: Row) => ({ kind: x.kind, principal: x.principal, role: x.role, addedBy: x.added_by, addedAt: x.added_at }))
  })
}

/** The rank behind a recipient write, as a refusal or the loaded share. */
async function writableRoster(c: DbClient, email: Ident, shareToken: string, role: unknown, need: 'add' | 'patch'): Promise<LoadedShare | Refusal> {
  const s = await loadShare(c, email, shareToken)
  if (!s) return refuse(404, 'share_not_found')
  if (s.sourceOwnerOnly) return refuse(403, 'not_owner') // the chat's creator revokes a manager's snapshot and does nothing else with it (F3)
  // D87: a snapshot has no role but view, whoever asks, so a wrong role is a 400 before any question of who may write
  if (s.mode === 'snapshot' && (need === 'patch' || role !== 'view')) return refuse(400, 'invalid_role')
  if (!roleRank(role)) return refuse(400, 'invalid_role')
  if (!canGrant(s.mode, s.rank, role)) return refuse(403, s.mode === 'snapshot' || s.rank < 3 ? 'not_owner' : 'role_not_allowed')
  const policy = await readSharingPolicy(c)
  if (!readable(s, policy) && s.rank < OWNER_RANK) return refuse(404, 'share_not_found')
  // maxRole: nobody is given more than the admin allows (a manager's own rank is capped by the database as well, aip_sharing_max_rank)
  if (roleRank(role) > roleRank(policy.maxRole)) return refuse(403, 'role_not_allowed')
  return s
}

export async function addRecipient(email: Ident, userToken: Ident, shareToken: string, r: RecipientInput): Promise<{ added: boolean } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, userToken, async (c) => {
    const s = await writableRoster(c, email, shareToken, r.role, 'add')
    if (isRefusal(s)) return s
    if (r.kind === 'user' && r.principal === me(s.owner)) return refuse(400, 'invalid_recipient')
    if ((await readSharingPolicy(c)).recipients === 'users_only' && r.kind === 'group') return refuse(400, 'invalid_recipient')
    const n = await c.query(`SELECT count(*)::int AS n FROM share_recipients WHERE share_id = $1`, [s.id])
    if (n.rows[0].n >= MAX_RECIPIENTS_PER_SHARE) return refuse(409, 'too_many_recipients')
    const role = normalizeRoleFor({ kind: s.kind, artifactKind: s.artifactKind }, r.role)
    const ins = await c.query(
      `INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, $2, $3, $4, lower($5::text)) ON CONFLICT DO NOTHING RETURNING principal`,
      [s.id, r.kind, r.principal, role, email]
    )
    if (!ins.rows.length) return { added: false }
    await recordAdminAction(c, email, { action: 'share.recipient_add', target: `share:${s.id}`, details: { role, byRole: roleName(s.rank) } })
    return { added: true }
  })
}

export async function setRecipientRole(email: Ident, userToken: Ident, shareToken: string, kind: string, principal: string, role: ShareRole): Promise<{ kind: string; principal: string; role: ShareRole } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, userToken, async (c) => {
    const s = await writableRoster(c, email, shareToken, role, 'patch')
    if (isRefusal(s)) return s
    const r = await c.query(`UPDATE share_recipients SET role = $4 WHERE share_id = $1 AND kind = $2 AND principal = $3 RETURNING role`, [s.id, kind, principal, normalizeRoleFor({ kind: s.kind, artifactKind: s.artifactKind }, role)])
    if (!r.rows.length) return refuse(404, 'recipient_not_found')
    await recordAdminAction(c, email, { action: 'share.recipient_role', target: `share:${s.id}`, details: { role: r.rows[0].role, byRole: roleName(s.rank) } })
    return { kind, principal, role: r.rows[0].role }
  })
}

/** The owner removes anyone, a live manager anyone below the owner, a recipient only herself (leaving). */
export async function removeRecipient(email: Ident, userToken: Ident, shareToken: string, kind: string, principal: string): Promise<{ removed: true } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, userToken, async (c) => {
    const s = await loadShare(c, email, shareToken)
    if (!s) return refuse(404, 'share_not_found')
    if (s.sourceOwnerOnly) return refuse(403, 'not_owner')
    const self = kind === 'user' && principal === me(email)
    const mayRemoveOthers = s.rank >= OWNER_RANK || (s.mode === 'live' && s.rank >= 3)
    if (!self && !mayRemoveOthers) return refuse(403, s.mode === 'snapshot' ? 'not_owner' : 'role_not_allowed')
    const exists = await c.query(`SELECT 1 FROM share_recipients WHERE share_id = $1 AND kind = $2 AND principal = $3`, [s.id, kind, principal])
    if (!exists.rows.length) return refuse(404, 'recipient_not_found')
    // audited BEFORE the delete: once her own row is gone she can no longer see the share the trail names
    if (self && s.rank < OWNER_RANK) await recordAdminAction(c, email, { action: 'share.leave', target: `share:${s.id}`, details: {} })
    else await recordAdminAction(c, email, { action: 'share.recipient_remove', target: `share:${s.id}`, details: { byRole: roleName(s.rank) } })
    await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND kind = $2 AND principal = $3`, [s.id, kind, principal])
    return { removed: true }
  })
}

/** The id of a share the caller can see (hers, or one she is a valid recipient of), or null: names the share in a denial row. */
export async function readShareId(email: Ident, userToken: Ident, shareToken: string): Promise<string | null> {
  return withTx(email, userToken, async (c) => (await loadShare(c, email, shareToken))?.id ?? null)
}

/** The role-and-rank check of an add, before anybody is looked up in SCIM: ok, or the refusal the add itself would give. */
export async function checkRecipientWrite(email: Ident, userToken: Ident, shareToken: string, role: unknown): Promise<{ ok: true } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  return withTx(email, userToken, async (c) => {
    const s = await writableRoster(c, email, shareToken, role, 'add')
    return isRefusal(s) ? s : { ok: true as const }
  })
}

// ---- fork ---------------------------------------------------------------------------------------------------------

export interface ForkDeps {
  /** Copies one image file into the forker's own storage; the volume file of the share is never shared with the copy. */
  copyImage: (token: Ident, email: Ident, file: { volumePath: string; contentType: string }) => Promise<{ volumePath: string; contentType: string }>
}

/** The model of a forked chat: the first model THIS workspace offers (the same filtered catalog as a new chat), never the static first entry. */
const chatModel = async (email: Ident, token: Ident): Promise<string> => {
  try {
    const { getUserModels } = await import('../models.ts')
    const m = (await getUserModels({ email, token } as never)).find((x: { id: string; modality?: string }) => x.modality !== 'image')
    if (m) return m.id
  } catch {
    // best-effort: fall through to the static catalog minus gated entries
  }
  return (MODELS.find((m) => m.modality !== 'image' && !m.gated) ?? MODELS[0])?.id ?? 'databricks-claude-sonnet-5-5'
}

/**
 * "Fazer minha cópia" (rank >= 1, both modes): a NEW personal chat the caller owns, with her own copy of the messages and artifacts of the
 * share. Every row is hers (sent_by is stamped from her identity), tool calls keep their name, label and status and carry no payload,
 * and the block ids are remapped to her artifacts. The share is untouched; the copy survives its revoke.
 */
export async function forkShare(email: Ident, userToken: Ident, shareToken: string, deps: ForkDeps, opts: { versionNo?: unknown } = {}): Promise<{ sessionId: string } | { artifact: { kind: ArtifactKind; id: string } } | Refusal> {
  projectGroups.invalidate(email) // C-10: a sharing mutation revalidates SCIM groups
  // a `versions` share forks ONE of the versions it lists (never the head, which the recipient cannot read): a new artifact in her own chat
  const asVersions = await withTx(email, userToken, async (c) => {
    const s = await openVersionsShare(c, email, shareToken)
    if (!s) return null
    if (!(await readSharingPolicy(c)).allowCopy) return refuse(403, 'copy_disabled')
    const n = opts.versionNo
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return refuse(400, 'version_required')
    const v = await getSharedVersion(c, s.id, n)
    if (!v) return refuse(404, 'share_not_found')
    return forkVersion(c, email, userToken, s, v)
  })
  if (asVersions) return asVersions
  // the files are copied first, outside the transaction (a slow volume write must not hold a connection): the share is read, its images copied
  const peek = await withTx(email, userToken, async (c) => {
    const s = await loadShare(c, email, shareToken, { snapshot: true })
    if (!s) return null
    const policy = await readSharingPolicy(c)
    const ok = readable(s, policy)
    // a LIVE share has no stored snapshot: the copy is of the source AS IT IS NOW, built with buildSnapshot under the FORKER's own row-level
    // security (she reads only what her live rank lets her read), then inserted by the same path as the snapshot fork. Tool payloads are never
    // included (includeToolPayloads false), whoever ran the tool.
    let live: ShareSnapshot | null = null
    if (ok && s.mode === 'live' && policy.allowCopy) {
      try {
        const source: Source = {
          input: s.kind === 'artifact' && s.artifactKind && s.artifactId ? { kind: 'artifact', artifactKind: s.artifactKind, artifactId: s.artifactId } : { kind: 'chat', sessionId: s.sessionId },
          sessionId: s.sessionId,
          title: s.title,
          inProject: false,
          ephemeral: false,
        }
        const messages = s.kind === 'chat' ? ((await fetchActiveMessages(c, s.sessionId, email)) as ThreadMessage[]) : []
        const artifacts = await loadArtifacts(c, source)
        live = buildSnapshot({ sharer: me(email), messages, artifacts, includeToolPayloads: false, payloadsAllowed: false, maxBytes: SHARE_SNAPSHOT_MAX_BYTES }).snapshot
      } catch (e) {
        if (e instanceof SnapshotTooLargeError) return { s, policy, ok, live: null, tooLarge: true }
        throw e
      }
    }
    return { s, policy, ok, live, tooLarge: false }
  })
  if (!peek || !peek.ok) return refuse(404, 'share_not_found')
  if (!peek.policy.allowCopy) return refuse(403, 'copy_disabled')
  if (peek.tooLarge) return refuse(400, 'snapshot_too_large')
  const snap = peek.s.mode === 'live' ? peek.live : peek.s.snapshot
  if (!snap) return refuse(404, 'share_not_found')
  const copied = new Map<string, { volumePath: string; contentType: string } | null>()
  for (const id of snap.images ?? []) {
    const file = snap._imageFiles && Object.hasOwn(snap._imageFiles, id) ? snap._imageFiles[id] : null
    if (!file) {
      copied.set(id, null)
      continue
    }
    try {
      copied.set(id, await deps.copyImage(userToken, email, file))
    } catch {
      copied.set(id, null) // a copy without that image is better than no copy
    }
  }
  return withTx(email, userToken, async (c) => {
    const s = await loadShare(c, email, shareToken, { snapshot: true })
    if (!s || !readable(s, await readSharingPolicy(c))) return refuse(404, 'share_not_found')
    // the snapshot of a snapshot share is the stored one; a live share's was built above, at the moment of the copy
    const sn: ShareSnapshot | null = s.mode === 'live' ? (snap as ShareSnapshot) : s.snapshot
    if (!sn) return refuse(404, 'share_not_found')
    const created = await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, $2, $3) RETURNING id`, [email, s.title.slice(0, TITLE_MAX), await chatModel(email, userToken)])
    const sid = String(created.rows[0].id)
    const idMap = new Map<string, string>() // `${kind}:${oldId}` → new id
    for (const a of sn.artifacts ?? []) {
      const body = (a.body ?? {}) as Row
      let nid: string | null = null
      if (a.kind === 'deck') nid = await insertOwnedDeck(c, email, sid, a.title, body.slides ?? [], body.meta ?? {})
      else if (a.kind === 'spreadsheet') nid = await insertOwnedSpreadsheet(c, email, sid, a.title, body.spec ?? {})
      else if (a.kind === 'document') nid = await insertOwnedDocument(c, email, sid, a.title, body.markdown ?? '')
      else if (a.kind === 'image') {
        const file = copied.get(a.id)
        if (file) nid = await insertOwnedImage(c, email, sid, { prompt: body.prompt, model: body.model, volumePath: file.volumePath, contentType: file.contentType })
      }
      if (nid) idMap.set(`${a.kind}:${a.id}`, nid)
    }
    const remap = (blocks: unknown): unknown => {
      if (!Array.isArray(blocks)) return blocks ?? null
      const out: unknown[] = []
      for (const b of blocks) {
        if (!b || typeof b !== 'object') {
          out.push(b)
          continue
        }
        const next: Row = { ...(b as Row) }
        // a scheduled-task proposal was staged for the SOURCE owner: the copy is read-only (the card shows no Schedule button) and accept refuses it anyway,
        // because it names the source owner (server/db/schedules.ts acceptScheduleProposal)
        if (next.type === 'schedule-proposal') {
          next.readOnly = true
          delete next.acceptedScheduleId
          delete next.stagedBy // the copy keeps no provenance: it was staged for nobody in this chat
        }
        let dropped = false
        for (const kind of ARTIFACT_KINDS) {
          const field = BLOCK_ID[kind]
          if (next[field] != null) {
            const mapped = idMap.get(`${kind}:${String(next[field])}`)
            if (mapped) next[field] = mapped
            else dropped = true // an artifact that could not be copied: the block would point at someone else's row
          }
        }
        if (!dropped) out.push(next)
      }
      return out.length ? out : null
    }
    for (const m of sn.messages ?? []) {
      const row = await insertOwnedMessage(c, email, {
        sessionId: sid,
        role: m.role,
        content: m.content,
        blocks: remap(m.blocks),
        sources: m.sources?.length ? m.sources : null,
      })
      if (m.toolCalls?.length) {
        await insertOwnedToolCalls(c, email, row.id, m.toolCalls.map((t) => ({ name: t.name, label: t.label ?? undefined, args: {}, result: null, status: t.status ?? 'ok', durationMs: t.durationMs ?? undefined })))
      }
    }
    await recordAdminAction(c, email, { action: 'share.fork', target: `share:${s.id}`, details: {} })
    if (s.kind === 'artifact' && s.artifactKind && s.artifactId) {
      const nid = idMap.get(`${s.artifactKind}:${s.artifactId}`)
      if (nid) return { artifact: { kind: s.artifactKind, id: nid } }
    }
    return { sessionId: sid }
  })
}

/** A new artifact in a new personal chat of the forker's, v1 `fork`, holding the content of one listed version. No lineage back to the source. */
async function forkVersion(c: DbClient, email: Ident, userToken: Ident, s: LoadedShare, v: ArtifactVersion): Promise<{ artifact: { kind: ArtifactKind; id: string } }> {
  const body = (v.content && typeof v.content === 'object' ? v.content : {}) as Row
  const created = await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, $2, $3) RETURNING id`, [email, v.title.slice(0, TITLE_MAX) || s.title.slice(0, TITLE_MAX), await chatModel(email, userToken)])
  const sid = String(created.rows[0].id)
  // the head trigger names the first version after what wrote it: `fork`
  await withLeaseWrite(c, null, 'fork')
  const id =
    v.kind === 'deck' ? await insertOwnedDeck(c, email, sid, v.title, body.slides ?? [], body.meta ?? {})
    : v.kind === 'spreadsheet' ? await insertOwnedSpreadsheet(c, email, sid, v.title, body.spec ?? {})
    : await insertOwnedDocument(c, email, sid, v.title, typeof body.markdown === 'string' ? body.markdown : '')
  await recordAdminAction(c, email, { action: 'share.fork', target: `share:${s.id}`, details: { versionNo: v.versionNo } })
  return { artifact: { kind: v.kind, id } }
}

// kept for the route's image copy default
export const newImagePath = (email: Ident, contentType: string): string => `${encodeURIComponent(String(email || 'anon'))}/${randomUUID()}.${(contentType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png'}`
