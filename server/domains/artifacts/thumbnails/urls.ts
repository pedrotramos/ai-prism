// The `thumbnailUrl` of an artifact listing and of the version metadata (design-charts §5.6). The URL carries the head's revision (so a save changes it and the
// immutable cache never serves a stale picture) and the design-system key (so a DS edit changes it). null when ARTIFACT_THUMBNAILS is off for the kind, for an image,
// and for an item whose head the caller cannot read and which no `versions` share lists.
import { artifactReadSql } from '../artifactAccess.ts'
import { LEASE_TABLE } from '../artifactLease.ts'
import type { DbClient } from '../../../db/pool.ts'
import { THUMB_KINDS, sharedThumbnailPath, thumbnailPath, thumbnailsEnabled } from '../../../../shared/thumbnails.ts'
import type { ThumbKind } from '../../../../shared/thumbnails.ts'

/** The ARTIFACT_THUMBNAILS switch as the environment holds it (read per call, so a flip needs no restart). */
export const thumbnailFlag = (): string | undefined => process.env.ARTIFACT_THUMBNAILS

export interface UrlOptions {
  /** the design-system key of the caller's selected template (shared/deckTokenStyle.ts deckTemplateKey) */
  templateKey?: string
  /** ARTIFACT_THUMBNAILS; pass `thumbnailFlag()` */
  flag: string | undefined
}

/** The slice of a listing item the URLs read (and the field they write). */
export interface ThumbItem {
  kind: string
  id: string
  access?: string
  sharedVersionNos?: number[]
  share?: { token: string } | null
  thumbnailUrl?: string | null
}

const isThumbKind = (k: string): k is ThumbKind => (THUMB_KINDS as readonly string[]).includes(k)

/**
 * Sets `thumbnailUrl` on every item of a page, on the caller's transaction: ONE revision query per kind present (never per item), each repeating the read rule, so only a
 * head the caller may read gets an owner URL. Items reached only through a `versions` share point at the share route with their newest listed version.
 */
export async function attachThumbnailUrls(c: DbClient, email: string, items: ThumbItem[], o: UrlOptions): Promise<ThumbItem[]> {
  const byKind = new Map<ThumbKind, ThumbItem[]>()
  for (const it of items) {
    it.thumbnailUrl = null
    if (!isThumbKind(it.kind) || !thumbnailsEnabled(it.kind, o.flag)) continue
    if (it.access === 'versions') {
      const newest = Math.max(0, ...(it.sharedVersionNos ?? []))
      if (it.share?.token && newest >= 1) it.thumbnailUrl = sharedThumbnailPath(it.share.token, newest)
      continue
    }
    byKind.set(it.kind, [...(byKind.get(it.kind) ?? []), it])
  }
  for (const [kind, group] of byKind) {
    const r = await c.query(`SELECT d.id, d.revision FROM ${LEASE_TABLE[kind]} d WHERE d.id = ANY ($1::bigint[]) AND ${artifactReadSql('d', '$2', kind)}`, [[...new Set(group.map((i) => i.id))], email])
    const revisions = new Map<string, number>(r.rows.map((x: { id: unknown; revision: unknown }) => [String(x.id), Number(x.revision)]))
    for (const it of group) {
      const revision = revisions.get(it.id)
      if (revision != null) it.thumbnailUrl = thumbnailPath(kind, it.id, { revision, templateKey: o.templateKey })
    }
  }
  return items
}

/** The URL of one sealed version (`?v=`: immutable, no revision), or null when thumbnails are off for the kind. */
export function versionThumbnailUrl(kind: string, id: string, versionNo: number, o: UrlOptions): string | null {
  if (!isThumbKind(kind) || !thumbnailsEnabled(kind, o.flag)) return null
  return thumbnailPath(kind, id, { versionNo, templateKey: o.templateKey })
}
