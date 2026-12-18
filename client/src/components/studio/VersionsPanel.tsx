// versioning-v4: the version UI the three studios share (design-versioning.md §4.8). Theme tokens only; every string is in pt, en and es.
//   VersionsButton   the header toggle ("Versões")
//   VersionsPanel    the side list: v#, source icon, relative time, "review incomplete", the draft row on top; selecting a row opens it read-only
//   ViewingBar       "Vendo v3 · Restaurar · Exportar" over the stage while an old version is open
//   LockBanner       "Gerando…" / "Revisando visualmente…" while an AI edit holds the artifact; editing is off, navigation and Present stay
//   VersionsDialogs  the Restore confirm
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { relativeTime } from '../../lib/date.ts'
import ArtifactThumbnail from '../artifacts/ArtifactThumbnail.tsx'
import { StudioConfirmDialog, StudioIconButton } from './StudioChrome.tsx'
import type { ArtifactVersioning } from './useArtifactVersioning.ts'
import { sourceIconKey } from './versionsLogic.ts'
import type { VersionSource } from '../../../../shared/artifactVersions.ts'

const SOURCE_ICON = {
  chat: Icon.Sparkle,
  studio: Icon.Pencil,
  ai: Icon.Wand,
  restore: Icon.Undo,
} as const

export function VersionsButton({ v, className = '' }: { v: ArtifactVersioning; className?: string }) {
  const t = useT()
  return (
    <StudioIconButton
      label={t('versions.button')}
      onClick={() => v.setPanelOpen(!v.panelOpen)}
      pressed={v.panelOpen}
      data-versions-toggle=""
      className={className}
    >
      <Icon.History size={16} aria-hidden />
    </StudioIconButton>
  )
}

/** `override`: a studio that words the lock itself (the deck: the visual review's copy, and a deck still being created has no row to lock). null = no banner. */
export function LockBanner({ v, override }: { v: ArtifactVersioning; override?: { phase: string; text: string } | null }) {
  const t = useT()
  const shown = override !== undefined ? override : v.locked && v.lock.phase ? { phase: v.lock.phase, text: t(`versions.lock.${v.lock.phase}`) } : null
  if (!shown) return null
  return (
    <div role="status" data-version-lock={shown.phase} className="shrink-0 flex items-center gap-2 border-b border-border bg-warning-soft px-3 md:px-4 py-1.5 text-label text-warning">
      <span className="w-3 h-3 rounded-pill border-2 border-current border-t-transparent motion-safe:animate-spin shrink-0" aria-hidden />
      <span className="font-semibold">{shown.text}</span>
    </div>
  )
}

export function ViewingBar({ v, onExport, exportLabel }: { v: ArtifactVersioning; onExport: () => void; exportLabel?: string }) {
  const t = useT()
  const viewed = v.viewing
  if (!viewed) return null
  return (
    <div data-version-viewing={viewed.versionNo} className="shrink-0 flex flex-wrap items-center gap-2 border-b border-border bg-accent-soft px-3 md:px-4 py-1.5 text-label text-accent-text">
      <Icon.Eye size={14} aria-hidden className="shrink-0" />
      <span role="status" className="font-semibold">
        {t('versions.viewing', { n: viewed.versionNo })}
      </span>
      <span className="ml-auto flex items-center gap-1.5">
        {v.canRestoreViewed && (
          <button
            type="button"
            onClick={() => v.askRestore(viewed.versionNo)}
            disabled={v.acting !== null}
            data-version-restore=""
            className="min-h-8 max-md:min-h-11 rounded-control px-2.5 font-semibold bg-action text-on-action hover:opacity-90 disabled:bg-disabled disabled:text-disabled-text"
          >
            {t('versions.restore')}
          </button>
        )}
        <button
          type="button"
          onClick={onExport}
          disabled={v.acting !== null}
          data-version-export=""
          className="min-h-8 max-md:min-h-11 rounded-control px-2.5 font-semibold border border-border bg-raised text-fg hover:bg-surface-3 disabled:text-disabled-text"
        >
          {exportLabel || t('versions.export')}
        </button>
        <button
          type="button"
          onClick={v.closeVersion}
          data-version-back=""
          className="min-h-8 max-md:min-h-11 rounded-control px-2.5 font-semibold border border-border bg-raised text-fg hover:bg-surface-3"
        >
          {t('versions.backToCurrent')}
        </button>
      </span>
    </div>
  )
}

