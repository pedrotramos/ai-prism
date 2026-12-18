import { useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { shareApi } from '../share/shareApi.ts'
import { projectsApi } from './projectsApi.ts'
import type { DataSource, SharePreview } from './projectsApi.ts'
import type { ApiFailure, ChatRow } from './projectsLogic.ts'
import { FailureNotice, ghostBtn, iconBtn, primaryBtn } from './ui.tsx'

/**
 * "Move to project": puts one of the caller's own (non-temporary) chats into a project she belongs to.
 *
 * A chat that used data fetched with her own token (Unity Catalog, Genie, a vector index, an MCP service) is not moved on one
 * click: a second step names that data and what moving does, and asks her to say she understands (D84). The check is the
 * server's (GET /api/shares/preview, and 409 acknowledgment_required on the move itself); this step only shows it.
 */
// the slice of a project row the dialog reads (the sidebar and the page type their rows differently)
interface MoveTarget {
  id: string | number
  name?: string | null
}

interface MoveToProjectDialogProps {
  session: ChatRow
  projects: MoveTarget[]
  onClose: () => void
  onMoved: (project: MoveTarget) => unknown
}

/** The step that asks for the acknowledgment: which project, what the chat holds. */
interface Review {
  project: MoveTarget
  dataSources: DataSource[]
  sharedToolPayloads: SharePreview['sharedToolPayloads']
}

export default function MoveToProjectDialog({ session, projects, onClose, onMoved }: MoveToProjectDialogProps) {
  const t: TFn = useT()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const ackId = useId()
  const [busyId, setBusyId] = useState<string | number | null>(null)
  const [error, setError] = useState<ApiFailure | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [understood, setUnderstood] = useState(false)
  const [liveBlocked, setLiveBlocked] = useState<MoveTarget | null>(null)
  useModalDialog(ref, { onClose })

  // SH8 (arch F2): revoke the live shares of this chat (the owner's own; snapshots stay), then move it again from the top
  const revokeLiveAndMove = async () => {
    const p = liveBlocked
    if (!p) return
    setBusyId(p.id)
    setError(null)
    try {
      const { existingShares = [] } = await shareApi.preview({ kind: 'chat', sessionId: String(session.id) })
      for (const s of existingShares.filter((x) => x.mode === 'live' && !x.revokedAt)) await shareApi.revoke(s.token)
      setLiveBlocked(null)
      await attach(p, false)
    } catch (e) {
      setLiveBlocked(null)
      fail(e, p)
    } finally {
      setBusyId(null)
    }
  }

  // the chat gained governed data between the preview and the move: the server asks again, with the list
  const fail = (e: unknown, p: MoveTarget) => {
    const f = e as ApiFailure & { dataSources?: DataSource[] }
    if (f.code === 'live_shared') {
      // a chat is EITHER in a project OR shared live (F2): offer to end the live shares first
      setLiveBlocked(p)
    } else if (f.code === 'acknowledgment_required' && f.dataSources) {
      setUnderstood(false)
      setReview({ project: p, dataSources: f.dataSources, sharedToolPayloads: review?.sharedToolPayloads ?? 'author_only' })
    } else {
      setError(f)
    }
  }

  const attach = async (p: MoveTarget, acknowledge: boolean) => {
    await projectsApi.attach(p.id, session.id, acknowledge)
    await onMoved(p)
    onClose()
  }

  const move = async (p: MoveTarget) => {
    setBusyId(p.id)
    setError(null)
    try {
      const preview = await projectsApi.preview(session.id)
      if (preview.requiresAcknowledgment) {
        setUnderstood(false)
        setReview({ project: p, dataSources: preview.dataSources, sharedToolPayloads: preview.sharedToolPayloads })
        return
      }
      await attach(p, false)
    } catch (e) {
      fail(e, p)
    } finally {
      setBusyId(null)
    }
  }

  const confirm = async () => {
    if (!review || !understood) return
    setBusyId(review.project.id)
    setError(null)
    try {
      await attach(review.project, true)
    } catch (e) {
      fail(e, review.project)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-md rounded-card bg-[var(--surface)] border border-[var(--border)] p-5 shadow-modal space-y-3">
        <div className="flex items-start gap-2">
          <h2 id={titleId} className="flex-1 text-body font-semibold text-[var(--text)]">
            {t('projects.move.title', { title: session.title })}
          </h2>
          <button type="button" onClick={onClose} className={iconBtn} aria-label={t('common.close')} title={t('common.close')}>
            <Icon.Close size={16} />
          </button>
        </div>
        <FailureNotice error={error} ctx="attach" onDismiss={() => setError(null)} />
        {liveBlocked ? (
          <div className="space-y-3" data-move-live-shared>
            <p role="alert" className="text-body font-semibold text-[var(--text)]">{t('share.live.attachBlocked')}</p>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setLiveBlocked(null)} disabled={busyId != null} className={ghostBtn}>
                {t('projects.move.back')}
              </button>
              <button type="button" onClick={() => void revokeLiveAndMove()} disabled={busyId != null} className={primaryBtn}>
                {t('share.live.revokeAndMove')}
              </button>
            </div>
          </div>
        ) : review ? (
          <div className="space-y-3" data-move-review>
            <p className="text-body font-semibold text-[var(--text)]">{t('projects.move.reviewTitle')}</p>
            <p className="text-label text-[var(--muted)]">{t('projects.move.reviewIntro')}</p>
            <div>
              <p className="text-label font-semibold text-[var(--text)]">{t('projects.move.sources')}</p>
              <ul className="mt-1 max-h-48 overflow-y-auto divide-y divide-[var(--border)] rounded-control border border-[var(--border)] bg-raised">
                {review.dataSources.map((d) => (
                  <li key={`${d.kind}:${d.label}`} className="flex items-baseline gap-2 px-3 py-1.5">
                    <span className="min-w-0 flex-1 truncate text-body text-[var(--text)]" title={d.label}>
                      {d.label}
                    </span>
                    <span className="shrink-0 text-label text-[var(--muted)]">{t(`projects.move.kind.${d.kind}`)}</span>
                  </li>
                ))}
              </ul>
            </div>
            <p className="text-label text-[var(--muted)]">{t(review.sharedToolPayloads === 'all' ? 'projects.move.reviewPayloadsAll' : 'projects.move.reviewPayloadsAuthor')}</p>
            <label htmlFor={ackId} className="flex items-start gap-2 text-body text-[var(--text)]">
              <input id={ackId} type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} disabled={busyId != null} className="mt-1 shrink-0 accent-[var(--accent)]" />
              <span>{t('projects.move.ack')}</span>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => { setReview(null); setError(null) }} disabled={busyId != null} className={ghostBtn}>
                {t('projects.move.back')}
              </button>
              <button type="button" onClick={confirm} disabled={!understood || busyId != null} className={primaryBtn}>
                {t('projects.move.confirm')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="text-label text-[var(--muted)]">{t(busyId != null ? 'projects.move.checking' : 'projects.move.hint')}</p>
            {projects.length === 0 ? (
              <p className="text-body text-[var(--muted)]">{t('projects.move.none')}</p>
            ) : (
              <ul className="space-y-1 max-h-72 overflow-y-auto">
                {projects.map((p) => (
                  <li key={p.id}>
                    <button type="button" disabled={busyId != null} onClick={() => move(p)} className={`${ghostBtn} w-full justify-start`}>
                      <Icon.Folder size={15} className="shrink-0 text-[var(--muted)]" />
                      <span className="truncate">{p.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  )
}
