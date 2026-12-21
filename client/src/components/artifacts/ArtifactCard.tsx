import * as Icon from '../Icons.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { relativeTime } from '../../lib/date.ts'
import { ProjectDot, iconBtn } from '../projects/ui.tsx'
import ArtifactThumbnail from './ArtifactThumbnail.tsx'
import PinButton from '../PinButton.tsx'
import { accessBadgeKey, canDelete, canShare, isBusy, openPlan, shareBadge, sharedVersionsList, versionChip } from './artifactsLogic.ts'
import type { ArtifactItem, ArtifactKind } from './artifactsLogic.ts'
import type { ArtifactsPageProps } from './ArtifactsPage.tsx'

// One artifact card: shared by the Artifacts page and the project page's Artifacts section.

export const KIND_ICON: Record<ArtifactKind, (p: { size?: number; className?: string }) => JSX.Element> = {
  deck: Icon.Presentation,
  spreadsheet: Icon.SpreadsheetFile,
  document: Icon.FileText,
  image: Icon.Image,
}

function who(email: string): string {
  return email.split('@')[0] || email
}

export interface CardProps {
  item: ArtifactItem
  email?: string
  projectName?: string
  /** shown as a chip when set (the project page marks what the caller can only read) */
  readOnlyLabel?: string
  /** the project page: the project is the page itself, so the project chip is dropped */
  hideProject?: boolean
  onOpen: ArtifactsPageProps['onOpen']
  /** absent = no delete/share controls (the project page lists read-mostly) */
  onDelete?: (item: ArtifactItem) => void
  onShare?: (item: ArtifactItem, tab: 'new' | 'manage') => void
  t: TFn
}

export default function ArtifactCard({ item, email, projectName, readOnlyLabel, hideProject, onOpen, onDelete, onShare, t }: CardProps) {
  const KindIcon = KIND_ICON[item.kind]
  const plan = openPlan(item)
  const title = item.title || t('artifacts.untitled')
  const when = relativeTime(item.updatedAt)
  const mine = !!email && item.owner.toLowerCase() === email.toLowerCase()
  // scope=all names the access in ONE badge (the share's mode and role are inside it); the other scopes keep the share badges
  const access = accessBadgeKey(item)
  const badge = access ? null : shareBadge(item)
  const chip = versionChip(item)
  const versions = sharedVersionsList(item)
  const editor = item.updatedBy && item.updatedBy !== item.owner ? item.updatedBy : null
  return (
    <li className="group relative flex flex-col rounded-card border border-[var(--border)] bg-raised overflow-hidden hover:bg-[var(--surface-2)] focus-within:border-[var(--accent)] transition-colors duration-fast">
      <span aria-hidden className="block border-b border-[var(--border)]">
        <ArtifactThumbnail src={item.kind === 'image' ? `/api/images/${encodeURIComponent(item.id)}` : item.thumbnailUrl} fallback={<KindIcon size={28} />} />
      </span>
      <div className="flex-1 min-w-0 px-3 pt-2.5 pb-3 space-y-1">
        <p className="flex items-center gap-1.5 text-caption font-semibold text-[var(--muted)]">
          <KindIcon size={13} /> {t(`artifacts.kind.${item.kind}`)}
        </p>
        {/* the title is the button, stretched over the whole card (::after), so its accessible name is exactly its visible text */}
        <button
          type="button"
          disabled={!plan}
          onClick={() => plan && onOpen(plan)}
          className="block max-w-full min-h-6 text-left text-body font-semibold text-[var(--text)] break-words line-clamp-2 after:absolute after:inset-0 after:content-[''] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-60"
        >
          {title}
        </button>
        <p className="text-label text-[var(--muted)] truncate">
          {t(when.key, when.vars)}
          {!mine && ` · ${t('artifacts.by', { name: who(item.owner) })}`}
          {editor && ` · ${t('artifacts.editedBy', { name: who(editor) })}`}
        </p>
        <p className="flex flex-wrap items-center gap-1.5 pt-0.5 empty:hidden">
          {item.projectId && !hideProject && (
            <span className="inline-flex items-center gap-1.5 rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)] max-w-full">
              <ProjectDot id={item.projectId} size="sm" />
              <span className="truncate">{projectName || t('artifacts.inProject')}</span>
            </span>
          )}
          {readOnlyLabel && (
            <span data-testid="readonly-badge" className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">
              {readOnlyLabel}
            </span>
          )}
          {access && (
            <span data-testid="access-badge" data-access={item.access} className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">
              {t(access)}
            </span>
          )}
          {chip && (
            <span data-testid="version-chip" title={versions ? t('artifacts.versions.shared', { list: versions }) : undefined} className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">
              {chip}
            </span>
          )}
          {versions && <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t('artifacts.versions.shared', { list: versions })}</span>}
          {isBusy(item) && (
            <span data-testid="busy-badge" className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--text)]">
              {t('artifacts.phase.busy')}
            </span>
          )}
          {badge && (
            <>
              <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(badge.modeKey)}</span>
              <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(badge.roleKey)}</span>
            </>
          )}
        </p>
      </div>
      {/* F1: pin the artifact (the Artifacts page only; the project page's read-only cards carry no handlers and no pin) */}
      {onShare && (
        <PinButton
          kind="artifact"
          id={`${item.kind}:${item.id}`}
          title={title}
          className="absolute z-10 top-1.5 right-24 bg-[var(--surface)]/90 border border-[var(--border)] opacity-0 data-[pinned=true]:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-fast"
        />
      )}
      {onShare && canShare(item) && (
        <button
          type="button"
          onClick={() => onShare(item, item.share ? 'manage' : 'new')}
          className={`${iconBtn} absolute z-10 top-1.5 right-12 bg-[var(--surface)]/90 border border-[var(--border)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-fast`}
          aria-label={t(item.share ? 'artifacts.manageAria' : 'artifacts.shareAria', { title })}
          title={t(item.share ? 'artifacts.manage' : 'artifacts.share')}
        >
          <Icon.Users size={15} />
        </button>
      )}
      {onDelete && canDelete(item) && (
        <button
          type="button"
          onClick={() => onDelete(item)}
          className={`${iconBtn} absolute z-10 top-1.5 right-1.5 bg-[var(--surface)]/90 border border-[var(--border)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-fast`}
          aria-label={t('artifacts.deleteAria', { title })}
          title={t('artifacts.delete')}
        >
          <Icon.Trash size={15} />
        </button>
      )}
    </li>
  )
}
