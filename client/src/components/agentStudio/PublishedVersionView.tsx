import './locale.ts'
import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { ghostBtn, iconBtn, primaryBtn } from '../projects/ui.tsx'
import { outlineGraph } from '../agents/adminSharesLogic.ts'
import { StudioApiError, studioApi } from './studioApi.ts'
import type { OutlineNode } from '../agents/adminSharesLogic.ts'

// What a `user` member of a shared agent can do with it besides running it (design-agents G6): read the published version she runs, read-only, and
// duplicate it into a private agent of her own that she can then change. The routes answer a user only the version she may run.

type State = { status: 'loading' } | { status: 'ready'; version: number; nodes: OutlineNode[] } | { status: 'error'; code: string }

export default function PublishedVersionView({ agentId, name, onClose, onDuplicated }: { agentId: string; name: string; onClose: () => void; onDuplicated: (id: number) => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const uid = useId()
  const [state, setState] = useState<State>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useModalDialog(ref, { onClose, initialFocus: (el) => el.querySelector<HTMLElement>('[data-published-close]') })

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const list = await studioApi.versions(agentId)
        const v = Math.max(0, ...list.versions.map((x) => x.version))
        if (!v) throw new StudioApiError(404, 'not_published')
        const one = await studioApi.version(agentId, v)
        if (live) setState({ status: 'ready', version: one.version, nodes: outlineGraph(one.graph) })
      } catch (e) {
        if (live) setState({ status: 'error', code: e instanceof StudioApiError ? e.code : 'internal_error' })
      }
    })()
    return () => {
      live = false
    }
  }, [agentId])

  const duplicate = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const r = await studioApi.duplicate(agentId)
      onDuplicated(r.id)
    } catch (e) {
      setProblem(e instanceof StudioApiError && e.code === 'agents_limit' ? 'agents_limit' : 'generic')
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={`${uid}-t`} className="w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-card border border-[var(--border)] bg-raised p-5 shadow-modal space-y-4" data-published-view>
        <div className="flex items-start gap-2">
          <h2 id={`${uid}-t`} className="min-w-0 flex-1 text-title font-semibold text-[var(--text)] break-words">
            {t('agentStudio.published.title', { name })}
          </h2>
          <button type="button" data-published-close className={iconBtn} onClick={onClose} aria-label={t('common.close')} title={t('common.close')}>
            <Icon.Close size={18} />
          </button>
        </div>
        <p className="text-label text-[var(--muted)]">{t('agentStudio.published.readOnly')}</p>
        {state.status === 'loading' && (
          <p role="status" className="text-label text-[var(--muted)]">
            {t('agentStudio.share.loading')}
          </p>
        )}
        {state.status === 'error' && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {t('agentStudio.published.error')}
          </p>
        )}
        {state.status === 'ready' && (
          <div className="space-y-1" data-published-outline>
            <p className="text-label font-semibold text-[var(--text)]">{t('agentStudio.published.version', { n: state.version })}</p>
            <ol className="space-y-1.5">
              {state.nodes.map((n) => (
                <li key={n.id} className="text-label text-[var(--text)] break-words">
                  <span className="font-semibold">{n.type}</span>
                  {n.next.length > 0 && <span className="text-[var(--muted)]"> → {n.next.join(', ')}</span>}
                  {n.detail && <span className="block whitespace-pre-wrap text-[var(--muted)]">{n.detail}</span>}
                </li>
              ))}
            </ol>
          </div>
        )}
        {problem && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {t(`agentStudio.published.dup.${problem}`)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={ghostBtn} onClick={onClose}>
            {t('common.close')}
          </button>
          <button type="button" className={primaryBtn} disabled={busy || state.status !== 'ready'} onClick={() => void duplicate()} data-published-duplicate>
            <Icon.Copy size={16} /> {t('agentStudio.published.duplicate')}
          </button>
        </div>
      </div>
    </div>
  )
}
