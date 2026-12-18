import { Suspense, lazy, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { ghostBtn, iconBtn, primaryBtn } from '../projects/ui.tsx'
import { SourceBadge } from './SourceBadge.tsx'
import { accessLine } from './agentsHubLogic.ts'
import type { HubAgent } from './agentsHubLogic.ts'

// the read-only published version of a shared agent loads with the Studio's chunk (and its strings), not with the main bundle
const PublishedVersionView = lazy(() => import('../agentStudio/PublishedVersionView.tsx'))

// The detail drawer of one agent: what it does, where it comes from, who it belongs to and its state, with the one action every agent has,
// "Use in chat". A modal: focus moves in, Tab wraps, Escape closes, focus goes back to the card that opened it.

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2 border-b border-[var(--border)] last:border-b-0">
      <dt className="text-label text-[var(--muted)]">{label}</dt>
      <dd className="min-w-0 text-label text-[var(--text)] text-right break-words">{children}</dd>
    </div>
  )
}

export default function AgentDrawer({ agent: a, onClose, onUse, onEdit, onDuplicated }: { agent: HubAgent; onClose: () => void; onUse: () => void; onEdit?: () => void; onDuplicated?: (id: number) => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(ref, { onClose, initialFocus: (el) => el.querySelector<HTMLElement>('[data-drawer-close]') })
  const access = accessLine(a)
  const [viewing, setViewing] = useState(false)
  const studioId = a.source === 'studio' ? /^studio:(\d+)$/.exec(a.key)?.[1] : undefined
  const usable = a.state === 'ready'
  return (
    <div className="fixed inset-0 z-drawer flex justify-end bg-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className="h-full w-full sm:max-w-md flex flex-col bg-raised border-l border-[var(--border)] shadow-overlay animate-slide-in-right">
        <header className="shrink-0 flex items-start gap-3 px-5 py-4 border-b border-[var(--border)]">
          <span aria-hidden className="grid place-items-center w-9 h-9 shrink-0 rounded-control bg-accent-soft text-[var(--accent-text)]">
            <Icon.Bot size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-body font-semibold text-[var(--text)] break-words">
              {a.name}
            </h2>
            <span className="mt-0.5 inline-flex">
              <SourceBadge source={a.source} />
            </span>
          </div>
          <button type="button" data-drawer-close onClick={onClose} className={iconBtn} aria-label={t('common.close')} title={t('common.close')}>
            <Icon.Close size={16} />
          </button>
        </header>
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5">
          {a.description ? <p className="text-body text-[var(--text)] break-words">{a.description}</p> : <p className="text-label text-[var(--muted)]">{t('agentsHub.drawer.noDescription')}</p>}
          <dl>
            <Row label={t('agentsHub.drawer.source')}>{t(`agentsHub.source.${a.source}`)}</Row>
            <Row label={t('agentsHub.drawer.access')}>{t(access.key, access.vars)}</Row>
            <Row label={t('agentsHub.drawer.state')}>{t(`agentsHub.state.${a.state}`)}</Row>
            {typeof a.publishedVersion === 'number' && <Row label={t('agentsHub.drawer.version')}>{t('agentsHub.drawer.versionValue', { n: a.publishedVersion })}</Row>}
            {a.runsAs === 'app' && <Row label={t('agentsHub.drawer.runsAs')}>{t('agentsHub.runsAsApp')}</Row>}
          </dl>
          <p className="text-label text-[var(--muted)]">{t('agentsHub.drawer.callHint')}</p>
        </div>
        <footer className="shrink-0 px-5 py-4 border-t border-[var(--border)] space-y-2">
          <button type="button" className={`${primaryBtn} w-full`} onClick={onUse} disabled={!usable}>
            <Icon.Send size={16} /> {t('agentsHub.useInChat')}
          </button>
          {a.source === 'studio' && (a.access === 'owner' || a.access === 'editor') && onEdit && (
            <button type="button" className={`${ghostBtn} w-full`} onClick={onEdit} data-edit-agent>
              <Icon.Pencil size={16} /> {t('agentsHub.studio.edit')}
            </button>
          )}
          {a.source === 'studio' && a.access === 'user' && studioId && onDuplicated && (
            <button type="button" className={`${ghostBtn} w-full`} onClick={() => setViewing(true)} data-view-published>
              <Icon.Eye size={16} /> {t('agentsHub.studio.viewPublished')}
            </button>
          )}
          {!usable && <p className="text-label text-[var(--muted)]">{t('agentsHub.notUsable')}</p>}
        </footer>
      </div>
      {viewing && studioId && onDuplicated && (
        <Suspense fallback={null}>
          <PublishedVersionView agentId={studioId} name={a.name} onClose={() => setViewing(false)} onDuplicated={onDuplicated} />
        </Suspense>
      )}
    </div>
  )
}
