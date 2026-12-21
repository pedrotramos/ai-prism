import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { relativeTime } from '../../lib/date.ts'
import { ConfirmDialog, ProjectDot, ghostBtn, iconBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import ArtifactThumbnail from './ArtifactThumbnail.tsx'
import { artifactsApi } from './artifactsApi.ts'
import { DEFAULT_SCOPE, KINDS, SCOPES, accessBadgeKey, canDelete, canShare, deleteImpactUrl, failureKey, isBusy, openPlan, shareBadge, sharedVersionsList, versionChip } from './artifactsLogic.ts'
import ShareDialog from '../share/ShareDialog.tsx'
import { shareApi } from '../share/shareApi.ts'
import type { ApiFailure, ArtifactItem, ArtifactKind, ArtifactScope } from './artifactsLogic.ts'
import { useArtifacts } from './useArtifacts.ts'
import PinButton from '../PinButton.tsx'
import { usePins } from '../../hooks/usePins.ts'

// #/artifacts: every deck, spreadsheet, document and image the caller can read, newest first (ui-polish-r3 SH3, design P3).
// The page is the app's <main> (it replaces the chat column, like History and Projects). Tokens only; every control has a visible
// or programmatic name; the filters are plain toggle buttons (aria-pressed) reachable by Tab; the list announces its size politely.

const KIND_ICON: Record<ArtifactKind, (p: { size?: number; className?: string }) => JSX.Element> = {
  deck: Icon.Presentation,
  spreadsheet: Icon.SpreadsheetFile,
  document: Icon.FileText,
  image: Icon.Image,
}

export interface ArtifactsPageProps {
  /** the caller's e-mail: "by <name>" is shown for another member's artifact */
  email?: string
  /** project names by id, for the "in project" label */
  projectNames: Map<string, string>
  /** opens the artifact's chat (and its studio): the shell decides how */
  onOpen: (plan: NonNullable<ReturnType<typeof openPlan>>) => void
  onNewChat: () => void
  onBack: () => void
  onOpenMenu: () => void
  notify: (toast: { message: string; tone?: 'info' | 'error' }) => void
}

const seg = (on: boolean) =>
  `inline-flex items-center gap-1.5 min-h-9 px-3 rounded-control border text-label font-medium transition-colors duration-fast [@media(hover:none)]:min-h-11 ${
    on ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)]' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]'
  }`

function who(email: string): string {
  return email.split('@')[0] || email
}

export default function ArtifactsPage({ email, projectNames, onOpen, onNewChat, onBack, onOpenMenu, notify }: ArtifactsPageProps) {
  const t: TFn = useT()
  const titleId = useId()
  const searchId = useId()
  const [scope, setScope] = useState<ArtifactScope>(DEFAULT_SCOPE)
  const [kind, setKind] = useState<ArtifactKind | null>(null)
  const [search, setSearch] = useState('')
  const list = useArtifacts(scope, kind, search)
  // F1: the "Fixados" filter narrows the loaded cards to the pinned ones; pages keep loading while it is on, so a pin that sits further down is found
  const { isPinned } = usePins()
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const shown = pinnedOnly ? list.items.filter((i) => isPinned('artifact', `${i.kind}:${i.id}`)) : list.items
  // an error stops the auto-paging (no request loop during an outage): "Load more" is the explicit retry
  const { hasMore, loading: listLoading, loadingMore, error: listError, loadMore } = list
  useEffect(() => {
    if (pinnedOnly && hasMore && !listLoading && !loadingMore && !listError) void loadMore()
  }, [pinnedOnly, hasMore, listLoading, loadingMore, listError, loadMore])
  const [asking, setAsking] = useState<ArtifactItem | null>(null)
  // how many chat snapshots hold the artifact being deleted (they keep it: arch review #7)
  const [impact, setImpact] = useState(0)
  const [sharing, setSharing] = useState<{ item: ArtifactItem; tab: 'new' | 'manage' } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<ApiFailure | null>(null)
  const filtered = kind != null || search.trim() !== '' || pinnedOnly
  const returnTo = useRef<HTMLElement | null>(null)

  const askDelete = async (item: ArtifactItem) => {
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDeleteError(null)
    // the count is advice, never a gate: a failure to read it asks the plain question
    const count = await shareApi.chatSnapshots(deleteImpactUrl(item)).then((r) => (Number.isInteger(r.count) && r.count > 0 ? r.count : 0), () => 0)
    setImpact(count)
    setAsking(item)
  }
  const closeAsk = () => {
    setAsking(null)
    // the card is gone after a delete; Cancel (or Escape) returns to the control that opened the dialog
    queueMicrotask(() => returnTo.current?.isConnected && returnTo.current.focus())
  }
  const confirmDelete = async () => {
    if (!asking) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await artifactsApi.remove(asking.kind, asking.id)
      list.forget(asking)
      setAsking(null)
      notify({ message: t('artifacts.deleted'), tone: 'info' })
      // focus moves to the page heading: the card that had it no longer exists
      document.getElementById(titleId)?.focus()
    } catch (e) {
      const f = e as ApiFailure
      if (f.status === 404) {
        // already gone (deleted elsewhere): the list is right to drop it
        list.forget(asking)
        setAsking(null)
        notify({ message: t('artifacts.error.gone'), tone: 'info' })
        document.getElementById(titleId)?.focus()
      } else setDeleteError(f)
    } finally {
      setDeleting(false)
    }
  }

  const emptyCopy = filtered ? t('artifacts.emptyFiltered') : scope === 'projects' ? t('artifacts.emptyProjects') : scope === 'mine' || scope === 'all' ? t('artifacts.empty') : t('artifacts.emptyShared')

  return (
    <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
      <header className="shrink-0 min-h-14 flex items-center gap-2 px-2 md:px-5 border-b border-[var(--border)]">
        <button type="button" onClick={onOpenMenu} className="md:hidden grid place-items-center min-w-11 min-h-11 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')} title={t('shell.openMenu')}>
          <Icon.Menu size={20} />
        </button>
        <button type="button" onClick={onBack} className={`${ghostBtn} border-transparent bg-transparent`}>
          <Icon.ChevronLeft size={16} /> {t('artifacts.back')}
        </button>
      </header>

      <div className="w-full max-w-5xl mx-auto px-4 md:px-8 py-6 md:py-8 space-y-5">
        <div>
          <h1 id={titleId} tabIndex={-1} className="text-heading font-bold text-[var(--text)]">
            {t('artifacts.title')}
          </h1>
          <p className="text-body text-[var(--muted)]">{t('artifacts.intro')}</p>
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div role="group" aria-label={t('artifacts.scope.label')} className="flex flex-wrap gap-1.5">
              {SCOPES.map((s) => (
                <button key={s} type="button" aria-pressed={scope === s} onClick={() => setScope(s)} className={seg(scope === s)}>
                  {t(`artifacts.scope.${s}`)}
                </button>
              ))}
            </div>
            <div className="relative flex-1 min-w-48 max-w-sm">
              <label htmlFor={searchId} className="sr-only">
                {t('artifacts.search.label')}
              </label>
              <Icon.Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted)] pointer-events-none" />
              <input id={searchId} type="search" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} placeholder={t('artifacts.search.placeholder')} className={`${inputCls} pl-9`} autoComplete="off" />
            </div>
          </div>
          <div role="group" aria-label={t('artifacts.kind.label')} className="flex flex-wrap gap-1.5">
            <button type="button" aria-pressed={kind === null} onClick={() => setKind(null)} className={seg(kind === null)}>
              {t('artifacts.kind.all')}
            </button>
            <button type="button" data-testid="artifacts-pinned-filter" aria-pressed={pinnedOnly} onClick={() => setPinnedOnly((v) => !v)} className={seg(pinnedOnly)}>
              <Icon.Pin size={14} filled={pinnedOnly} /> {t('pins.filter')}
            </button>
            {KINDS.map((k) => {
              const KindIcon = KIND_ICON[k]
              return (
                <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)} className={seg(kind === k)}>
                  <KindIcon size={14} /> {t(`artifacts.kind.${k}`)}
                </button>
              )
            })}
          </div>
        </div>

        <p role="status" aria-live="polite" className="sr-only">
          {list.loading || list.searching ? '' : t('artifacts.count', { n: shown.length })}
        </p>

        {list.loading ? (
          <div role="status" aria-label={t('artifacts.loading')} aria-busy="true" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-36 w-full" rounded="rounded-card" />
            ))}
          </div>
        ) : list.error && list.items.length === 0 ? (
          <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
            <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" />
            <p className="min-w-0 flex-1 text-body font-semibold text-[var(--text)]">{t(failureKey(list.error, 'list'))}</p>
            <button type="button" onClick={() => void list.reload()} className={ghostBtn}>
              {t('artifacts.retry')}
            </button>
          </div>
        ) : shown.length === 0 && !(pinnedOnly && (list.hasMore || list.loadingMore)) ? (
          <div className="rounded-card border border-dashed border-[var(--border)] px-4 py-10 text-center space-y-3">
            <p className="text-body font-medium text-[var(--text)]">{pinnedOnly ? t('pins.emptyFilter') : emptyCopy}</p>
            {pinnedOnly && <p className="text-label text-[var(--muted)]">{t('pins.emptyFilterHint')}</p>}
            {!filtered && (scope === 'mine' || scope === 'all') && <p className="text-label text-[var(--muted)]">{t('artifacts.emptyHint')}</p>}
            {!filtered && (scope === 'mine' || scope === 'all') && (
              <button type="button" onClick={onNewChat} className={primaryBtn}>
                <Icon.Plus size={16} /> {t('artifacts.newChat')}
              </button>
            )}
          </div>
        ) : (
          <>
            <ul aria-label={t('artifacts.title')} className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {shown.map((item) => (
                <ArtifactCard key={`${item.kind}:${item.id}`} item={item} email={email} projectName={item.projectId ? projectNames.get(item.projectId) : undefined} onOpen={onOpen} onDelete={(i) => void askDelete(i)} onShare={(i, tab) => setSharing({ item: i, tab })} t={t} />
              ))}
            </ul>
            {list.error && (
              <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
                <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" />
                <p className="min-w-0 flex-1 text-body font-semibold text-[var(--text)]">{t(failureKey(list.error, 'list'))}</p>
              </div>
            )}
            {list.hasMore && (
              <div className="flex justify-center">
                <button type="button" onClick={() => void list.loadMore()} disabled={list.loadingMore} className={ghostBtn}>
                  {list.loadingMore ? t('artifacts.loadingMore') : t('artifacts.loadMore')}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {sharing && (
        <ShareDialog
          source={{ kind: 'artifact', artifact: { kind: sharing.item.kind, id: sharing.item.id } }}
          initialTab={sharing.tab}
          onClose={() => {
            setSharing(null)
            void list.reload()
          }}
        />
      )}

      {asking && (
        <ConfirmDialog
          title={t('artifacts.confirm.title')}
          body={
            <>
              {t('artifacts.confirm.body', { title: asking.title || t('artifacts.untitled') })}
              {impact > 0 && <span className="mt-2 block font-semibold text-[var(--text)]">{t('artifacts.confirm.snapshots', { n: impact })}</span>}
              {deleteError && (
                <span role="alert" className="mt-2 block font-semibold text-[var(--danger)]">
                  {t(failureKey(deleteError, 'delete'))}
                </span>
              )}
            </>
          }
          confirmLabel={deleting ? t('artifacts.deleting') : t('artifacts.confirm.ok')}
          busy={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={closeAsk}
        />
      )}
    </main>
  )
}

interface CardProps {
  item: ArtifactItem
  email?: string
  projectName?: string
  onOpen: ArtifactsPageProps['onOpen']
  onDelete: (item: ArtifactItem) => void
  onShare: (item: ArtifactItem, tab: 'new' | 'manage') => void
  t: TFn
}

function ArtifactCard({ item, email, projectName, onOpen, onDelete, onShare, t }: CardProps) {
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
          className="block max-w-full text-left text-body font-semibold text-[var(--text)] break-words line-clamp-2 after:absolute after:inset-0 after:content-[''] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-60"
        >
          {title}
        </button>
        <p className="text-label text-[var(--muted)] truncate">
          {t(when.key, when.vars)}
          {!mine && ` · ${t('artifacts.by', { name: who(item.owner) })}`}
          {editor && ` · ${t('artifacts.editedBy', { name: who(editor) })}`}
        </p>
        <p className="flex flex-wrap items-center gap-1.5 pt-0.5 empty:hidden">
          {item.projectId && (
            <span className="inline-flex items-center gap-1.5 rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)] max-w-full">
              <ProjectDot id={item.projectId} size="sm" />
              <span className="truncate">{projectName || t('artifacts.inProject')}</span>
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
      <PinButton
        kind="artifact"
        id={`${item.kind}:${item.id}`}
        title={title}
        className="absolute z-10 top-1.5 right-24 bg-[var(--surface)]/90 border border-[var(--border)] opacity-0 data-[pinned=true]:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-fast"
      />
      {canShare(item) && (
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
      {canDelete(item) && (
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
