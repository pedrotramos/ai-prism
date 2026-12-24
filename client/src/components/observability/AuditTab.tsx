import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import * as Icon from '../Icons.tsx'
import Pager from '../Pager.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { intlLocale } from '../costs/costsData.ts'
import { AUDIT_PAGE_SIZE, auditActor, auditQuery, shortHash, validActionPrefix, validActorHash } from '../../lib/observabilityUi.ts'
import { LoadingRows, StatePanel, card, control, getObsJson, primaryBtn, secondaryBtn } from './parts.tsx'

// The Audit tab (GET /api/admin/audit): the admin_audit trail, newest first, keyset-paged (50 per page, a Previous/Next pager over a stack of cursors), filtered by an action prefix and an actor hash.
// An actor is a keyed hash; the server labels (`actorLabel`) only a CURRENT admin with an e-mail. Details are metadata (a reason, who);
// they are rendered as text, primitive values only, never as markup.

interface AuditItem {
  id: string
  at: string
  actorHash: string
  actorLabel?: string | null
  action: string
  target: string | null
  details: Record<string, unknown> | null
}
interface AuditPage {
  items: AuditItem[]
  nextCursor: string | null
}
type Load = { state: 'loading' | 'ok' | 'error' | 'notAdmin'; items: AuditItem[]; next: string | null; more: boolean }
// cursors[i] is the cursor that opens page i+1 (page 1 has none); a page is only reachable through the cursor the previous page returned.

