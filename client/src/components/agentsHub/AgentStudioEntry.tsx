import { useId } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { ghostBtn } from '../projects/ui.tsx'

// "Create agent" lands here (#/agents/new). The Studio itself is built by a later change; until it ships this page says so instead of
// leaving a button that goes nowhere.
export default function AgentStudioEntry({ onBack, onOpenMenu }: { onBack: () => void; onOpenMenu: () => void }) {
  const t = useT()
  const titleId = useId()
  return (
    <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
      <header className="shrink-0 min-h-14 flex items-center gap-2 px-2 md:px-5 border-b border-[var(--border)]">
        <button type="button" onClick={onOpenMenu} className="md:hidden grid place-items-center min-w-11 min-h-11 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')} title={t('shell.openMenu')}>
          <Icon.Menu size={20} />
        </button>
        <button type="button" onClick={onBack} className={`${ghostBtn} border-transparent bg-transparent`}>
          <Icon.ChevronLeft size={16} /> {t('agentsHub.studio.back')}
        </button>
      </header>
      <div className="w-full max-w-3xl mx-auto px-4 md:px-8 py-6 md:py-8 space-y-4">
        <h1 id={titleId} className="text-heading font-bold text-[var(--text)]">
          {t('agentsHub.studio.title')}
        </h1>
        <div role="status" className="rounded-card border border-dashed border-[var(--border)] px-4 py-8 text-center">
          <p className="text-body font-medium text-[var(--text)]">{t('agentsHub.studio.soon')}</p>
          <p className="mt-1 text-label text-[var(--muted)]">{t('agentsHub.studio.soonHint')}</p>
        </div>
      </div>
    </main>
  )
}
