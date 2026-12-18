import { useEffect, useRef } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { CatalogAgent } from '../../lib/agentCatalog.ts'

// The `@` suggestions above the message box and the chips of the agents already mentioned. The list is the listbox popup of the same WAI-ARIA
// combobox pattern the "/" menu uses (focus stays in the textarea; the composer moves the highlight and points aria-activedescendant at the
// active option). Picking an agent inserts a chip, not text: the turn tells the server which agents were mentioned, and the server offers each
// of them to the model for that turn (and only if the caller can run it).

export const agentOptionId = (listId: string, i: number): string => `${listId}-agent-${i}`

const SOURCE_LABEL: Record<CatalogAgent['source'], string> = { studio: 'composer.agents.source.studio', a2a: 'composer.agents.source.a2a', unity: 'composer.agents.source.unity' }

export function AgentBadge({ source }: { source: CatalogAgent['source'] }) {
  const t = useT()
  return <span className="shrink-0 rounded-control bg-surface-3 px-1.5 py-0.5 text-caption font-medium text-muted">{t(SOURCE_LABEL[source])}</span>
}

interface AgentMentionMenuProps {
  id: string
  items: CatalogAgent[]
  activeIndex: number
  onPick: (agent: CatalogAgent) => void
  onHover: (index: number) => void
}

export function AgentMentionMenu({ id, items, activeIndex, onPick, onHover }: AgentMentionMenuProps) {
  const t = useT()
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])
  return (
    <div
      id={id}
      ref={listRef}
      role="listbox"
      aria-label={t('composer.agents.menu')}
      className="absolute bottom-full left-0 right-0 mb-2 max-h-72 overflow-y-auto rounded-card border border-border bg-raised shadow-overlay p-1 z-dropdown animate-fade-in"
    >
      <div aria-hidden="true" className="px-3 pt-2 pb-1 text-caption font-medium uppercase tracking-wide text-faint">
        {t('composer.agents.group')}
      </div>
      {items.map((a, i) => {
        const active = i === activeIndex
        return (
          <div
            key={a.key}
            id={agentOptionId(id, i)}
            role="option"
            aria-selected={active}
            // keep focus (and the caret) in the textarea
            onMouseDown={(e) => e.preventDefault()}
            onMouseMove={() => !active && onHover(i)}
            onClick={() => onPick(a)}
            className={`flex items-start gap-3 min-h-11 md:min-h-9 px-3 py-2 rounded-control cursor-pointer transition-colors duration-fast ${active ? 'bg-surface-3' : 'hover:bg-surface-3'}`}
          >
            <Icon.Bot size={16} className={`mt-0.5 shrink-0 ${active ? 'text-accent-text' : 'text-muted'}`} />
            <span className="min-w-0 flex-1">
              <span className="block text-body font-medium text-fg truncate">{a.name}</span>
              {a.description && <span className="block text-label text-muted truncate">{a.description}</span>}
            </span>
            <AgentBadge source={a.source} />
            {active && (
              <kbd aria-hidden="true" className="hidden md:inline self-center text-caption text-faint font-sans">
                ↵
              </kbd>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function AgentChips({ agents, onRemove, disabled }: { agents: CatalogAgent[]; onRemove: (key: string) => void; disabled?: boolean }) {
  const t = useT()
  if (!agents.length) return null
  return (
    <ul className="flex flex-wrap gap-1.5 px-3 pt-3" aria-label={t('composer.agents.chips')} data-agent-chips="">
      {agents.map((a) => {
        const label = t('composer.agents.remove', { name: a.name })
        return (
          <li key={a.key} className="inline-flex items-center gap-1.5 text-label rounded-control bg-accent-soft text-accent-text pl-2 pr-0.5 py-0.5 max-w-full">
            <Icon.Bot size={13} className="shrink-0" />
            <span className="max-w-56 truncate">@{a.name}</span>
            <AgentBadge source={a.source} />
            <button
              type="button"
              disabled={disabled}
              onClick={() => onRemove(a.key)}
              aria-label={label}
              title={label}
              className="shrink-0 inline-flex items-center justify-center w-11 h-11 md:w-6 md:h-6 rounded-control hover:bg-raised transition-colors duration-fast disabled:opacity-50"
            >
              <Icon.Close size={12} />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
