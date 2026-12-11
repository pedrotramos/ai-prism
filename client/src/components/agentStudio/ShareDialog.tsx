import './locale.ts'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { dangerBtn, ghostBtn, iconBtn, inputCls, primaryBtn, selectCls } from '../projects/ui.tsx'
import { StudioApiError, studioApi } from './studioApi.ts'
import type { VersionRow } from './studioApi.ts'
import { addMember, broadErrorKey, canRequestBroad, historyActions, memberErrorKey, parseRowErrors, reconcileSaved, rowIssues, rowKey, sameMembers, setRole, statusTone } from './shareLogic.ts'
import type { RowIssueCode } from './shareLogic.ts'
import type { BroadRequest, MemberKind, MemberRole, MemberRow } from './shareLogic.ts'

// Share an agent from the Studio (agents-t8, design-agents §8). Two things, kept apart:
//  - people and groups, as editor or user: effective at once. Every principal is validated by the server (SCIM, with the owner's token); a refusal
//    is shown here, never swallowed: the server names each refused row (index, kind, principal, code) and the dialog marks that row; the client marks
//    on its own what it can already tell (format, duplicate, the owner). The list stays editable while a save is in flight: what the person changed
//    meanwhile is kept on top of what the server stored (reconcileSaved), never overwritten by the answer.
//  - the whole workspace or account: a REQUEST that an administrator approves or rejects with a reason. The history keeps each decision; a pending
//    request is withdrawn and an approved one unshared. Names and reasons come from other people: they are rendered as text, never as markup.

interface Props {
  agentId: number | string
  agentName: string
  /** the owner's e-mail when known, so the owner is not offered as a member (the server refuses it as well) */
  ownerEmail?: string
  initialMembers: MemberRow[]
  publishedVersion: number | null
  /** the list the server stored, so the Studio opens the dialog next time with it */
  onMembersSaved?: (members: MemberRow[]) => void
  onClose: () => void
}

const errCode = (e: unknown) => (e instanceof StudioApiError ? e.code : 'internal_error')