export function VersionsPanel({ v }: { v: ArtifactVersioning }) {
  const t = useT()
  if (!v.panelOpen) return null
  const viewedNo = v.viewing?.versionNo
  return (
    <aside role="region" aria-label={t('versions.title')} data-versions-panel className="shrink-0 border-b border-border bg-raised max-h-[45vh] md:max-h-none md:w-72 md:border-b-0 md:border-l flex flex-col min-h-0">
      <header className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-border-soft">
        <h2 className="text-body font-semibold text-fg min-w-0 truncate">{t('versions.title')}</h2>
        <span className="ml-auto" />
        <StudioIconButton label={t('versions.close')} onClick={() => v.setPanelOpen(false)}>
          <Icon.Close size={15} aria-hidden />
        </StudioIconButton>
      </header>
      <div className="shrink-0 px-3 py-2 border-b border-border-soft">
        <button
          type="button"
          onClick={v.saveVersion}
          disabled={!v.canSave || v.acting !== null}
          data-version-save=""
          className="w-full min-h-9 max-md:min-h-11 rounded-control font-semibold text-label px-3 bg-action text-on-action hover:opacity-90 disabled:bg-disabled disabled:text-disabled-text"
        >
          {t('versions.saveVersion')}
        </button>
      </div>
      <ol className="flex-1 min-h-0 overflow-y-auto p-1.5 flex flex-col gap-1" aria-busy={v.listState.loading || undefined}>
        {v.draft && (
          <li data-version-row="draft">
            <button
              type="button"
              onClick={v.closeVersion}
              aria-current={!viewedNo ? 'true' : undefined}
              className={`w-full text-left rounded-control px-2.5 py-2 hover:bg-surface-3 ${!viewedNo ? 'bg-surface-2' : ''}`}
            >
              <span className="block text-body font-semibold text-fg">{t('versions.draft')}</span>
              <span className="block text-caption text-faint">{t('versions.current')}</span>
            </button>
          </li>
        )}
        {v.items.map((it) => {
          const Src = SOURCE_ICON[sourceIconKey(it.source)]
          const isHead = it.versionNo === v.headNo
          const when = relativeTime(it.createdAt)
          const active = viewedNo === it.versionNo || (!viewedNo && isHead && !v.draft)
          return (
            <li key={it.versionNo} data-version-row={it.versionNo}>
              <button
                type="button"
                onClick={() => (isHead && !v.draft ? v.closeVersion() : v.openVersion(it.versionNo))}
                disabled={v.viewLoading}
                aria-current={active ? 'true' : undefined}
                className={`w-full text-left rounded-control px-2.5 py-2 hover:bg-surface-3 disabled:opacity-60 ${active ? 'bg-surface-2' : ''}`}
              >
                {it.thumbnailUrl && <ArtifactThumbnail src={it.thumbnailUrl} fallback={<Src size={20} />} className="mb-1.5 rounded-badge border border-border-soft" />}
                <span className="flex items-center gap-1.5 text-body font-semibold text-fg">
                  <Src size={13} className="text-muted shrink-0" aria-hidden />
                  <span>v{it.versionNo}</span>
                  {isHead && !v.draft && <span className="text-caption font-medium text-faint">{t('versions.current')}</span>}
                </span>
                <span className="block text-caption text-muted">{t(`versions.source.${it.source as VersionSource}`)}</span>
                <span className="block text-caption text-faint break-words">
                  {it.createdBy} · {t(when.key, when.vars)}
                </span>
                {it.review === 'incomplete' && <span className="block text-caption text-warning">{t('versions.reviewIncomplete')}</span>}
              </button>
            </li>
          )
        })}
        {!v.items.length && !v.listState.loading && !v.listState.error && !v.draft && <li className="px-2.5 py-2 text-caption text-faint">{t('versions.empty')}</li>}
        {v.listState.error && (
          <li role="alert" className="px-2.5 py-2 text-caption text-danger">
            {t('versions.loadError')}
          </li>
        )}
      </ol>
    </aside>
  )
}

export function VersionsDialogs({ v }: { v: ArtifactVersioning }) {
  const t = useT()
  if (v.restoreAsk == null) return null
  return (
    <StudioConfirmDialog
      title={t('versions.restoreConfirmTitle', { n: v.restoreAsk })}
      body={t('versions.restoreConfirmBody')}
      onCancel={v.cancelRestore}
      actions={[
        { id: 'cancel', label: t('versions.restoreConfirmCancel'), default: true, onClick: v.cancelRestore },
        { id: 'restore', label: t('versions.restoreConfirmOk'), tone: 'primary', onClick: () => void v.confirmRestore() },
      ]}
    />
  )
}
