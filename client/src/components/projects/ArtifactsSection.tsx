import { useState } from 'react'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import ArtifactCard, { KIND_ICON } from '../artifacts/ArtifactCard.tsx'
import { KINDS, failureKey } from '../artifacts/artifactsLogic.ts'
import type { ArtifactKind } from '../artifacts/artifactsLogic.ts'
import { useArtifacts } from '../artifacts/useArtifacts.ts'
import type { ArtifactsPageProps } from '../artifacts/ArtifactsPage.tsx'
import { Section, ghostBtn } from './ui.tsx'

// The project page's "Artifacts": what the project's chats produced, read from GET /api/artifacts?scope=projects&projectId=. The server
// ANDs the project onto the caller's membership, so this list is only ever what the caller may read. Open-only: a member who did not
// create the chat gets a read-only chip, and delete/share stay on the Artifacts page (the card shows neither without handlers).
interface ArtifactsSectionProps {
  projectId: string | number
  email?: string | null
  onOpenArtifact: ArtifactsPageProps['onOpen']
}

const seg = (on: boolean) =>
  `inline-flex items-center gap-1.5 min-h-9 px-3 rounded-control border text-label font-medium transition-colors duration-fast [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 ${
    on ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)]' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]'
  }`

export default function ArtifactsSection({ projectId, email, onOpenArtifact }: ArtifactsSectionProps) {
  const t: TFn = useT()
  const [kind, setKind] = useState<ArtifactKind | null>(null)
  const list = useArtifacts('projects', kind, '', String(projectId))

  return (
    <Section title={t('projects.artifacts.title')} hint={t('projects.artifacts.hint')}>
      <div role="group" aria-label={t('artifacts.kind.label')} className="flex flex-wrap gap-1.5">
        <button type="button" aria-pressed={kind === null} onClick={() => setKind(null)} className={seg(kind === null)}>
          {t('artifacts.kind.all')}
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
      <p role="status" aria-live="polite" className="sr-only">
        {list.loading ? '' : t('artifacts.count', { n: list.items.length })}
      </p>
      {list.loading ? (
        <div role="status" aria-label={t('artifacts.loading')} aria-busy="true" className="grid gap-3 sm:grid-cols-2">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-36 w-full" rounded="rounded-card" />
          ))}
        </div>
      ) : list.error && list.items.length === 0 ? (
        // a failed read is an error with a retry, never the empty state
        <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
          <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" />
          <p className="min-w-0 flex-1 text-body font-semibold text-[var(--text)]">{list.error.status === 0 || list.error.code === 'network' ? t(failureKey(list.error, 'list')) : t('projects.artifacts.error')}</p>
          <button type="button" onClick={() => void list.reload()} className={ghostBtn}>
            {t('artifacts.retry')}
          </button>
        </div>
      ) : list.items.length === 0 ? (
        <p className="text-body text-[var(--muted)]">{kind ? t('projects.artifacts.emptyKind') : t('projects.artifacts.empty')}</p>
      ) : (
        <>
          <ul aria-label={t('projects.artifacts.title')} className="grid gap-3 sm:grid-cols-2">
            {list.items.map((item) => (
              <ArtifactCard key={`${item.kind}:${item.id}`} item={item} email={email ?? undefined} onOpen={onOpenArtifact} hideProject readOnlyLabel={item.readOnly ? t('projects.artifacts.readOnly') : undefined} t={t} />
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
    </Section>
  )
}
