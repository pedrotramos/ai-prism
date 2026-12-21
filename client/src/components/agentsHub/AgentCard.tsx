import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import PinButton from '../PinButton.tsx'
import { SourceBadge } from './SourceBadge.tsx'
import { accessLine } from './agentsHubLogic.ts'
import type { HubAgent } from './agentsHubLogic.ts'

// One agent of the catalog as a card: name, what it does, who it belongs to and the source badge. The whole card opens the drawer.
export default function AgentCard({ agent: a, onOpen }: { agent: HubAgent; onOpen: () => void }) {
  const t = useT()
  const access = accessLine(a)
  return (
    <li className="relative flex">
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={onOpen}
        className="w-full flex flex-col justify-start text-left rounded-card border border-[var(--border)] bg-raised p-4 space-y-2 hover:border-[var(--accent)] hover:shadow-raised transition duration-fast focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
      >
        <span className="flex items-start gap-3">
          <span aria-hidden className="grid place-items-center w-9 h-9 shrink-0 rounded-control bg-accent-soft text-[var(--accent-text)]">
            <Icon.Bot size={18} />
          </span>
          <span className="min-w-0 flex-1 pr-8">
            <span className="block text-body font-semibold text-[var(--text)] truncate">{a.name}</span>
            <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <SourceBadge source={a.source} />
              {a.state !== 'ready' && <span className="inline-flex items-center rounded-badge bg-[var(--warning-soft)] px-2 py-0.5 text-caption font-semibold text-[var(--text)]">{t(`agentsHub.state.${a.state}`)}</span>}
              {a.runsAs === 'app' && <span className="inline-flex items-center rounded-badge bg-[var(--warning-soft)] px-2 py-0.5 text-caption font-semibold text-[var(--text)]">{t('agentsHub.runsAsApp')}</span>}
            </span>
          </span>
        </span>
        {a.description && <span className="block text-label text-[var(--muted)] line-clamp-3">{a.description}</span>}
        <span className="block text-caption text-[var(--muted)]">{t(access.key, access.vars)}</span>
      </button>
      <PinButton kind="agent" id={a.key} title={a.name} className="absolute top-2 right-2" />
    </li>
  )
}
