import { createElement, useCallback, useEffect, useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { dangerBtn, ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import { AdminSharesError, adminSharesApi } from './adminSharesApi.ts'
import type { ShareRequestDetail, ShareRequestItem } from './adminSharesApi.ts'
import { adminShareErrorKey, connectorLabel, approvalReason, decisionReason, outlineGraph } from './adminSharesLogic.ts'

// Settings → Admin → Agents: the queue of Studio agents that an owner wants to share with the whole workspace or account (agents-t8, design-agents §6.2).
// What an administrator approves is exactly the version on screen: Approve sends the hash of the version the server returned for it (`expectedHash`),
// so a version swapped meanwhile is refused (409 hash_mismatch) instead of being approved unseen. The admin reads a DEFINITION (D6): the connectors it can
// send to and the graph, read-only. Nothing here runs the agent or opens a chat with it. Every name and note comes from another person: text only.

// the heading level follows where the panel is mounted (h1 of the page, then this title one level down)
const Hn = ({ n, ...rest }: { n: number } & React.HTMLAttributes<HTMLHeadingElement>) => createElement(`h${Math.min(6, n)}`, rest)
const errCode = (e: unknown) => (e instanceof AdminSharesError ? e.code : 'internal_error')

export default function AdminAgentSharesPanel({ open = true, onPendingCount, level = 3 }: { open?: boolean; onPendingCount?: (n: number) => void; level?: 2 | 3 }) {
  const { t } = useI18n()
  const titleId = useId()
  const [pending, setPending] = useState<ShareRequestItem[]>([])
  const [approved, setApproved] = useState<ShareRequestItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [p, a] = await Promise.all([adminSharesApi.list('pending'), adminSharesApi.list('approved')])
      setPending(p.requests)
      setApproved(a.requests)
      onPendingCount?.(p.requests.length)
      setError(null)
    } catch (e) {
      setError(errCode(e))
    } finally {
      setLoading(false)
    }
  }, [onPendingCount])
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const empty = !loading && !error && pending.length === 0 && approved.length === 0
  return (
    <section aria-labelledby={titleId} className="space-y-3" data-admin-agent-shares>
      <div>
        <Hn n={level} id={titleId} className="text-title font-semibold text-[var(--text)]">
          {t('agents.shares.title')}
        </Hn>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('agents.shares.intro')}</p>
      </div>
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
          <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" aria-hidden />
          <p className="min-w-0 flex-1 text-body text-[var(--text)]">{t(adminShareErrorKey(error))}</p>
          {error !== 'agents_disabled' && (
            <button type="button" className={ghostBtn} onClick={() => void load()}>
              {t('agents.retry')}
            </button>
          )}
        </div>
      )}
      {loading && pending.length === 0 && approved.length === 0 ? (
        <div role="status" aria-label={t('agents.shares.loading')} aria-busy="true">
          <Skeleton className="h-24 w-full" rounded="rounded-card" />
        </div>
      ) : (
        <>
          {empty && <p className="text-body text-[var(--muted)]">{t('agents.shares.empty')}</p>}
          {pending.length > 0 && <Hn n={level + 1} className="text-label font-semibold text-[var(--text)]">{t('agents.shares.pending', { n: pending.length })}</Hn>}
          {pending.map((r) => (
            <RequestCard key={`p${r.id}`} level={level + 2} item={r} mode="pending" onDone={() => void load()} />
          ))}
          {approved.length > 0 && <Hn n={level + 1} className="text-label font-semibold text-[var(--text)] pt-2">{t('agents.shares.approved', { n: approved.length })}</Hn>}
          {approved.map((r) => (
            <RequestCard key={`a${r.id}`} level={level + 2} item={r} mode="approved" onDone={() => void load()} />
          ))}
        </>
      )}
    </section>
  )
}

