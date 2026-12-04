// versioning-v4: the version badge of a chat card (design-versioning.md §4.8). The block carries the `versionNo` it was stamped with; the head's current version
// comes from GET …/state (cached per artifact, re-read when a version lands). When the head moved on, the badge opens THAT version read-only, and
// "Ver versão atual (v6)" opens the head. Theme tokens only.
import { useEffect, useState } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { onArtifactVersion, onVersionsChanged, requestOpenVersion, sameId } from '../../lib/artifactEvents.ts'
import type { VersionedKind } from '../../../../shared/artifactVersions.ts'
import { useVersionsApi } from '../studio/useArtifactState.ts'
import type { VersionsApi } from '../studio/versionsApi.ts'

const cache = new Map<string, { n: number; at: number }>()
const inflight = new Map<string, Promise<number | null>>()
const TTL_MS = 30_000

function readHead(api: VersionsApi, kind: VersionedKind, id: string | number, fresh: boolean): Promise<number | null> {
  const key = `${kind}:${id}`
  const hit = cache.get(key)
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.n)
  const pending = inflight.get(key)
  if (pending) return pending
  const p = api
    .state(kind, id)
    .then((s) => {
      cache.set(key, { n: s.versionNo, at: Date.now() })
      return s.versionNo
    })
    .catch(() => null)
    .finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

/** The head's current version number, or null while unknown (never loaded, or the caller cannot read it). */
export function useHeadVersion(kind: VersionedKind, id: string | number | null | undefined): number | null {
  const api = useVersionsApi()
  const [n, setN] = useState<number | null>(id != null ? cache.get(`${kind}:${id}`)?.n ?? null : null)
  useEffect(() => {
    if (id == null) return undefined
    let alive = true
    const load = (fresh: boolean) =>
      readHead(api, kind, id, fresh).then((v) => {
        if (alive && v != null) setN(v)
      })
    void load(false)
    const offV = onArtifactVersion((d) => d.artifactKind === kind && sameId(d.artifactId, id) && void load(true))
    const offC = onVersionsChanged((d) => d.kind === kind && sameId(d.id, id) && void load(true))
    return () => {
      alive = false
      offV()
      offC()
    }
  }, [api, kind, id])
  return n
}

interface VersionBadgeProps {
  kind: VersionedKind
  id: string | number | null | undefined
  /** the version this card was stamped with */
  versionNo: number | null | undefined
  /** opens the studio of this artifact (the card's own Open action) */
  onOpen?: (id: string | number | null | undefined) => void
}

export default function VersionBadge({ kind, id, versionNo, onOpen }: VersionBadgeProps) {
  const t = useT()
  const head = useHeadVersion(kind, Number.isInteger(versionNo) ? id : null)
  if (id == null || !Number.isInteger(versionNo) || (versionNo as number) < 1) return null
  const n = versionNo as number
  const moved = head != null && head > n
  const chip = 'inline-flex items-center rounded-pill border border-border-soft bg-surface-2 px-2 py-0.5 text-caption font-semibold text-muted'
  return (
    <div data-version-badge={n} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption">
      {moved ? (
        <button
          type="button"
          onClick={() => {
            onOpen?.(id)
            requestOpenVersion(kind, id, n)
          }}
          className={`${chip} hover:bg-surface-3 hover:text-fg`}
        >
          {t('versions.card.badge', { n })}
        </button>
      ) : (
        <span className={chip}>{t('versions.card.badge', { n })}</span>
      )}
      {moved && (
        <button type="button" data-version-current="" onClick={() => onOpen?.(id)} className="font-semibold text-accent-text hover:underline">
          {t('versions.card.seeCurrent', { n: head })}
        </button>
      )}
    </div>
  )
}
