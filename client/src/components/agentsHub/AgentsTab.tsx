import { useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import AgentCard from './AgentCard.tsx'
import AgentDrawer from './AgentDrawer.tsx'
import { useAgentHub } from './useAgentHub.ts'
import { usePins } from '../../hooks/usePins.ts'
import { pinnedFirst } from '../../lib/pins.ts'
import { HUB_FILTERS, countByFilter, emptyKind, failedSource, filterHubAgents } from './agentsHubLogic.ts'
import type { HubAgent, HubFilter } from './agentsHubLogic.ts'
import type { CatalogAgent } from '../../lib/agentCatalog.ts'

// The Agents tab (#/agents): every agent the caller can run, from every source, in one list. The source badge is the only thing that tells
// them apart; "Create agent" opens the Studio; "Use in chat" opens a new chat with the agent's `@` chip already in the composer.

interface Props {
  onBack: () => void
  onOpenMenu: () => void
  onCreate: () => void
  onEdit: (agent: CatalogAgent) => void
  /** opens the Studio of an agent by id (the copy a `user` member just made) */
  onOpenStudio?: (id: number) => void
  onUseInChat: (agent: CatalogAgent) => void
}

function Notice({ title, hint, children, tone = 'plain' }: { title: string; hint?: string; children?: ReactNode; tone?: 'plain' | 'error' }) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={`rounded-card border px-4 py-8 text-center ${tone === 'error' ? 'border-[var(--border)] bg-[var(--danger-soft)]' : 'border-dashed border-[var(--border)]'}`}>
      <p className="text-body font-medium text-[var(--text)]">{title}</p>
      {hint && <p className="mt-1 text-label text-[var(--muted)]">{hint}</p>}
      {children && <div className="mt-3 flex justify-center">{children}</div>}
    </div>
  )
}

export default function AgentsTab({ onBack, onOpenMenu, onCreate, onEdit, onOpenStudio, onUseInChat }: Props) {
  const { t } = useI18n()
  const titleId = useId()
  const { state, reload } = useAgentHub()
  const [filter, setFilter] = useState<HubFilter>('all')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<HubAgent | null>(null)

  const ready = state.status === 'ready' ? state : null
  const agents = useMemo(() => ready?.agents ?? [], [ready])
  const sources = useMemo(() => ready?.sources ?? [], [ready])
  const counts = useMemo(() => countByFilter(agents), [agents])
  const { pins } = usePins()
  // F1: pinned agents sort first (most recently pinned first), inside whatever the filter and the search leave
  const visible = useMemo(() => pinnedFirst(filterHubAgents(agents, filter, query), 'agent', (a) => a.key, pins), [agents, filter, query, pins])
  const empty = ready ? emptyKind({ total: agents.length, shown: visible.length, filter, query, sources }) : null
  const failed = failedSource(sources, filter)

  return (
    <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
      <header className="shrink-0 min-h-14 flex items-center gap-2 px-2 md:px-5 border-b border-[var(--border)]">
        <button type="button" onClick={onOpenMenu} className="md:hidden grid place-items-center min-w-11 min-h-11 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')} title={t('shell.openMenu')}>
          <Icon.Menu size={20} />
        </button>
        <button type="button" onClick={onBack} className={`${ghostBtn} border-transparent bg-transparent`}>
          <Icon.ChevronLeft size={16} /> {t('agentsHub.back')}
        </button>
      </header>
      <div className="w-full max-w-5xl mx-auto px-4 md:px-8 py-6 md:py-8 space-y-5">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <h1 id={titleId} className="text-heading font-bold text-[var(--text)]">
              {t('agentsHub.title')}
            </h1>
            <p className="text-body text-[var(--muted)]">{t('agentsHub.intro')}</p>
          </div>
          {state.status !== 'disabled' && (
            <button type="button" className={`${primaryBtn} shrink-0`} onClick={onCreate}>
              <Icon.Plus size={16} /> {t('agentsHub.create')}
            </button>
          )}
        </div>

        {state.status === 'loading' && (
          <p role="status" className="text-body text-[var(--muted)]">
            {t('agentsHub.loading')}
          </p>
        )}
        {state.status === 'error' && (
          <Notice tone="error" title={t('agentsHub.error')} hint={t('agentsHub.errorHint')}>
            <button type="button" onClick={reload} className={ghostBtn}>
              {t('agentsHub.retry')}
            </button>
          </Notice>
        )}
        {state.status === 'disabled' && <Notice title={t('agentsHub.disabled')} hint={t('agentsHub.disabledHint')} />}

        {ready && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-56 flex-1 sm:max-w-sm">
                <Icon.Search size={15} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
                <input type="search" aria-label={t('agentsHub.search.label')} placeholder={t('agentsHub.search.placeholder')} value={query} onChange={(e) => setQuery(e.target.value)} className={`${inputCls} pl-9`} />
              </div>
              <div role="group" aria-label={t('agentsHub.filter.label')} className="flex flex-wrap gap-1.5">
                {HUB_FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={filter === f}
                    onClick={() => setFilter(f)}
                    className={`inline-flex items-center gap-1.5 min-h-9 px-3 rounded-pill border text-label font-medium transition-colors duration-fast [@media(hover:none)]:min-h-11 focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
                      filter === f ? 'border-transparent bg-action text-on-action' : 'border-[var(--border)] bg-raised text-[var(--text)] hover:bg-[var(--surface-2)]'
                    }`}
                  >
                    {t(`agentsHub.filter.${f}`)}
                    <span className={filter === f ? '' : 'text-[var(--muted)]'}>{counts[f]}</span>
                  </button>
                ))}
              </div>
            </div>
            {failed && (
              <p role="status" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--warning-soft)] px-3 py-2 text-label text-[var(--text)]">
                <Icon.AlertTriangle size={16} aria-hidden className="shrink-0 mt-0.5 text-[var(--warning)]" />
                {t(`agentsHub.sourceFailed.${failed.error ?? 'unavailable'}`, { source: t(`agentsHub.source.${failed.source}`) })}
              </p>
            )}
            {empty === 'none' && <Notice title={t('agentsHub.empty.none')} hint={t('agentsHub.empty.noneHint')} />}
            {empty === 'filter' && <Notice title={t('agentsHub.empty.filter')} hint={t('agentsHub.empty.filterHint')} />}
            {empty === 'search' && <Notice title={t('agentsHub.empty.search')} hint={t('agentsHub.empty.searchHint')} />}
            {(empty === 'source' || empty === 'source_failed') && <Notice title={t(`agentsHub.empty.${filter}`)} hint={t(`agentsHub.empty.${filter}Hint`)} />}
            {visible.length > 0 && (
              <ul aria-label={t('agentsHub.list.label')} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {visible.map((a) => (
                  <AgentCard key={a.key} agent={a} onOpen={() => setOpen(a)} />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {open && (
        <AgentDrawer
          agent={open}
          onClose={() => setOpen(null)}
          onDuplicated={onOpenStudio ? (id) => {
            setOpen(null)
            onOpenStudio(id)
          } : undefined}
          onEdit={() => {
            const agent = open
            setOpen(null)
            onEdit(agent)
          }}
          onUse={() => {
            const agent = open
            setOpen(null)
            onUseInChat(agent)
          }}
        />
      )}
    </main>
  )
}