function RequestCard({ item, mode, onDone, level }: { item: ShareRequestItem; mode: 'pending' | 'approved'; onDone: () => void; level: number }) {
  const { t } = useI18n()
  const uid = useId()
  const [detail, setDetail] = useState<ShareRequestDetail | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ownRequest, setOwnRequest] = useState(false)

  const review = async () => {
    setReviewing(true)
    setLoadingDetail(true)
    setError(null)
    try {
      setDetail(await adminSharesApi.detail(item.id))
    } catch (e) {
      setError(errCode(e))
    } finally {
      setLoadingDetail(false)
    }
  }
  const decide = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onDone()
    } catch (e) {
      const c = errCode(e)
      setError(c)
      if (c === 'own_request') setOwnRequest(true)
      if (c === 'hash_mismatch' || c === 'not_found') {
        // the version on screen is not the request's any more: drop it, so the next Approve is for a definition the admin has read again
        setDetail(null)
        setReviewing(false)
        onDone()
      }
    } finally {
      setBusy(false)
    }
  }
  const withReason = (fn: (r: string) => Promise<unknown>) => {
    const v = decisionReason(reason)
    if (!v.ok) return setReasonError(v.error)
    setReasonError(null)
    void decide(() => fn(v.reason))
  }
  const approve = (hash: string) => {
    const v = approvalReason(reason)
    if (!v.ok) return setReasonError(v.error)
    setReasonError(null)
    void decide(() => adminSharesApi.approve(item.id, hash, v.reason))
  }
  const outline = detail ? outlineGraph(detail.graph) : []
  const connectors = (detail ?? item).connectors

  return (
    <article aria-labelledby={`${uid}-h`} className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3" data-share-request-card data-request-id={item.id}>
      <div className="flex flex-wrap items-center gap-2">
        <Hn n={level} id={`${uid}-h`} className="min-w-0 flex-1 text-body font-semibold text-[var(--text)] break-words">
          {item.agentName}
        </Hn>
        <span className="inline-flex rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(`agents.shares.scope.${item.scope === 'account' ? 'account' : 'workspace'}`)}</span>
        <span className="inline-flex rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t('agents.shares.version', { n: item.version })}</span>
      </div>
      <p className="text-label text-[var(--muted)] break-words">{t('agents.shares.owner', { owner: item.ownerLabel })}</p>
      {item.note && <p className="text-body text-[var(--text)] whitespace-pre-wrap break-words">{item.note}</p>}

      <div>
        <p className="text-caption font-semibold uppercase tracking-wide text-[var(--muted)]">{t('agents.shares.connectors')}</p>
        {connectors.length === 0 ? (
          <p className="text-label text-[var(--muted)]">{t('agents.shares.noConnectors')}</p>
        ) : (
          <ul className="space-y-0.5" data-share-connectors>
            {connectors.map((c, i) => {
              const l = connectorLabel(c)
              return (
                <li key={i} className="text-label text-[var(--text)] break-words">
                  {t('agents.shares.connector', { kind: l.kind, target: l.target ?? t('agents.shares.noTarget') })}
                  {c.sends && <span className="ml-1 text-[var(--danger)]">{t('agents.shares.sends')}</span>}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {!reviewing ? (
        <button type="button" className={ghostBtn} onClick={() => void review()} data-share-review>
          <Icon.Eye size={16} /> {t('agents.shares.review')}
        </button>
      ) : loadingDetail ? (
        <div role="status" aria-busy="true" aria-label={t('agents.shares.loading')}>
          <Skeleton className="h-16 w-full" rounded="rounded-control" />
        </div>
      ) : detail ? (
        <div className="rounded-control bg-[var(--surface-2)] px-3 py-2 space-y-1" data-share-definition>
          <p className="text-label font-semibold text-[var(--text)]">{t('agents.shares.definition')}</p>
          <ol className="space-y-1.5">
            {outline.map((n) => (
              <li key={n.id} className="text-label text-[var(--text)] break-words">
                <span className="font-semibold">{n.type}</span> <span className="text-[var(--muted)]">({n.id})</span>
                {n.next.length > 0 && <span className="text-[var(--muted)]"> → {n.next.join(', ')}</span>}
                {n.detail && <span className="block whitespace-pre-wrap text-[var(--muted)]">{n.detail}</span>}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {error && (
        <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]" data-share-decision-error={error}>
          {t(adminShareErrorKey(error))}
        </p>
      )}

      {(mode === 'approved' || detail) && (
        <div className="space-y-2 border-t border-[var(--border-soft)] pt-3">
          <label htmlFor={`${uid}-r`} className="block text-label font-semibold text-[var(--text)]">
            {t(mode === 'approved' ? 'agents.shares.revokeReason' : 'agents.shares.reason')}
          </label>
          <textarea id={`${uid}-r`} rows={2} maxLength={500} className={`${inputCls} py-2 resize-y`} value={reason} aria-invalid={reasonError ? true : undefined} aria-describedby={reasonError ? `${uid}-re` : undefined} onChange={(e) => setReason(e.target.value)} />
          {reasonError && (
            <p id={`${uid}-re`} role="alert" className="text-label text-[var(--danger)]">
              {t(`agents.shares.reasonError.${reasonError}`)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {mode === 'pending' && detail && (
              <button type="button" className={primaryBtn} disabled={busy || ownRequest} onClick={() => approve(detail.versionHash)} data-share-approve>
                <Icon.Check size={16} /> {t('agents.shares.approve')}
              </button>
            )}
            {mode === 'pending' ? (
              <button type="button" className={dangerBtn} disabled={busy} onClick={() => withReason((r) => adminSharesApi.reject(item.id, r))} data-share-reject>
                {t('agents.shares.reject')}
              </button>
            ) : (
              <button type="button" className={dangerBtn} disabled={busy} onClick={() => withReason((r) => adminSharesApi.revoke(item.id, r))} data-share-revoke>
                {t('agents.shares.revoke')}
              </button>
            )}
          </div>
          {ownRequest && <p className="text-label text-[var(--muted)]">{t('agents.shares.ownHint')}</p>}
        </div>
      )}
    </article>
  )
}
