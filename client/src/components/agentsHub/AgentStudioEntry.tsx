import '../agentStudio/locale.ts'
import { useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import { studioApi } from '../agentStudio/studioApi.ts'
import { classifyApiError } from '../agentStudio/studioLogic.ts'

// "Create agent" (#/agents/new): names the agent, creates it empty, and opens its Studio (#/agents/studio/:id). The Studio itself is a lazy chunk.
export default function AgentStudioEntry({ onBack, onOpenMenu, onCreated }: { onBack: () => void; onOpenMenu: () => void; onCreated: (id: number) => void }) {
  const t = useT()
  const uid = useId()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    setProblem(null)
    try {
      const r = await studioApi.create({ name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) })
      onCreated(r.id)
    } catch (err) {
      const p = classifyApiError(err)
      setProblem(t(p.kind === 'limit' ? 'agentStudio.create.limit' : p.kind === 'disabled' ? 'agentStudio.load.disabled' : 'agentStudio.create.failed'))
      setBusy(false)
      nameRef.current?.focus()
    }
  }

  return (
    <main aria-labelledby={`${uid}-h`} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
      <header className="shrink-0 min-h-14 flex items-center gap-2 px-2 md:px-5 border-b border-[var(--border)]">
        <button type="button" onClick={onOpenMenu} className="md:hidden grid place-items-center min-w-11 min-h-11 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')} title={t('shell.openMenu')}>
          <Icon.Menu size={20} />
        </button>
        <button type="button" onClick={onBack} className={`${ghostBtn} border-transparent bg-transparent`}>
          <Icon.ChevronLeft size={16} /> {t('agentsHub.studio.back')}
        </button>
      </header>
      <form onSubmit={create} className="w-full max-w-xl mx-auto px-4 md:px-8 py-6 md:py-8 space-y-4">
        <h1 id={`${uid}-h`} className="text-heading font-bold text-[var(--text)]">
          {t('agentsHub.studio.title')}
        </h1>
        <p className="text-body text-[var(--muted)]">{t('agentStudio.create.intro')}</p>
        <div className="space-y-1">
          <label htmlFor={`${uid}-n`} className="block text-label font-semibold text-[var(--text)]">
            {t('agentStudio.create.name')}
          </label>
          <input ref={nameRef} id={`${uid}-n`} className={inputCls} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus required />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${uid}-d`} className="block text-label font-semibold text-[var(--text)]">
            {t('agentStudio.create.description')}
          </label>
          <textarea id={`${uid}-d`} rows={3} maxLength={500} className={`${inputCls} py-2 resize-y`} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        {problem && (
          <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]">
            {problem}
          </p>
        )}
        <button type="submit" className={primaryBtn} disabled={!name.trim() || busy}>
          {busy ? t('agentStudio.create.creating') : t('agentStudio.create.submit')}
        </button>
      </form>
    </main>
  )
}
