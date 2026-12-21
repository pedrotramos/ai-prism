import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { ConfirmDialog, ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import ArtifactCard, { KIND_ICON } from './ArtifactCard.tsx'
import { artifactsApi } from './artifactsApi.ts'
import { DEFAULT_SCOPE, KINDS, SCOPES, deleteImpactUrl, failureKey, openPlan } from './artifactsLogic.ts'
import ShareDialog from '../share/ShareDialog.tsx'
import { shareApi } from '../share/shareApi.ts'
import type { ApiFailure, ArtifactItem, ArtifactKind, ArtifactScope } from './artifactsLogic.ts'
import { useArtifacts } from './useArtifacts.ts'
import { usePins } from '../../hooks/usePins.ts'

// #/artifacts: every deck, spreadsheet, document and image the caller can read, newest first (ui-polish-r3 SH3, design P3).
// The page is the app's <main> (it replaces the chat column, like History and Projects). Tokens only; every control has a visible
// or programmatic name; the filters are plain toggle buttons (aria-pressed) reachable by Tab; the list announces its size politely.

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
