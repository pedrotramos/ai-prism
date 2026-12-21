// The database half of the artifact thumbnails (v2-scope charts-c7, design-charts §5.6, §5.10). Every function runs inside a caller's withTx (identity + RLS) and repeats the
// read rule in its own WHERE (artifactReadSql), so each query is owner- or membership-scoped on its own: "missing" and "not yours" are the same null. There is NO admin path
// (D6): an admin who is not a reader gets null like anyone else.
//
// The work per thumbnail is two queries on a miss and one on a hit, counted by the route tests:
//   readThumbAccess  the access query: is it readable, and at which revision / version (the cache key needs both)
//   readThumbSource  the content query: ONLY what the card draws (a deck's first slide, a sheet's first sheet, the top of a document), never the whole artifact
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { LEASE_TABLE } from '../domains/artifacts/artifactLease.ts'
import { readSharingPolicy } from '../domains/artifacts/sharingPolicy.ts'
import { isVersionsSnapshot, loadShare, readable } from './shares.ts'
import type { DbClient } from './pool.ts'
import type { ThumbSource } from '../domains/artifacts/thumbnails/compose.ts'
import { VERSIONED_KINDS } from '../../shared/artifactVersions.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'

type Row = Record<string, any> // any: a pg row

const ID_RE = /^\d{1,18}$/
/** How much of a document the card reads: it draws the top of the page. */
const DOC_CHARS = 6000

/** SQL for the slice of the stored content a card draws, from a head row (`d`) or a version's `content` jsonb. */
const HEAD_SLICE: Record<VersionedKind, string> = {
  deck: `d.slides -> 0`,
  spreadsheet: `d.spec`,
  document: `left(d.markdown, ${DOC_CHARS})`,
}
const VERSION_SLICE: Record<VersionedKind, string> = {
  deck: `v.content -> 'slides' -> 0`,
  spreadsheet: `v.content -> 'spec'`,
  document: `left(v.content ->> 'markdown', ${DOC_CHARS})`,
}

/** A deck slide is stored as a string (or, in older rows, `{ html }`). */
const slideOf = (raw: unknown): string | null => (typeof raw === 'string' ? raw : raw && typeof (raw as { html?: unknown }).html === 'string' ? (raw as { html: string }).html : null)

function sourceOf(kind: VersionedKind, title: unknown, slice: unknown): ThumbSource {
  const t = String(title ?? '')
  if (kind === 'deck') return { kind, title: t, slide: slideOf(slice) }
  if (kind === 'spreadsheet') return { kind, title: t, spec: slice ?? null }
  return { kind, title: t, markdown: typeof slice === 'string' ? slice : '' }
}

const validKind = (kind: string): kind is VersionedKind => (VERSIONED_KINDS as readonly string[]).includes(kind)

/** What the content query returns: the slice, and for a HEAD read the revision of the very row it was read from (one statement, so content and revision cannot disagree). */
export type ThumbRead = ThumbSource & { revision?: number }

export interface ThumbAccess {
  revision: number
  /** 0 = a LEGACY row: its v1 is the head */
  versionNo: number
  title: string
}

/** The ACCESS query: the head the caller may read, with its revision and version. null = missing or not readable (one answer). */
export async function readThumbAccess(c: DbClient, email: string, kind: string, id: string): Promise<ThumbAccess | null> {
  if (!validKind(kind) || !ID_RE.test(String(id))) return null
  const r = await c.query(`SELECT d.revision, d.version_no, d.title FROM ${LEASE_TABLE[kind]} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`, [id, email])
  const x = r.rows[0] as Row | undefined
  return x ? { revision: Number(x.revision), versionNo: Number(x.version_no), title: String(x.title ?? '') } : null
}

/**
 * The CONTENT query: the slice a card draws, of the head (`versionNo` null) or of a sealed version. It repeats the read rule on its own, so it is safe without the access
 * query before it. null = not readable, or no such sealed version.
 */
export async function readThumbSource(c: DbClient, email: string, kind: string, id: string, { versionNo }: { versionNo: number | null }): Promise<ThumbRead | null> {
  if (!validKind(kind) || !ID_RE.test(String(id))) return null
  if (versionNo == null) {
    const r = await c.query(`SELECT d.title, d.revision, ${HEAD_SLICE[kind]} AS slice FROM ${LEASE_TABLE[kind]} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`, [id, email])
    const x = r.rows[0] as Row | undefined
    return x ? { ...sourceOf(kind, x.title, x.slice), revision: Number(x.revision) } : null
  }
  if (!Number.isInteger(versionNo) || versionNo < 1) return null
  const r = await c.query(
    `SELECT v.title, ${VERSION_SLICE[kind]} AS slice
       FROM ai_prism.artifact_versions v
      WHERE v.artifact_kind = $1 AND v.artifact_id = $2 AND v.version_no = $3 AND v.sealed_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM ${LEASE_TABLE[kind]} d WHERE d.id = $2 AND ${artifactReadSql('d', '$4', kind)})`,
    [kind, id, versionNo, email]
  )
  const x = r.rows[0] as Row | undefined
  return x ? sourceOf(kind, x.title, x.slice) : null
}

export interface ThumbShare {
  shareId: string
  kind: VersionedKind
  artifactId: string
  /** `versions`: only the versions the share lists (never the head); `live`: the head, through the artifact read rule */
  access: 'versions' | 'live'
}

/**
 * The share behind a token, as the caller reads it: valid, in its window, switched on by the admin, of an artifact of a versioned kind, and either a `versions` share or a
 * live one. null for EVERY other case (not a token, not hers, revoked, expired, switched off, a chat share, a legacy content snapshot).
 */
export async function openThumbShare(c: DbClient, email: string, shareToken: string): Promise<ThumbShare | null> {
  const s = await loadShare(c, email, shareToken, { snapshot: true })
  if (!s || !readable(s, await readSharingPolicy(c)) || s.kind !== 'artifact' || !s.artifactId || !s.artifactKind || !validKind(s.artifactKind)) return null
  if (isVersionsSnapshot(s)) return { shareId: s.id, kind: s.artifactKind, artifactId: s.artifactId, access: 'versions' }
  if (s.mode === 'live') return { shareId: s.id, kind: s.artifactKind, artifactId: s.artifactId, access: 'live' }
  return null
}

/** The slice of ONE version a `versions` share lists (the join through share_versions is what RLS lets the recipient read); null for any other number. */
export async function readShareThumbSource(c: DbClient, shareId: string, versionNo: number): Promise<ThumbSource | null> {
  if (!/^\d{1,18}$/.test(String(shareId)) || !Number.isInteger(versionNo) || versionNo < 1) return null
  const r = await c.query(
    `SELECT v.artifact_kind, v.title,
            CASE v.artifact_kind WHEN 'deck' THEN v.content -> 'slides' -> 0 WHEN 'spreadsheet' THEN v.content -> 'spec' END AS slice,
            CASE v.artifact_kind WHEN 'document' THEN left(v.content ->> 'markdown', ${DOC_CHARS}) END AS md
       FROM ai_prism.share_versions sv JOIN ai_prism.artifact_versions v ON v.id = sv.version_id
      WHERE sv.share_id = $1 AND v.version_no = $2 AND v.sealed_at IS NOT NULL`,
    [shareId, versionNo]
  )
  const x = r.rows[0] as Row | undefined
  if (!x || !validKind(String(x.artifact_kind))) return null
  return sourceOf(x.artifact_kind as VersionedKind, x.title, x.artifact_kind === 'document' ? x.md : x.slice)
}
