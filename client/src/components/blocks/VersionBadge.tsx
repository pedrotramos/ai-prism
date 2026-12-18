// versioning-v4: the version badge of a chat card (design-versioning.md §4.8). The block carries the `versionNo` it was stamped with; the head's current version
// comes from the ordered head store (a late /state answer never moves it backwards). When the head moved on, the badge opens THAT version read-only, and
// "Ver versão atual (v6)" opens the head. A legacy copy that a newer artifact replaced shows "Cópia antiga · abrir a atual" and opens the survivor. Theme tokens only.
import { useT } from '../../lib/i18n.tsx'
import { requestOpenVersion } from '../../lib/artifactEvents.ts'
import type { VersionedKind } from '../../../../shared/artifactVersions.ts'
import { useHeadState } from '../studio/useHeadState.ts'

interface VersionBadgeProps {
  kind: VersionedKind
  id: string | number | null | undefined
  /** the version this card was stamped with (absent on a legacy card) */
  versionNo: number | null | undefined
  /** opens the studio of an artifact (the card's own Open action) */
  onOpen?: (id: string | number | null | undefined) => void
}

export default function VersionBadge({ kind, id, versionNo, onOpen }: VersionBadgeProps) {
  const t = useT()
  const head = useHeadState(kind, id)
  if (id == null) return null
  const stamped = Number.isInteger(versionNo) && (versionNo as number) >= 1
  const successor = head?.supersededBy ?? null
  if (!stamped && successor == null) return null
  const n = versionNo as number
  const moved = stamped && head != null && head.versionNo > n
  const chip = 'inline-flex items-center rounded-pill border border-border-soft bg-surface-2 px-2 py-0.5 text-caption font-semibold text-muted'
  const link = 'font-semibold text-accent-text hover:underline'
  return (
    <div data-version-badge={stamped ? n : 'legacy'} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption">
      {stamped &&
        (moved && successor == null ? (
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
        ))}
      {successor != null ? (
        <button type="button" data-version-old-copy="" onClick={() => onOpen?.(successor)} className={link}>
          {t('versions.card.oldCopy')}
        </button>
      ) : (
        moved && (
          <button type="button" data-version-current="" onClick={() => onOpen?.(id)} className={link}>
            {t('versions.card.seeCurrent', { n: head!.versionNo })}
          </button>
        )
      )}
    </div>
  )
}
