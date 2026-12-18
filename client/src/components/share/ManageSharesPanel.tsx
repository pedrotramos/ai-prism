import { useCallback, useEffect, useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { shortMessageDate } from '../../lib/date.ts'
import { ConfirmDialog, ghostBtn, iconBtn, inputCls, selectCls } from '../projects/ui.tsx'
import { ShareApiError, shareApi } from './shareApi.ts'
import type { RecipientRow } from './shareApi.ts'
import ExpiryPicker, { expiryError } from './ExpiryPicker.tsx'
import { DEFAULT_EXPIRY_CHOICE, allowedRoles, expiresInOf, neverExpires, parseRecipientInput, rowActions, shareErrorKey, showsRoster } from './shareLogic.ts'
import type { ArtifactKind, ExpiryChoice, LiveRole, Preview, ShareSummary, Source } from './shareLogic.ts'
import { useCopyLink } from './useCopyLink.ts'

// The manage view (design section 2): one row per share with its mode, dates and people; expanding shows who has access. Only the owner
// adds or removes people, changes the expiry or revokes; a chat's owner of a snapshot a manager made can only revoke it. There is NO
// "last access" (the server keeps it null). `source` limits the list to one chat or artifact; without it the caller's own shares of
// `sourceKind` are listed (the Artifacts tab).
interface Props {
  source?: Source
  sourceKind?: 'chat' | 'artifact'
  /** SH8: the shares of `source` that were shared WITH the caller and that she manages (a live manager is not the owner: there is no preview for her) */
  received?: boolean
  /** a share to show opened (the one just created) */
  openToken?: string | null
  onChanged?: () => void
}

/** Does a received share point at this source? */
function pointsAt(r: ShareSummary, source: Source): boolean {
  return source.kind === 'chat' ? r.kind === 'chat' && r.sessionId === source.sessionId : r.kind === 'artifact' && r.artifact?.kind === source.artifact.kind && r.artifact?.id === source.artifact.id
}

export default function ManageSharesPanel({ source, sourceKind, received = false, openToken, onChanged }: Props) {
  const { t } = useI18n()
  const [rows, setRows] = useState<ShareSummary[] | null>(null)
  const [maxRole, setMaxRole] = useState<LiveRole | undefined>(undefined)
  // the expiry limits of the admin policy (from the preview; a list without a source has none: "never" stays hidden, the server decides)
  const [policy, setPolicy] = useState<Preview['policy']>(undefined)
  const [error, setError] = useState<ShareApiError | null>(null)
  const { copied, copy } = useCopyLink()
  const load = useCallback(async () => {
    setError(null)
    try {
      if (source && received) {
        // a live manager sees the live shares of this source she may change (up to manage); the server answers each write again
        setRows((await shareApi.listIn(source.kind)).items.filter((r) => r.mode === 'live' && r.myRole === 'manage' && pointsAt(r, source)))
      } else if (source) {
        const p = await shareApi.preview(source)
        setMaxRole(p.policy?.maxRole)
        setPolicy(p.policy)
        setRows(p.existingShares ?? [])
      } else {
        setRows((await shareApi.listOut(sourceKind)).items)
      }
    } catch (e) {
      setError(e as ShareApiError)
      setRows((r) => r ?? [])
    }
  }, [source, sourceKind, received])
  useEffect(() => {
    void load()
  }, [load])

  if (rows === null) return <p role="status" className="text-label text-[var(--muted)]">{t('share.manage.loading')}</p>
  return (
    <div className="space-y-3">
      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5 text-body font-semibold text-[var(--text)]">
          <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" /> {t(shareErrorKey(error))}
        </p>
      )}
      <p role="status" aria-live="polite" className="sr-only">
        {copied ? t('share.linkCopied') : ''}
      </p>
      {rows.length === 0 && !error ? (
        <p className="text-body text-[var(--muted)]">{t('share.manage.empty')}</p>
      ) : (
        <ul aria-label={t('share.manage.title')} className="space-y-2">
          {rows.map((r) => (
            <ShareRow
              key={r.token}
              row={r}
              maxRole={maxRole}
              policy={policy}
              artifactKind={r.artifact?.kind ?? null}
              startOpen={r.token === openToken || received}
              onCopy={() => void copy(r.token)}
              onRevoked={() => {
                setRows((prev) => (prev ?? []).filter((x) => x.token !== r.token))
                onChanged?.()
              }}
              onChanged={(patch) => setRows((prev) => (prev ?? []).map((x) => (x.token === r.token ? { ...x, ...patch } : x)))}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

interface RowProps {
  row: ShareSummary
  maxRole: LiveRole | undefined
  policy: Preview['policy']
  artifactKind: ArtifactKind | null
  startOpen: boolean
  onCopy: () => void
  onRevoked: () => void
  onChanged: (patch: Partial<ShareSummary>) => void
}

function ShareRow({ row, maxRole, policy, artifactKind, startOpen, onCopy, onRevoked, onChanged }: RowProps) {
  const { t, locale } = useI18n()
  const can = rowActions(row)
  const roster = showsRoster(row)
  const isLive = row.mode === 'live'
  // the roles this person may hand out: up to the admin's maxRole (unknown to a manager: the server answers) and never above her own rank
  const mine: LiveRole | 'owner' = row.myRole === 'owner' ? 'owner' : (row.myRole as LiveRole)
  const roles = allowedRoles({ maxRole: maxRole ?? 'manage', mine, artifactKind })
  const [newRole, setNewRole] = useState<LiveRole>('view')
  const [open, setOpen] = useState(startOpen)
  const [people, setPeople] = useState<RecipientRow[] | null>(null)
  const [error, setError] = useState<ShareApiError | null>(null)
  const [text, setText] = useState('')
  const [expiry, setExpiryChoice] = useState<ExpiryChoice>(DEFAULT_EXPIRY_CHOICE)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const addId = useId()
  const expId = useId()
  const listId = useId()

  useEffect(() => {
    if (!open || people !== null) return
    shareApi.recipients(row.token).then(setPeople, (e) => setError(e as ShareApiError))
  }, [open, people, row.token])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(e as ShareApiError)
    } finally {
      setBusy(false)
    }
  }
  const add = () => {
    const r = parseRecipientInput(text)
    if (!r) return
    void run(async () => {
      await shareApi.addRecipient(row.token, isLive ? { ...r, role: newRole } : r)
      setText('')
      // one read: the roster feeds both the list below and the people count of the row
      const roster = await shareApi.recipients(row.token)
      setPeople(roster)
      onChanged({ recipients: roster.length })
    })
  }
  const remove = (p: RecipientRow) =>
    void run(async () => {
      await shareApi.removeRecipient(row.token, p)
      setPeople((prev) => (prev ?? []).filter((x) => !(x.kind === p.kind && x.principal === p.principal)))
      onChanged({ recipients: Math.max(0, row.recipients - 1) })
    })
  const changeRole = (p: RecipientRow, role: LiveRole) =>
    void run(async () => {
      await shareApi.setRecipientRole(row.token, p, role)
      setPeople((prev) => (prev ?? []).map((x) => (x.kind === p.kind && x.principal === p.principal ? { ...x, role } : x)))
    })
  const setExpiry = () =>
    void run(async () => {
      const out = await shareApi.setExpiry(row.token, expiresInOf(expiry))
      onChanged({ expiresAt: out.expiresAt })
    })
  const revoke = async () => {
    setBusy(true)
    setError(null)
    try {
      await shareApi.revoke(row.token)
      setAsking(false)
      onRevoked()
    } catch (e) {
      setError(e as ShareApiError)
    } finally {
      setBusy(false)
    }
  }

  const never = neverExpires(row)
  const expired = !never && new Date(row.expiresAt as string).getTime() <= Date.now()
  return (
    <li className="rounded-card border border-[var(--border)] bg-raised p-3 space-y-2">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1">
          <p className="text-body font-semibold text-[var(--text)] break-words">{row.title}</p>
          <p className="text-label text-[var(--muted)]">
            {never ? t('share.manage.metaNever', { created: shortMessageDate(row.createdAt, locale) }) : t('share.manage.meta', { created: shortMessageDate(row.createdAt, locale), expires: shortMessageDate(row.expiresAt as string, locale) })}
            {roster && ` · ${t(row.recipients === 1 ? 'share.manage.people.one' : 'share.manage.people.other', { n: row.recipients })}`}
          </p>
        </div>
        <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(`share.mode.${row.mode}`)}</span>
        {never && !row.revokedAt && <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t('share.manage.neverExpires')}</span>}
        {expired && <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t('share.manage.expired')}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {roster && (
          <button type="button" className={ghostBtn} aria-expanded={open} aria-controls={listId} onClick={() => setOpen((v) => !v)}>
            {open ? t('share.manage.hide') : t('share.manage.show')}
          </button>
        )}
        <button type="button" className={ghostBtn} onClick={onCopy}>
          <Icon.Copy size={14} /> {t('share.copyLink')}
        </button>
        {can.revoke && (
          <button type="button" className={ghostBtn} onClick={() => setAsking(true)} disabled={busy}>
            {t('share.manage.revoke')}
          </button>
        )}
      </div>
      {open && roster && (
        <div id={listId} className="space-y-3 border-t border-[var(--border)] pt-3">
          {error && (
            <p role="alert" className="text-label font-semibold text-[var(--danger)]">
              {t(shareErrorKey(error))}
            </p>
          )}
          {people === null && !error ? (
            <p role="status" className="text-label text-[var(--muted)]">{t('share.manage.loading')}</p>
          ) : (
            <ul className="space-y-1">
              {(people ?? []).map((p) => (
                <li key={`${p.kind}:${p.principal}`} className="flex items-center gap-2 text-body text-[var(--text)]">
                  <Icon.User size={14} className="shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1 truncate">{p.principal}</span>
                  {isLive && can.add && roles.includes(p.role as LiveRole) ? (
                    <select aria-label={t('share.role.aria', { name: p.principal })} value={p.role} onChange={(e) => changeRole(p, e.target.value as LiveRole)} disabled={busy} className={selectCls}>
                      {roles.map((role) => (
                        <option key={role} value={role}>
                          {t(`share.role.${role}`)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-label text-[var(--muted)]">{t(`share.role.${p.role}`)}</span>
                  )}
                  {can.remove && (
                    <button type="button" className={iconBtn} aria-label={t('share.recipients.remove', { name: p.principal })} title={t('share.recipients.remove', { name: p.principal })} onClick={() => remove(p)} disabled={busy}>
                      <Icon.Close size={14} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {can.add && (
            <div className="flex gap-2">
              <label htmlFor={addId} className="sr-only">{t('share.recipients.label')}</label>
              <input id={addId} type="text" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), add())} placeholder={t('share.recipients.placeholder')} className={inputCls} autoComplete="off" />
              {isLive && (
                <select aria-label={t('share.role.label')} value={newRole} onChange={(e) => setNewRole(e.target.value as LiveRole)} className={selectCls}>
                  {roles.map((role) => (
                    <option key={role} value={role}>
                      {t(`share.role.${role}`)}
                    </option>
                  ))}
                </select>
              )}
              <button type="button" className={ghostBtn} onClick={add} disabled={busy || !text.trim()}>
                {t('share.recipients.add')}
              </button>
            </div>
          )}
          {can.expiry && (
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={expId} className="text-label text-[var(--muted)]">{t('share.expiry.label')}</label>
              <ExpiryPicker id={expId} value={expiry} onChange={setExpiryChoice} policy={policy} />
              <button type="button" className={ghostBtn} onClick={setExpiry} disabled={busy || expiryError(expiry, policy) !== null}>
                {t('share.manage.expiry')}
              </button>
            </div>
          )}
        </div>
      )}
      {asking && <ConfirmDialog title={t('share.manage.revokeTitle')} body={t('share.manage.revokeBody', { title: row.title })} confirmLabel={t('share.manage.revoke')} busy={busy} onConfirm={() => void revoke()} onCancel={() => setAsking(false)} />}
    </li>
  )
}