const DETAIL_MAX = 200
const cut = (s: string) => (s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX)}…` : s)

/** The details that are safe to show inline: primitives only (reason first), cut to a bounded length. */
function detailEntries(d: AuditItem['details']): Array<[string, string]> {
  if (!d || typeof d !== 'object') return []
  const out: Array<[string, string]> = []
  for (const [k, v] of Object.entries(d)) if (['string', 'number', 'boolean'].includes(typeof v)) out.push([k, cut(String(v))])
  return out.sort(([a], [b]) => (a === 'reason' ? -1 : b === 'reason' ? 1 : 0))
}

export default function AuditTab() {
  const { t, locale } = useI18n()
  const loc = intlLocale(locale)
  const actionId = useId()
  const actorId = useId()
  const [draft, setDraft] = useState({ action: '', actor: '' })
  const [filters, setFilters] = useState({ action: '', actor: '' })
  const [invalid, setInvalid] = useState<'action' | 'actor' | null>(null)
  const [reload, setReload] = useState(0)
  const [load, setLoad] = useState<Load>({ state: 'loading', items: [], next: null, more: false })
  const [page, setPage] = useState(1)
  const cursors = useRef<Array<string | null>>([null])
  const ctrlRef = useRef<AbortController | null>(null)

  const fetchPage = useCallback((cursor: string | null, pageNo: number) => {
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    getObsJson<AuditPage>(`/api/admin/audit?${auditQuery({ ...filters, cursor, limit: AUDIT_PAGE_SIZE })}`, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return
        if (r.ok && r.body) {
          cursors.current[pageNo] = r.body.nextCursor ?? null
          setPage(pageNo)
          setLoad({ state: 'ok', items: r.body.items ?? [], next: r.body.nextCursor ?? null, more: false })
        } else setLoad((l) => (cursor ? { ...l, state: 'error', more: false } : { state: r.status === 403 ? 'notAdmin' : 'error', items: [], next: null, more: false }))
      })
      .catch((e) => {
        if (e?.name !== 'AbortError') setLoad((l) => ({ ...l, state: 'error', more: false }))
      })
  }, [filters])

  useEffect(() => {
    setLoad({ state: 'loading', items: [], next: null, more: false })
    cursors.current = [null]
    setPage(1)
    fetchPage(null, 1)
    return () => ctrlRef.current?.abort()
  }, [fetchPage, reload])

  const apply = (e: FormEvent) => {
    e.preventDefault()
    const action = draft.action.trim()
    const actor = draft.actor.trim()
    if (!validActionPrefix(action)) return setInvalid('action')
    if (!validActorHash(actor)) return setInvalid('actor')
    setInvalid(null)
    // the same filters again is a reload: the form is also how an admin refreshes the list
    if (action === filters.action && actor === filters.actor) setReload((n) => n + 1)
    else setFilters({ action, actor })
  }
  const clear = () => {
    setDraft({ action: '', actor: '' })
    setInvalid(null)
    setFilters({ action: '', actor: '' })
  }
  const when = (iso: string) => new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(iso))

  return (
    <div className="flex flex-col gap-4">
      <p className="text-label text-[var(--muted)] max-w-3xl">{t('obs.audit.hint')}</p>

      <form onSubmit={apply} className="flex flex-wrap items-end gap-3" noValidate>
        <div className="flex flex-col gap-1">
          <label htmlFor={actionId} className="text-caption text-[var(--muted)]">{t('obs.audit.action')}</label>
          <input id={actionId} value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value })} aria-invalid={invalid === 'action' || undefined} placeholder="share." maxLength={64} className={`${control} w-52`} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={actorId} className="text-caption text-[var(--muted)]">{t('obs.audit.actor')}</label>
          <input id={actorId} value={draft.actor} onChange={(e) => setDraft({ ...draft, actor: e.target.value })} aria-invalid={invalid === 'actor' || undefined} placeholder="h2:…" maxLength={80} className={`${control} w-64`} />
        </div>
        <button type="submit" className={primaryBtn}>{t('obs.audit.apply')}</button>
        {(filters.action || filters.actor || draft.action || draft.actor) && (
          <button type="button" onClick={clear} className={secondaryBtn}>{t('obs.audit.clear')}</button>
        )}
        {invalid && (
          <p role="status" className="basis-full text-label text-[var(--danger)]">
            {t(invalid === 'action' ? 'obs.audit.invalidAction' : 'obs.audit.invalidActor')}
          </p>
        )}
      </form>

      {load.state === 'loading' ? (
        <LoadingRows label={t('obs.audit.loading')} />
      ) : load.state === 'notAdmin' ? (
        <StatePanel icon={Icon.Shield} title={t('obs.notAdmin.title')} hint={t('obs.notAdmin.hint')} />
      ) : load.state === 'error' && load.items.length === 0 ? (
        <StatePanel icon={Icon.AlertTriangle} role="alert" title={t('obs.error.title')} hint={t('obs.error.hint')}>
          <button type="button" onClick={() => setReload((n) => n + 1)} className={primaryBtn}>
            <Icon.Regenerate size={15} /> {t('obs.retry')}
          </button>
        </StatePanel>
      ) : load.items.length === 0 ? (
        <StatePanel title={t('obs.audit.empty')} hint={t('obs.audit.hint')} />
      ) : (
        <>
          <div role="region" tabIndex={0} aria-label={t('obs.audit.title')} className={`overflow-x-auto ${card}`}>
            <table aria-label={t('obs.audit.title')} className="w-full text-body">
              <thead className="text-label text-[var(--muted)] border-b border-[var(--border)]">
                <tr>
                  {['at', 'actor', 'action', 'target', 'details'].map((c) => (
                    <th key={c} scope="col" className="px-3 py-2 text-left font-semibold whitespace-nowrap">{t(`obs.audit.col.${c}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-soft)]">
                {load.items.map((it) => {
                  const actor = auditActor(it)
                  const details = detailEntries(it.details)
                  return (
                    <tr key={it.id} className="align-top">
                      <td className="px-3 py-2 whitespace-nowrap text-[var(--muted)] tabular-nums">{when(it.at)}</td>
                      <td className="px-3 py-2 break-all">
                        <span title={actor.hash} className={actor.labelled ? '' : 'font-mono text-label'}>{actor.text}</span>
                      </td>
                      <td className="px-3 py-2 font-mono text-label whitespace-nowrap">{it.action}</td>
                      <td className="px-3 py-2 font-mono text-label break-all" title={it.target ?? undefined}>{it.target ? shortHash(it.target) : '—'}</td>
                      <td className="px-3 py-2 text-label text-[var(--muted)] break-words max-w-xs">
                        {details.length === 0
                          ? '—'
                          : details.map(([k, v]) => (
                              <span key={k} className="block">
                                {k === 'reason' ? t('obs.audit.reason', { reason: v }) : `${k}: ${v}`}
                              </span>
                            ))}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {load.state === 'error' && (
            <p role="alert" className="text-label text-[var(--danger)]">{t('obs.error.title')}</p>
          )}
          <Pager
            page={page}
            hasNext={!!load.next}
            busy={load.more}
            testId="audit-pager"
            onPage={(p) => {
              const cursor = cursors.current[p - 1] ?? null
              if (p > 1 && cursor === null) return
              setLoad((l) => ({ ...l, more: true }))
              fetchPage(cursor, p)
            }}
          />
        </>
      )}
    </div>
  )
}
