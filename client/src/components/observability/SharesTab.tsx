import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { intlLocale } from '../costs/costsData.ts'
import { SHARE_STATUS_FILTERS, recipientChips, shareAccessKeys, versionsLabel } from '../../lib/observabilityUi.ts'
import { ShareApiError, shareApi } from '../share/shareApi.ts'
import type { AdminShareRow } from '../share/shareApi.ts'
import RevokeDialog from './RevokeDialog.tsx'
import { LoadingRows, StatePanel, card, control, primaryBtn, secondaryBtn } from './parts.tsx'

// The Shares tab (item 28, O4): every share on the platform as METADATA (owner, recipients, item, versions, access, expiry, dates, status,
// last view), filtered by status and owner, keyset-paged, with a revoke that needs a reason. No title, token, snapshot or content is
// requested or shown (D6): the server's definer functions do not return them.

type Load = { state: 'loading' | 'ok' | 'error' | 'notAdmin'; items: AdminShareRow[]; next: string | null; more: boolean }
const OWNER_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export default function SharesTab() {
  const { t, locale } = useI18n()
  const loc = intlLocale(locale)
  const statusId = useId()
  const ownerId = useId()
  const [status, setStatus] = useState<(typeof SHARE_STATUS_FILTERS)[number]>('active')
  const [ownerDraft, setOwnerDraft] = useState('')
  const [owner, setOwner] = useState('')
  const [invalidOwner, setInvalidOwner] = useState(false)
  const [reload, setReload] = useState(0)
  const [load, setLoad] = useState<Load>({ state: 'loading', items: [], next: null, more: false })
  const [asking, setAsking] = useState<AdminShareRow | null>(null)
  const ctrlRef = useRef<AbortController | null>(null)

  const fetchPage = useCallback(
    (cursor: string | null) => {
      ctrlRef.current?.abort()
      const ctrl = new AbortController()
      ctrlRef.current = ctrl
      shareApi.adminList({ status, owner, cursor }, ctrl.signal).then(
        (page) => {
          if (ctrl.signal.aborted) return
          setLoad((l) => ({ state: 'ok', items: cursor ? [...l.items, ...page.items] : page.items, next: page.nextCursor, more: false }))
        },
        (e) => {
          if (ctrl.signal.aborted) return
          const forbidden = e instanceof ShareApiError && e.status === 403
          setLoad((l) => (cursor ? { ...l, state: 'error', more: false } : { state: forbidden ? 'notAdmin' : 'error', items: [], next: null, more: false }))
        }
      )
    },
    [status, owner]
  )

  useEffect(() => {
    setLoad({ state: 'loading', items: [], next: null, more: false })
    fetchPage(null)
    return () => ctrlRef.current?.abort()
  }, [fetchPage, reload])

  const apply = (e: FormEvent) => {
    e.preventDefault()
    const o = ownerDraft.trim().toLowerCase()
    if (o && !OWNER_RE.test(o)) return setInvalidOwner(true)
    setInvalidOwner(false)
    if (o === owner) setReload((n) => n + 1)
    else setOwner(o)
  }
  const clear = () => {
    setOwnerDraft('')
    setInvalidOwner(false)
    setOwner('')
  }

  const day = (iso: string) => new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(iso))
  const what = (r: AdminShareRow) => t(`obs.shares.what.${r.kind === 'chat' ? 'chat' : (r.artifactKind ?? 'document')}`)
  // the row refreshes in place: the revoke made it "revoked", and it keeps its place in the list until the next load
  const onRevoked = (id: string) => {
    setLoad((l) => ({ ...l, items: l.items.map((r) => (r.id === id ? { ...r, status: 'revoked', revokedAt: new Date().toISOString() } : r)) }))
    setAsking(null)
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-label text-[var(--muted)] max-w-3xl">{t('obs.shares.hint')}</p>

      <form onSubmit={apply} role="search" aria-label={t('obs.shares.filters')} className="flex flex-wrap items-end gap-3" noValidate>
        <div className="flex flex-col gap-1">
          <label htmlFor={statusId} className="text-caption text-[var(--muted)]">{t('obs.shares.filter.status')}</label>
          <select id={statusId} value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className={`${control} w-40`}>
            {SHARE_STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>{t(`obs.shares.status.${s}`)}</option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ownerId} className="text-caption text-[var(--muted)]">{t('obs.shares.filter.owner')}</label>
          <input id={ownerId} type="text" inputMode="email" autoComplete="off" value={ownerDraft} onChange={(e) => setOwnerDraft(e.target.value)} aria-invalid={invalidOwner || undefined} placeholder={t('obs.shares.filter.ownerPlaceholder')} maxLength={256} className={`${control} w-72 max-w-full`} />
        </div>
        <button type="submit" className={primaryBtn}>{t('obs.shares.filter.apply')}</button>
        {(owner || ownerDraft) && (
          <button type="button" onClick={clear} className={secondaryBtn}>{t('obs.shares.filter.clear')}</button>
        )}
        {invalidOwner && <p role="status" className="basis-full text-label text-[var(--danger)]">{t('obs.shares.filter.invalidOwner')}</p>}
      </form>

      {load.state === 'loading' ? (
        <LoadingRows label={t('obs.shares.loading')} />
      ) : load.state === 'notAdmin' ? (
        <StatePanel icon={Icon.Shield} title={t('obs.notAdmin.title')} hint={t('obs.notAdmin.hint')} />
      ) : load.state === 'error' && load.items.length === 0 ? (
        <StatePanel icon={Icon.AlertTriangle} role="alert" title={t('obs.error.title')} hint={t('obs.error.hint')}>
          <button type="button" onClick={() => setReload((n) => n + 1)} className={primaryBtn}>
            <Icon.Regenerate size={15} /> {t('obs.retry')}
          </button>
        </StatePanel>
      ) : load.items.length === 0 ? (
        <StatePanel title={t('obs.shares.empty')} hint={t('obs.shares.hint')} />
      ) : (
        <>
          <div role="region" tabIndex={0} aria-label={t('obs.shares.title')} className={`relative overflow-x-auto ${card}`}>
            <table aria-label={t('obs.shares.title')} className="w-full min-w-[60rem] text-body">
              <thead className="text-label text-[var(--muted)] border-b border-[var(--border)]">
                <tr>
                  {['owner', 'recipients', 'what', 'versions', 'access', 'expires', 'created', 'status', 'lastViewed'].map((c) => (
                    <th key={c} scope="col" className="px-2 py-2 text-left font-semibold whitespace-nowrap">{t(`obs.shares.col.${c}`)}</th>
                  ))}
                  <th scope="col" className="px-2 py-2"><span className="sr-only">{t('obs.shares.col.actions')}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-soft)]">
                {load.items.map((r) => {
                  const chips = recipientChips(r.recipients, r.recipientsTotal)
                  const access = shareAccessKeys(r)
                  return (
                    <tr key={r.id} className="align-top">
                      <td className="px-2 py-2 whitespace-nowrap">{r.createdBy}</td>
                      <td className="px-2 py-2">
                        {chips.shown.length === 0 ? (
                          <span className="text-[var(--muted)]">—</span>
                        ) : (
                          <ul className="flex flex-wrap gap-1 max-w-[16rem]">
                            {chips.shown.map((c) => (
                              <li key={`${c.kind}:${c.principal}`} className="rounded-control bg-sunk px-2 py-0.5 text-label whitespace-nowrap">
                                {c.kind === 'group' ? `${c.principal} (${t('obs.shares.group')})` : c.principal}
                              </li>
                            ))}
                            {chips.more > 0 && (
                              <li className="rounded-control bg-sunk px-2 py-0.5 text-label tabular-nums" title={t('obs.shares.moreRecipients', { n: chips.more })}>
                                <span aria-hidden="true">+{chips.more}</span>
                                <span className="sr-only">{t('obs.shares.moreRecipients', { n: chips.more })}</span>
                              </li>
                            )}
                          </ul>
                        )}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">{what(r)}</td>
                      <td className="px-2 py-2 whitespace-nowrap tabular-nums">{versionsLabel(r.versionNos) || '—'}</td>
                      <td className="px-2 py-2 text-label">
                        {access.length === 0 ? '—' : access.map((a) => <span key={a} className="block whitespace-nowrap">{t(`obs.shares.access.${a}`)}</span>)}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">{r.expiresAt ? day(r.expiresAt) : t('obs.shares.expiresNever')}</td>
                      <td className="px-2 py-2 whitespace-nowrap text-[var(--muted)]">{day(r.createdAt)}</td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <span className="inline-flex items-center rounded-control border border-[var(--border)] px-2 py-0.5 text-label font-medium">{t(`obs.shares.status.${r.status}`)}</span>
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap text-[var(--muted)]">{r.lastViewedAt ? day(r.lastViewedAt) : '—'}</td>
                      <td className="px-2 py-1 text-right">
                        {r.status === 'active' && (
                          <button type="button" className={secondaryBtn} aria-label={t('obs.shares.revoke.aria', { what: what(r), by: r.createdBy })} onClick={() => setAsking(r)}>
                            {t('obs.shares.revoke')}
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {load.state === 'error' && <p role="alert" className="text-label text-[var(--danger)]">{t('obs.error.title')}</p>}
          {load.next && (
            <div>
              <button
                type="button"
                disabled={load.more}
                onClick={() => {
                  setLoad((l) => ({ ...l, more: true }))
                  fetchPage(load.next)
                }}
                className={secondaryBtn}
              >
                {t('obs.shares.more')}
              </button>
            </div>
          )}
        </>
      )}
      {asking && <RevokeDialog row={asking} what={what(asking)} onClose={() => setAsking(null)} onRevoked={onRevoked} />}
    </div>
  )
}