export default function ShareDialog({ agentId, agentName, ownerEmail = '', initialMembers, publishedVersion, onMembersSaved, onClose }: Props) {
  const { t, locale } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const uid = useId()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useModalDialog(ref, { onClose, initialFocus: (el) => el.querySelector<HTMLElement>('[data-share-add-input]') })

  // ---- members -------------------------------------------------------------------------------------------------------------------------
  const [rows, setRows] = useState<MemberRow[]>(initialMembers)
  const [saved, setSaved] = useState<MemberRow[]>(initialMembers)
  const [kind, setKind] = useState<MemberKind>('user')
  const [role, setNewRole] = useState<MemberRole>('user')
  const [text, setText] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const [serverIssues, setServerIssues] = useState<Map<string, RowIssueCode>>(new Map()) // refused rows of the last save, by kind and principal
  const [savedAt, setSavedAt] = useState(false)
  const issues = rowIssues(rows, ownerEmail)
  const dirty = !sameMembers(rows, saved) // by identity and role: the server's list is sorted, the one on screen is in the person's order

  const add = () => {
    const r = addMember(rows, { kind, raw: text, role }, ownerEmail)
    if (!r.ok) {
      setAddError(r.error)
      return
    }
    setRows(r.rows)
    setText('')
    setAddError(null)
    setSavedAt(false)
  }
  const saveMembers = async () => {
    if (saving || issues.size) return
    const sent = rows // the list this request carries; edits made after this line are newer than its answer
    setSaving(true)
    setServerError(null)
    setServerIssues(new Map())
    setSavedAt(false)
    try {
      const out = await studioApi.members(agentId, sent)
      if (!alive.current) return
      setSaved(out.members)
      setRows((now) => reconcileSaved(sent, now, out.members))
      onMembersSaved?.(out.members)
      setSavedAt(true)
    } catch (e) {
      if (!alive.current) return
      setServerError(errCode(e))
      setServerIssues(parseRowErrors(e instanceof StudioApiError ? e.errors : undefined))
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  // ---- broad requests ------------------------------------------------------------------------------------------------------------------
  const [history, setHistory] = useState<BroadRequest[] | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [versions, setVersions] = useState<VersionRow[]>([])
  const [scope, setScope] = useState<'workspace' | 'account'>('workspace')
  const [version, setVersion] = useState<number>(publishedVersion ?? 0)
  const [note, setNote] = useState('')
  const [broadBusy, setBroadBusy] = useState(false)
  const [broadError, setBroadError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<number | null>(null)

  const loadHistory = useCallback(async () => {
    try {
      const r = await studioApi.broadList(agentId)
      if (!alive.current) return
      setHistory([...r.requests].sort((a, b) => b.id - a.id))
      setHistoryError(null)
    } catch (e) {
      if (alive.current) setHistoryError(errCode(e))
    }
  }, [agentId])
  useEffect(() => {
    void loadHistory()
    void studioApi
      .versions(agentId)
      .then((r) => alive.current && setVersions(r.versions))
      .catch(() => undefined)
  }, [agentId, loadHistory])

  const can = canRequestBroad(history ?? [], publishedVersion)
  const sendRequest = async () => {
    if (broadBusy || !can.ok || !version) return
    setBroadBusy(true)
    setBroadError(null)
    try {
      await studioApi.broadRequest(agentId, { version, scope, ...(note.trim() ? { note: note.trim() } : {}) })
      if (!alive.current) return
      setNote('')
      await loadHistory()
    } catch (e) {
      if (alive.current) setBroadError(errCode(e))
    } finally {
      if (alive.current) setBroadBusy(false)
    }
  }
  const withdraw = async (r: BroadRequest) => {
    setBroadBusy(true)
    setBroadError(null)
    try {
      await studioApi.broadWithdraw(agentId, r.id)
      if (!alive.current) return
      setConfirm(null)
      await loadHistory()
    } catch (e) {
      if (alive.current) {
        setBroadError(errCode(e))
        void loadHistory() // the request may have been decided meanwhile
      }
    } finally {
      if (alive.current) setBroadBusy(false)
    }
  }

  const fmt = (v: number | string | null) => (v == null ? '' : new Date(v).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }))
  const toneCls = { ok: 'text-[var(--success)] border-[var(--success)]', wait: 'text-[var(--text)] border-[var(--border)]', bad: 'text-[var(--danger)] border-[var(--danger)]', muted: 'text-[var(--muted)] border-[var(--border)]' } as const

  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4" data-share-dialog-root>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={`${uid}-t`} className="w-full max-w-xl max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-card border border-[var(--border)] bg-raised p-5 shadow-modal space-y-5" data-agent-share-dialog>
        <div className="flex items-start gap-2">
          <h2 id={`${uid}-t`} className="min-w-0 flex-1 text-title font-semibold text-[var(--text)]">
            {t('agentStudio.share.title', { name: agentName })}
          </h2>
          <button type="button" className={iconBtn} onClick={onClose} aria-label={t('common.close')} title={t('common.close')}>
            <Icon.Close size={18} />
          </button>
        </div>

        <section aria-labelledby={`${uid}-m`} className="space-y-3">
          <div>
            <h3 id={`${uid}-m`} className="text-body font-semibold text-[var(--text)]">
              {t('agentStudio.share.members.title')}
            </h3>
            <p className="text-label text-[var(--muted)]">{t('agentStudio.share.members.intro')}</p>
          </div>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              add()
            }}
          >
            <div className="space-y-1">
              <label htmlFor={`${uid}-k`} className="block text-caption font-semibold text-[var(--muted)]">
                {t('agentStudio.share.kind')}
              </label>
              <select id={`${uid}-k`} className={selectCls} value={kind} onChange={(e) => setKind(e.target.value as MemberKind)}>
                <option value="user">{t('agentStudio.share.kind.user')}</option>
                <option value="group">{t('agentStudio.share.kind.group')}</option>
              </select>
            </div>
            <div className="space-y-1 min-w-0 flex-1 basis-48">
              <label htmlFor={`${uid}-p`} className="block text-caption font-semibold text-[var(--muted)]">
                {t(kind === 'user' ? 'agentStudio.share.principal.user' : 'agentStudio.share.principal.group')}
              </label>
              <input id={`${uid}-p`} data-share-add-input className={inputCls} value={text} maxLength={256} aria-invalid={addError ? true : undefined} aria-describedby={addError ? `${uid}-ae` : undefined} onChange={(e) => setText(e.target.value)} />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${uid}-r`} className="block text-caption font-semibold text-[var(--muted)]">
                {t('agentStudio.share.role')}
              </label>
              <select id={`${uid}-r`} className={selectCls} value={role} onChange={(e) => setNewRole(e.target.value as MemberRole)}>
                <option value="user">{t('agentStudio.share.role.user')}</option>
                <option value="editor">{t('agentStudio.share.role.editor')}</option>
              </select>
            </div>
            <button type="submit" className={ghostBtn} data-share-add>
              <Icon.Plus size={16} /> {t('agentStudio.share.add')}
            </button>
          </form>
          {addError && (
            <p id={`${uid}-ae`} role="alert" className="text-label text-[var(--danger)]">
              {t(`agentStudio.share.issue.${addError}`)}
            </p>
          )}

          {rows.length === 0 ? (
            <p className="text-label text-[var(--muted)]">{t('agentStudio.share.members.empty')}</p>
          ) : (
            <ul className="divide-y divide-[var(--border-soft)] rounded-control border border-[var(--border)]" data-share-members>
              {rows.map((r, i) => {
                const issue = issues.get(i) ?? serverIssues.get(rowKey(r))
                return (
                  <li key={`${r.kind}:${r.principal}`} className="flex flex-wrap items-center gap-2 px-3 py-2" data-share-row>
                    <span className="text-[var(--muted)]" aria-hidden>
                      {r.kind === 'group' ? <Icon.Users size={16} /> : <Icon.User size={16} />}
                    </span>
                    <span className="min-w-[12rem] flex-1 break-words text-body text-[var(--text)]">
                      <span className="sr-only">{t(`agentStudio.share.kind.${r.kind}`)}: </span>
                      {r.principal}
                      {issue && (
                        <span id={`${uid}-i${i}`} className="block text-caption text-[var(--danger)]" data-share-row-issue>
                          {t(`agentStudio.share.issue.${issue}`)}
                        </span>
                      )}
                    </span>
                    <label className="sr-only" htmlFor={`${uid}-ro${i}`}>
                      {t('agentStudio.share.rowRole', { name: r.principal })}
                    </label>
                    <select
                      id={`${uid}-ro${i}`}
                      className={selectCls}
                      value={r.role}
                      aria-describedby={issue ? `${uid}-i${i}` : undefined}
                      onChange={(e) => {
                        setRows(setRole(rows, i, e.target.value as MemberRole))
                        setSavedAt(false)
                      }}
                    >
                      <option value="user">{t('agentStudio.share.role.user')}</option>
                      <option value="editor">{t('agentStudio.share.role.editor')}</option>
                    </select>
                    <button
                      type="button"
                      className={iconBtn}
                      aria-label={t('agentStudio.share.remove', { name: r.principal })}
                      title={t('agentStudio.share.remove', { name: r.principal })}
                      onClick={() => {
                        setRows(rows.filter((_, j) => j !== i))
                        setSavedAt(false)
                      }}
                    >
                      <Icon.Trash size={16} />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {serverError && (
            <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]" data-share-server-error>
              {t(memberErrorKey(serverError))}
            </p>
          )}
          <div className="flex items-center gap-3">
            <button type="button" className={primaryBtn} onClick={() => void saveMembers()} disabled={saving || !dirty || issues.size > 0} data-share-save-members>
              {saving ? t('agentStudio.share.saving') : t('agentStudio.share.saveMembers')}
            </button>
            {savedAt && (
              <span role="status" className="text-label text-[var(--muted)]">
                {t('agentStudio.share.saved')}
              </span>
            )}
            {savedAt && dirty && (
              <span className="text-label text-[var(--muted)]" data-share-unsaved>
                {t('agentStudio.share.unsaved')}
              </span>
            )}
          </div>
        </section>

        <section aria-labelledby={`${uid}-b`} className="space-y-3 border-t border-[var(--border-soft)] pt-4">
          <div>
            <h3 id={`${uid}-b`} className="text-body font-semibold text-[var(--text)]">
              {t('agentStudio.share.broad.title')}
            </h3>
            <p className="text-label text-[var(--muted)]">{t('agentStudio.share.broad.intro')}</p>
          </div>
          {!publishedVersion ? (
            <p className="text-label text-[var(--muted)]" data-share-not-published>
              {t('agentStudio.share.broad.notPublished')}
            </p>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1">
                  <label htmlFor={`${uid}-s`} className="block text-caption font-semibold text-[var(--muted)]">
                    {t('agentStudio.share.broad.scope')}
                  </label>
                  <select id={`${uid}-s`} className={selectCls} value={scope} onChange={(e) => setScope(e.target.value as 'workspace' | 'account')}>
                    <option value="workspace">{t('agentStudio.share.scope.workspace')}</option>
                    <option value="account">{t('agentStudio.share.scope.account')}</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${uid}-v`} className="block text-caption font-semibold text-[var(--muted)]">
                    {t('agentStudio.share.broad.version')}
                  </label>
                  <select id={`${uid}-v`} className={selectCls} value={version} onChange={(e) => setVersion(Number(e.target.value))}>
                    {(versions.length ? versions.map((v) => v.version) : [publishedVersion]).map((n) => (
                      <option key={n} value={n}>
                        {n === publishedVersion ? t('agentStudio.share.broad.versionPublished', { n }) : t('agentStudio.share.broad.versionN', { n })}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="space-y-1">
                <label htmlFor={`${uid}-n`} className="block text-caption font-semibold text-[var(--muted)]">
                  {t('agentStudio.share.broad.note')}
                </label>
                <textarea id={`${uid}-n`} rows={2} maxLength={500} className={`${inputCls} py-2 resize-y`} value={note} onChange={(e) => setNote(e.target.value)} />
              </div>
              <button type="button" className={primaryBtn} onClick={() => void sendRequest()} disabled={broadBusy || !can.ok || !version} data-share-request>
                {t('agentStudio.share.broad.request')}
              </button>
              {!can.ok && can.why === 'pending' && <p className="text-label text-[var(--muted)]">{t('agentStudio.share.broad.pendingExists')}</p>}
            </div>
          )}
          {broadError && (
            <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]" data-share-broad-error>
              {t(broadErrorKey(broadError))}
            </p>
          )}
          <div>
            <h4 className="text-label font-semibold text-[var(--text)]">{t('agentStudio.share.broad.history')}</h4>
            {historyError ? (
              <p role="alert" className="text-label text-[var(--danger)]">
                {t(broadErrorKey(historyError))}{' '}
                <button type="button" className="underline" onClick={() => void loadHistory()}>
                  {t('agentStudio.share.retry')}
                </button>
              </p>
            ) : history === null ? (
              <p role="status" className="text-label text-[var(--muted)]">
                {t('agentStudio.share.loading')}
              </p>
            ) : history.length === 0 ? (
              <p className="text-label text-[var(--muted)]">{t('agentStudio.share.broad.noHistory')}</p>
            ) : (
              <ul className="mt-1 space-y-2" data-share-history>
                {history.map((r) => {
                  const action = historyActions(r)
                  return (
                    <li key={r.id} className="rounded-control border border-[var(--border)] px-3 py-2 space-y-1" data-share-request-row data-status={r.status}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`inline-flex rounded-badge border px-2 py-0.5 text-caption font-semibold ${toneCls[statusTone(r.status)]}`}>{t(`agentStudio.share.status.${r.status}`)}</span>
                        <span className="text-label text-[var(--text)]">
                          {t(`agentStudio.share.scope.${r.scope === 'account' ? 'account' : 'workspace'}`)} · {t('agentStudio.share.broad.versionN', { n: r.version })}
                        </span>
                        <span className="text-caption text-[var(--muted)]">{fmt(r.createdAt)}</span>
                        {action &&
                          (confirm === r.id ? (
                            <span className="ml-auto flex items-center gap-2">
                              <button type="button" className={dangerBtn} disabled={broadBusy} onClick={() => void withdraw(r)} data-share-confirm>
                                {t(action === 'withdraw' ? 'agentStudio.share.broad.withdrawConfirm' : 'agentStudio.share.broad.unshareConfirm')}
                              </button>
                              <button type="button" className={ghostBtn} onClick={() => setConfirm(null)}>
                                {t('common.cancel')}
                              </button>
                            </span>
                          ) : (
                            <button type="button" className={`${ghostBtn} ml-auto`} onClick={() => setConfirm(r.id)} data-share-withdraw={action}>
                              {t(action === 'withdraw' ? 'agentStudio.share.broad.withdraw' : 'agentStudio.share.broad.unshare')}
                            </button>
                          ))}
                      </div>
                      {r.note && <p className="text-label text-[var(--muted)] whitespace-pre-wrap break-words">{r.note}</p>}
                      {r.reason && (
                        <p className="text-label text-[var(--text)] whitespace-pre-wrap break-words" data-share-reason>
                          <span className="font-semibold">{t('agentStudio.share.broad.reason')}: </span>
                          {r.reason}
                        </p>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </section>
        <div className="flex justify-end">
          <button type="button" className={ghostBtn} onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  )
}
