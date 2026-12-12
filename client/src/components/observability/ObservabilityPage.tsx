import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { replaceHash } from '../../lib/hashRouter.ts'
import { routeHash } from '../../app/routes.ts'
import type { ObservabilityMeta, ObservabilityTab } from '../../../../shared/observability.ts'
import { pendingBadge, pickObsTab, visibleObsTabs } from '../../lib/observabilityUi.ts'
import ActivityTab from './ActivityTab.tsx'
import AuditTab from './AuditTab.tsx'
import SharesTab from './SharesTab.tsx'
import AgentApprovalsTab from './AgentApprovalsTab.tsx'
import { publishPendingCount } from './usePendingAgentRequests.ts'
import { LoadingRows, StatePanel, getObsJson, primaryBtn, segBtn, segWell } from './parts.tsx'

// Admin Observability page (#/observability[/:tab], item 28): what is happening on the platform, for administrators. It replaces the chat
// column, so it is the page's <main>. METADATA ONLY (D6). The tabs come from GET /api/admin/observability/meta AND the build flag
// (OBSERVABILITY_TAB_SUPPORTED, D66: schedules stays hidden; `globalThis.__AI_PRISM_OBS_TABS__` reveals it for the e2e). A non-admin who
// opens the link gets "admins only" (the server answers 403), and no other request is made.

// The tabs this build has a panel for.
const PANELS: ReadonlySet<ObservabilityTab> = new Set<ObservabilityTab>(['activity', 'shares', 'agentApprovals', 'audit', 'schedules'])

type Meta = { state: 'loading' } | { state: 'ok'; meta: ObservabilityMeta } | { state: 'notAdmin' } | { state: 'error' }

export default function ObservabilityPage({ tab, onTab, onBack }: { tab: string | null; onTab: (tab: ObservabilityTab) => void; onBack: () => void }) {
  const { t } = useI18n()
  const titleId = useId()
  const base = useId()
  const refs = useRef<Partial<Record<ObservabilityTab, HTMLButtonElement | null>>>({})
  const [meta, setMeta] = useState<Meta>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // the pending count: meta's, then the queue's own after each decision (the sidebar hears it too)
  const [pending, setPending] = useState<number | null>(null)
  const onPendingCount = useCallback((n: number) => {
    setPending(n)
    publishPendingCount(n)
  }, [])

  useEffect(() => {
    const ctrl = new AbortController()
    setMeta({ state: 'loading' })
    getObsJson<ObservabilityMeta>('/api/admin/observability/meta', ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return
        if (r.ok && r.body) {
          setMeta({ state: 'ok', meta: r.body })
          setPending(r.body.pendingAgentRequests)
        }
        else setMeta({ state: r.status === 403 ? 'notAdmin' : 'error' })
      })
      .catch((e) => {
        if (e?.name !== 'AbortError') setMeta({ state: 'error' })
      })
    return () => ctrl.abort()
  }, [attempt])

  const visible = meta.state === 'ok' ? visibleObsTabs(meta.meta.tabs).filter((x) => PANELS.has(x)) : []
  const active = pickObsTab(tab, visible)

  // an unknown or hidden tab (#/observability/schedules) lands on the first one, and the URL says so
  useEffect(() => {
    if (meta.state === 'ok' && active && tab !== active) replaceHash(routeHash({ view: 'observability', tab: active }))
  }, [meta.state, active, tab])

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    let next: ObservabilityTab | undefined
    if (step) next = visible[(i + step + visible.length) % visible.length]
    else if (e.key === 'Home') next = visible[0]
    else if (e.key === 'End') next = visible[visible.length - 1]
    if (!next) return
    e.preventDefault()
    onTab(next)
    refs.current[next]?.focus()
  }

  return (
    <main aria-labelledby={titleId} className="flex-1 flex flex-col min-w-0 overflow-hidden">
      <header className="shrink-0 flex items-center gap-2 px-3 md:px-6 h-14 border-b border-[var(--border)] bg-[var(--bg)]/80 backdrop-blur">
        <button
          type="button"
          onClick={onBack}
          className="w-11 h-11 -ml-1 grid place-items-center rounded-control hover:bg-[var(--surface-3)] text-[var(--muted)] hover:text-[var(--text)] transition-colors duration-fast"
          aria-label={t('obs.back')}
          title={t('obs.back')}
        >
          <Icon.ChevronLeft size={20} />
        </button>
        <span className="font-semibold text-body text-[var(--text)]" aria-hidden="true">
          {t('obs.title')}
        </span>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-6xl w-full mx-auto px-4 md:px-6 py-6 flex flex-col gap-5">
          <div>
            <h1 id={titleId} className="text-heading font-bold">
              {t('obs.title')}
            </h1>
            {meta.state !== 'notAdmin' && (
              <>
                <p className="mt-1 text-body text-[var(--muted)] max-w-3xl">{t('obs.subtitle')}</p>
                <p className="mt-1 text-label text-[var(--faint)]">{t('obs.metadataNote')}</p>
              </>
            )}
          </div>

          {meta.state === 'loading' ? (
            <LoadingRows label={t('obs.loadingPage')} />
          ) : meta.state === 'notAdmin' ? (
            <StatePanel icon={Icon.Shield} title={t('obs.notAdmin.title')} hint={t('obs.notAdmin.hint')} />
          ) : meta.state === 'error' ? (
            <StatePanel icon={Icon.AlertTriangle} role="alert" title={t('obs.metaError.title')} hint={t('obs.metaError.hint')}>
              <button type="button" onClick={() => setAttempt((n) => n + 1)} className={primaryBtn}>
                <Icon.Regenerate size={15} /> {t('obs.retry')}
              </button>
            </StatePanel>
          ) : (
            <div>
              <div role="tablist" aria-label={t('obs.tabsLabel')} className={segWell}>
                {visible.map((id, i) => (
                  <button
                    key={id}
                    ref={(el) => {
                      refs.current[id] = el
                    }}
                    type="button"
                    role="tab"
                    id={`${base}-tab-${id}`}
                    aria-selected={active === id}
                    aria-controls={`${base}-panel`}
                    tabIndex={active === id ? 0 : -1}
                    onClick={() => onTab(id)}
                    onKeyDown={(e) => onKey(e, i)}
                    className={segBtn(active === id)}
                  >
                    {t(`obs.tab.${id}`)}
                    {id === 'agentApprovals' && pendingBadge(pending) && (
                      <>
                        <span className="ml-1.5 inline-grid min-w-5 h-5 px-1.5 place-items-center rounded-full bg-[var(--danger)] text-[var(--on-accent)] text-caption font-semibold leading-none" data-obs-pending-badge>
                          {pendingBadge(pending)}
                        </span>
                        <span className="sr-only">{t('obs.pending.suffix')}</span>
                      </>
                    )}
                  </button>
                ))}
              </div>
              {active && (
                <div role="tabpanel" id={`${base}-panel`} aria-labelledby={`${base}-tab-${active}`} className="pt-4">
                  {active === 'activity' ? <ActivityTab /> : active === 'shares' ? <SharesTab /> : active === 'agentApprovals' ? <AgentApprovalsTab onPendingCount={onPendingCount} /> : active === 'audit' ? <AuditTab /> : <StatePanel title={t('obs.tab.schedules')} hint={t('obs.schedules.planned')} />}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </main>
  )
}
