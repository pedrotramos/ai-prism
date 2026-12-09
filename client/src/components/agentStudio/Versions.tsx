import { useT } from '../../lib/i18n.tsx'
import { ghostBtn, primaryBtn } from '../projects/ui.tsx'
import type { VersionRow } from './studioApi.ts'

// The published versions of the agent, newest first. "Publish" freezes the current draft as the next version (the draft is saved first when it
// has changes); "Load as draft" puts an older version's graph on the canvas to edit; "Run this version" points the Run panel at it.

interface Props {
  versions: VersionRow[]
  published: number | null
  /** the newest saved version (0 when none) */
  latest: number
  runVersion: number | null
  loading: boolean
  canPublish: boolean
  /** the validation of the canvas is still running: publishing waits for it, without blaming the graph */
  checking: boolean
  publishing: boolean
  dirty: boolean
  /** publishes the latest version (saving the canvas first when it has changes) */
  onPublish: () => void
  /** pins an existing version */
  onPublishVersion: (v: number) => void
  onLoad: (v: number) => void
  onPick: (v: number) => void
  readOnly?: boolean
}

export default function Versions({ versions, published, latest, runVersion, loading, canPublish, checking, publishing, dirty, onPublish, onPublishVersion, onLoad, onPick, readOnly }: Props) {
  const t = useT()
  const list = [...versions].sort((a, b) => b.version - a.version)
  return (
    <div data-tour="studio-versions" className="p-3 space-y-4" role="group" aria-label={t('agentStudio.versions.title')}>
      <h2 className="text-body font-semibold text-[var(--text)]">{t('agentStudio.versions.title')}</h2>
      <p className="text-label text-[var(--muted)]">{t('agentStudio.versions.hint')}</p>
      {!readOnly && (
        <div className="space-y-1">
          <button type="button" className={primaryBtn} onClick={onPublish} disabled={!canPublish || publishing} data-publish>
            {publishing ? t('agentStudio.versions.publishing') : dirty || latest === 0 ? t('agentStudio.versions.saveAndPublish') : t('agentStudio.versions.publishLatest', { n: latest })}
          </button>
          {!canPublish && !checking && <p className="text-label text-[var(--muted)]">{t('agentStudio.versions.fixFirst')}</p>}
        </div>
      )}
      {loading && (
        <p role="status" className="text-label text-[var(--muted)]">
          {t('agentStudio.versions.loading')}
        </p>
      )}
      {!loading && list.length === 0 && <p className="text-label text-[var(--muted)]">{t('agentStudio.versions.none')}</p>}
      <ol className="space-y-2" aria-label={t('agentStudio.versions.list')} data-version-list>
        {list.map((v) => (
          <li key={v.version} className="rounded-card border border-[var(--border)] bg-raised p-2.5 space-y-1.5" data-version={v.version}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-label font-semibold text-[var(--text)]">v{v.version}</span>
              {v.version === published && <span className="rounded-full bg-[var(--success-soft)] px-2 text-label text-[var(--success)]">{t('agentStudio.versions.published')}</span>}
              {v.version === latest && <span className="rounded-full bg-[var(--surface-3)] px-2 text-label text-[var(--text)]">{t('agentStudio.versions.latest')}</span>}
              {v.version === runVersion && v.version !== published && <span className="rounded-full bg-[var(--info-soft)] px-2 text-label text-[var(--info)]">{t('agentStudio.versions.runs')}</span>}
              <span className="text-label text-[var(--muted)]">{new Date(v.createdAt).toLocaleString()}</span>
            </div>
            <p className="text-label text-[var(--muted)] break-all">
              {v.createdBy ? `${v.createdBy} · ` : ''}
              {v.graphHash.slice(0, 8)}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={ghostBtn} onClick={() => onPick(v.version)} aria-pressed={v.version === runVersion} aria-label={t('agentStudio.versions.runThis', { n: v.version })}>
                {t('agentStudio.versions.runThisShort')}
              </button>
              {!readOnly && v.version !== published && (
                <button type="button" className={ghostBtn} onClick={() => onPublishVersion(v.version)} disabled={publishing} aria-label={t('agentStudio.versions.publishThis', { n: v.version })}>
                  {t('agentStudio.versions.publishThisShort')}
                </button>
              )}
              {!readOnly && (
                <button type="button" className={ghostBtn} onClick={() => onLoad(v.version)} aria-label={t('agentStudio.versions.loadThis', { n: v.version })}>
                  {t('agentStudio.versions.load')}
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}
