// The artifact thumbnail contract (design-charts §5.6): the frame, the URL of a thumbnail and the switch that turns them off. Types, constants and pure helpers only,
// so the server (routes, listings) and the client (the `<img>`) say the same thing. Nothing here touches a database or the environment.

export type ThumbKind = 'deck' | 'spreadsheet' | 'document'
export const THUMB_KINDS: readonly ThumbKind[] = Object.freeze(['deck', 'spreadsheet', 'document'])
/** 16:9 for every kind, so the cards are uniform. */
export const THUMB_W = 640
export const THUMB_H = 360

export interface ThumbRef {
  /** a sealed version (`?v=`): immutable, no revision needed */
  versionNo?: number
  /** the head as of this revision (`?r=`): a moved head is served `no-store` */
  revision?: number
  /** the design-system key (`?t=`): a cache buster only, the server never trusts it */
  templateKey?: string
}

/** /api/artifacts/<kind>/<id>/thumbnail?r=<revision>[&v=<n>][&t=<templateKey>] */
export function thumbnailPath(kind: ThumbKind, id: string, o: ThumbRef): string {
  const q = new URLSearchParams()
  if (o.revision != null) q.set('r', String(o.revision))
  if (o.versionNo != null) q.set('v', String(o.versionNo))
  if (o.templateKey) q.set('t', o.templateKey)
  const qs = q.toString()
  return `/api/artifacts/${kind}/${encodeURIComponent(id)}/thumbnail${qs ? `?${qs}` : ''}`
}

/** /api/shares/<token>/thumbnail?v=<n>: a version a `versions` share lists. */
export function sharedThumbnailPath(token: string, versionNo: number): string {
  return `/api/shares/${encodeURIComponent(token)}/thumbnail?v=${versionNo}`
}

/**
 * The ARTIFACT_THUMBNAILS switch: unset, empty or `on` = every kind; `off` = none; a comma list of `<kind>:off` turns single kinds off (`deck:off`, the kill switch the
 * WebKit risk needs). An unknown token is ignored.
 */
export function thumbnailsEnabled(kind: ThumbKind, flag: string | null | undefined): boolean {
  const v = String(flag ?? '').trim().toLowerCase()
  if (!v || v === 'on') return true
  if (v === 'off') return false
  return !v.split(',').some((t) => t.trim() === `${kind}:off`)
}
