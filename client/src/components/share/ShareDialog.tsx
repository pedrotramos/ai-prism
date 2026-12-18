import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { ghostBtn, iconBtn, inputCls, primaryBtn, selectCls } from '../projects/ui.tsx'
import ManageSharesPanel from './ManageSharesPanel.tsx'
import ShareInfoPopover from './ShareInfoPopover.tsx'
import { ShareApiError, shareApi } from './shareApi.ts'
import ExpiryPicker, { expiryError } from './ExpiryPicker.tsx'
import { DEFAULT_EXPIRY_CHOICE, MAX_SHARED_VERSIONS, accessOf, accessOptions, ackKeys, allowedRoles, authorCount, createBody, createBodyAccess, createBodyLive, isVersionedKind, liveDialogState, needsAck, parseRecipientInput, shareErrorKey, toggleVersion, versionsPickError } from './shareLogic.ts'
import type { AccessChoice, ExpiryChoice, LiveRole, Preview, Recipient, Source } from './shareLogic.ts'
import type { VersionMeta } from './shareApi.ts'

// Share a chat or an artifact (ui-polish-r3 SH6/SH8, design section 2 "UX"). Snapshot is the default and has no role select, only a fixed
// "View" (D87). Live (SH8) is offered while the admin switch `sharing.live` is on (the preview carries it) and shows a role select per
// recipient, up to the admin's maxRole. A project chat keeps the project path (409 use_project_membership, D88). The data the share
// exposes is listed first and has to be acknowledged before it can be sent (the server repeats the check with the same keys). After
// sharing, the dialog opens the manage view. `manageOnly` is a live manager who is not the owner: there is nothing to preview or create,
// only the people of the shares she manages.
export interface ShareDialogProps {
  source: Source
  /** the chat is in a project: live shows the project tooltip, and sharing goes through project members */
  inProject?: boolean
  /** a live manager (not the owner): the manage view of the live shares she may change, and nothing else */
  manageOnly?: boolean
  initialTab?: 'new' | 'manage'
  /** an artifact the studio is showing at this version: it is the one ticked first in "only these versions" */
  preselectVersion?: number
  onClose: () => void
  /** a personal chat can also be put in a project (the previous Share flow) */
  onMoveToProject?: () => void
  /** the projects list is still loading: the link waits for it */
  movePending?: boolean
  onChanged?: () => void
}

export default function ShareDialog({ source, inProject = false, manageOnly = false, initialTab = 'new', preselectVersion, onClose, onMoveToProject, movePending = false, onChanged }: ShareDialogProps) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const inputId = useId()
  const expiryId = useId()
  const [tab, setTab] = useState<'new' | 'manage'>(manageOnly ? 'manage' : initialTab)
  const [mode, setMode] = useState<'snapshot' | 'live'>('snapshot') // D83: snapshot is the default
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewError, setPreviewError] = useState<ShareApiError | null>(null)
  const [recipients, setRecipients] = useState<Recipient[]>([])
  const [text, setText] = useState('')
  const [expiry, setExpiry] = useState<ExpiryChoice>(DEFAULT_EXPIRY_CHOICE)
  const [understood, setUnderstood] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ShareApiError | null>(null)
  const [projectConflict, setProjectConflict] = useState(false)
  const [created, setCreated] = useState<string | null>(null)
  // versioning-v5: an artifact that has versions is shared by ACCESS (only these versions / every version / edit), not by snapshot or live
  const versioned = source.kind === 'artifact' && isVersionedKind(source.artifact.kind)
  const [access, setAccess] = useState<AccessChoice>('versions')
  const [manage, setManage] = useState(false)
  const [versionList, setVersionList] = useState<VersionMeta[] | null>(null)
  const [versionsError, setVersionsError] = useState(false)
  const [picked, setPicked] = useState<number[]>([])
  const [baseRevision, setBaseRevision] = useState<number | null>(null)
  const [waitUntil, setWaitUntil] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  useModalDialog(ref, { onClose: busy ? undefined : onClose })

  const loadPreview = () => {
    if (manageOnly) return
    setPreviewError(null)
    shareApi.preview(source).then(setPreview, (e) => setPreviewError(e as ShareApiError))
  }
  useEffect(loadPreview, []) // eslint-disable-line react-hooks/exhaustive-deps

  // the versions the owner can pick (sealed ones, newest first; a legacy artifact lists its synthetic v1) and the revision a legacy v1 is written against
  const loadVersions = () => {
    if (manageOnly || source.kind !== 'artifact' || !versioned) return
    setVersionsError(false)
    const a = source.artifact
    Promise.all([shareApi.artifactVersions(a.kind, a.id), shareApi.artifactState(a.kind, a.id)]).then(
      ([page, st]) => {
        setVersionList(page.items)
        setPicked((prev) => (prev.length ? prev : [page.items.some((v) => v.versionNo === preselectVersion) ? (preselectVersion as number) : (page.items[0]?.versionNo ?? 1)]))
        setBaseRevision(page.items.length === 1 && page.items[0]?.source === 'legacy' ? st.revision : null)
      },
      () => setVersionsError(true)
    )
  }
  useEffect(loadVersions, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Retry-After: the Share button waits out the seconds the server asked for
  useEffect(() => {
    if (waitUntil <= Date.now()) return undefined
    const id = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(id)
  }, [waitUntil])
  const waitSeconds = Math.max(0, Math.ceil((waitUntil - now) / 1000))

  const live = liveDialogState({ inProject, projectConflict, liveAllowed: preview?.policy?.live })
  const isLive = mode === 'live' && !live.disabled
  const artifactKind = source.kind === 'artifact' ? source.artifact.kind : null
  const roles = allowedRoles({ maxRole: preview?.policy?.maxRole, mine: 'owner', artifactKind })
  const isChat = source.kind === 'chat'
  const authors = preview ? authorCount(preview) : 1
  const acknowledged = !preview || !needsAck(preview) || understood
  const expiryBad = expiryError(expiry, preview?.policy) !== null
  const accessChoices = accessOptions({ inProject, projectConflict, policy: preview?.policy })
  const accessDisabled = accessChoices.find((o) => o.id === access)?.disabled === true
  const versionsOk = !versioned || access !== 'versions' || (versionList !== null && versionsPickError(picked) === null)
  const canSubmit = !!preview && recipients.length > 0 && acknowledged && !expiryBad && !busy && waitSeconds === 0 && versionsOk && !(versioned && accessDisabled)

  const addRecipient = () => {
    const r = parseRecipientInput(text)
    if (!r) return
    setRecipients((prev) => (prev.some((x) => x.kind === r.kind && x.principal === r.principal) ? prev : [...prev, { ...r, role: 'view' }]))
    setText('')
  }
  const setRole = (r: Recipient, role: LiveRole) => setRecipients((prev) => prev.map((x) => (x === r ? { ...x, role } : x)))
  const submit = async () => {
    if (!preview || !canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const out = await shareApi.create(
        versioned
          ? createBodyAccess({ source, recipients, expiry, ack: ackKeys(preview), access: accessOf(access, manage), versionNos: picked, baseRevision })
          : (isLive ? createBodyLive : createBody)({ source, recipients, expiry, ack: ackKeys(preview) })
      )
      setCreated(out.token)
      setTab('manage')
      onChanged?.()
      shareApi.preview(source).then(setPreview, () => {})
    } catch (e) {
      const f = e as ShareApiError
      if (f.code === 'use_project_membership') {
        setProjectConflict(true)
        setMode('snapshot')
      }
      if (f.code === 'sources_changed') loadPreview()
      // the artifact moved under the dialog (a new version, a lease): reload what the picker shows, then the owner decides again
      if (f.code?.endsWith('_conflict') || f.code === 'share_versions_invalid') loadVersions()
      if (f.retryAfter) {
        setWaitUntil(Date.now() + f.retryAfter * 1000)
        setNow(Date.now())
      }
      setError(f)
    } finally {
      setBusy(false)
    }
  }

  // ARIA tabs pattern: roving tabindex, ArrowLeft/ArrowRight (wrapping), Home and End move the selection and the focus
  const TAB_IDS = ['new', 'manage'] as const
  const selectTab = (id: 'new' | 'manage') => {
    setTab(id)
    queueMicrotask(() => document.getElementById(`${titleId}-tab-${id}`)?.focus())
  }
  const tabKeys = (id: 'new' | 'manage', key: string) => {
    const i = TAB_IDS.indexOf(id)
    const next = key === 'ArrowRight' ? TAB_IDS[(i + 1) % TAB_IDS.length] : key === 'ArrowLeft' ? TAB_IDS[(i + TAB_IDS.length - 1) % TAB_IDS.length] : key === 'Home' ? TAB_IDS[0] : key === 'End' ? TAB_IDS[TAB_IDS.length - 1] : null
    if (!next) return false
    selectTab(next)
    return true
  }
  // The selected tab sits ON the divider: a flush accent bar under it (square, no rounded underline), a quiet fill and full-strength text;
  // the others are muted and light up on hover. The focus ring is an inset outline so the dialog's scroll box never clips it. Theme tokens only.
  const tabBtn = (id: 'new' | 'manage', label: string) => (
    <button
      type="button"
      role="tab"
      id={`${titleId}-tab-${id}`}
      aria-selected={tab === id}
      aria-controls={`${titleId}-panel-${id}`}
      tabIndex={tab === id ? 0 : -1}
      onClick={() => setTab(id)}
      onKeyDown={(e) => {
        if (tabKeys(id, e.key)) e.preventDefault()
      }}
      className={`relative -mb-px min-h-10 px-4 rounded-t-control rounded-b-none border-b-2 text-label font-semibold transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)] [@media(hover:none)]:min-h-11 ${
        tab === id ? 'border-[var(--accent)] bg-[var(--surface-2)] text-[var(--text)]' : 'border-transparent text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]'
      }`}
    >
      {label}
    </button>
  )

  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-card bg-[var(--surface)] border border-[var(--border)] p-5 shadow-modal space-y-4">
        <div className="flex items-start gap-2">
          <h2 id={titleId} className="min-w-0 flex-1 text-body font-semibold text-[var(--text)]">
            {t(isChat ? 'share.dialog.title' : 'share.dialog.titleArtifact')}
          </h2>
          <button type="button" onClick={onClose} className={iconBtn} aria-label={t('common.close')} title={t('common.close')}>
            <Icon.Close size={16} />
          </button>
        </div>

        {!manageOnly && (
          <div role="tablist" aria-label={t('share.dialog.title')} className="flex gap-1 border-b border-[var(--border)]">
            {tabBtn('new', t('share.tab.new'))}
            {tabBtn('manage', t('share.tab.manage', { n: preview?.existingShares?.length ?? 0 }))}
          </div>
        )}

        {/* Both panels stay in the DOM (the inactive one is `hidden`) so every tab's aria-controls resolves. The manage list loads only while its
            tab is open (it fetches on mount); the new-share form keeps its state while hidden. */}
        <div role={manageOnly ? undefined : 'tabpanel'} id={`${titleId}-panel-manage`} aria-labelledby={manageOnly ? undefined : `${titleId}-tab-manage`} hidden={tab !== 'manage'}>
          {tab === 'manage' && <ManageSharesPanel source={source} received={manageOnly} openToken={created} onChanged={() => { onChanged?.(); loadPreview() }} />}
        </div>
        {!manageOnly && (
          <div role="tabpanel" id={`${titleId}-panel-new`} aria-labelledby={`${titleId}-tab-new`} hidden={tab !== 'new'} className="space-y-4">
            {versioned ? (
              <fieldset className="space-y-2">
                <legend className="text-label font-semibold text-[var(--text)]">{t('share.access.label')}</legend>
                <div role="radiogroup" aria-label={t('share.access.label')} className="space-y-2">
                  {accessChoices.map((o) => (
                    <label
                      key={o.id}
                      title={o.reason === 'project' ? t('share.live.project') : o.reason === 'admin' ? t('share.live.adminOff') : undefined}
                      className={`flex items-center gap-2 min-h-9 px-3 rounded-control border text-label font-medium [@media(hover:none)]:min-h-11 ${access === o.id ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)]' : o.disabled ? 'border-[var(--border)] text-[var(--muted)] opacity-70' : 'border-[var(--border)] text-[var(--muted)]'}`}
                    >
                      <input type="radio" name={`${titleId}-access`} checked={access === o.id} disabled={o.disabled} onChange={() => setAccess(o.id)} className="accent-[var(--accent)]" />
                      {t(`share.access.${o.id}`)}
                    </label>
                  ))}
                </div>
                {accessChoices.some((o) => o.id !== 'versions' && o.reason === 'admin') && preview && <p className="text-label text-[var(--muted)]">{t('share.live.adminOff')}</p>}
                {accessChoices.some((o) => o.reason === 'project') && <p className="text-label text-[var(--muted)]">{t('share.live.project')}</p>}
                {access === 'edit' && (
                  <label className="flex items-center gap-2 text-label text-[var(--text)] min-h-9 [@media(hover:none)]:min-h-11">
                    <input type="checkbox" checked={manage} disabled={(preview?.policy?.maxRole ?? 'view') !== 'manage'} onChange={(e) => setManage(e.target.checked)} className="accent-[var(--accent)]" />
                    {t('share.access.manage')}
                  </label>
                )}
                {access === 'all_versions' && <p className="text-label text-[var(--muted)]">{t('share.access.allHint')}</p>}
                {access === 'edit' && <p className="text-label text-[var(--muted)]">{t('share.access.editHint')}</p>}
                {access === 'versions' && (
                  <div className="space-y-1.5">
                    <p className="text-label text-[var(--muted)]">{t('share.access.versionsHint', { max: MAX_SHARED_VERSIONS })}</p>
                    {versionsError ? (
                      <div role="alert" className="flex items-start gap-2 text-label font-semibold text-[var(--text)]">
                        <Icon.AlertTriangle size={16} className="shrink-0 text-[var(--danger)]" />
                        <span className="min-w-0 flex-1">{t('share.versions.error')}</span>
                        <button type="button" className={ghostBtn} onClick={loadVersions}>
                          {t('projects.retry')}
                        </button>
                      </div>
                    ) : versionList === null ? (
                      <p role="status" className="text-label text-[var(--muted)]">{t('share.versions.loading')}</p>
                    ) : (
                      <ul className="max-h-40 overflow-y-auto space-y-1" aria-label={t('share.access.versions')}>
                        {versionList.map((v) => (
                          <li key={v.versionNo}>
                            <label className="flex items-center gap-2 text-body text-[var(--text)] min-h-9 [@media(hover:none)]:min-h-11">
                              <input type="checkbox" checked={picked.includes(v.versionNo)} onChange={() => setPicked((prev) => toggleVersion(prev, v.versionNo))} className="accent-[var(--accent)]" />
                              <span className="font-semibold">{t('share.versions.item', { n: v.versionNo })}</span>
                              <span className="min-w-0 flex-1 truncate text-label text-[var(--muted)]">{v.title}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                    {baseRevision !== null && <p className="text-label text-[var(--muted)]">{t('share.versions.legacy')}</p>}
                    {versionList !== null && versionsPickError(picked) && <p className="text-label text-[var(--muted)]">{t('share.versions.pick')}</p>}
                  </div>
                )}
              </fieldset>
            ) : (
            <fieldset className="space-y-2">
              <legend className="text-label font-semibold text-[var(--text)]">{t('share.mode.label')}</legend>
              <div className="flex flex-wrap items-center gap-2">
                <div role="radiogroup" aria-label={t('share.mode.label')} className="flex flex-wrap gap-2">
                  <label className={`inline-flex items-center gap-2 min-h-9 px-3 rounded-control border text-label font-medium [@media(hover:none)]:min-h-11 ${!isLive ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)]' : 'border-[var(--border)] text-[var(--muted)]'}`}>
                    <input type="radio" name={`${titleId}-mode`} checked={!isLive} onChange={() => setMode('snapshot')} className="accent-[var(--accent)]" />
                    {t('share.mode.snapshot')}
                  </label>
                  <label
                    title={live.reason === 'project' ? t('share.live.project') : live.reason === 'admin' ? t('share.live.adminOff') : undefined}
                    className={`inline-flex items-center gap-2 min-h-9 px-3 rounded-control border text-label font-medium [@media(hover:none)]:min-h-11 ${isLive ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)]' : live.disabled ? 'border-[var(--border)] text-[var(--muted)] opacity-70' : 'border-[var(--border)] text-[var(--muted)]'}`}
                  >
                    <input type="radio" name={`${titleId}-mode`} checked={isLive} disabled={live.disabled} onChange={() => setMode('live')} className="accent-[var(--accent)]" />
                    {t('share.mode.live')}
                  </label>
                </div>
                <ShareInfoPopover />
              </div>
              {live.reason === 'project' && <p className="text-label text-[var(--muted)]">{t('share.live.project')}</p>}
              {live.reason === 'admin' && preview && <p className="text-label text-[var(--muted)]">{t('share.live.adminOff')}</p>}
            </fieldset>
            )}

            <div className="space-y-2">
              <label htmlFor={inputId} className="block text-label font-semibold text-[var(--text)]">
                {t('share.recipients.label')}
              </label>
              <div className="flex gap-2">
                <input
                  id={inputId}
                  type="text"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addRecipient())}
                  placeholder={t('share.recipients.placeholder')}
                  className={inputCls}
                  autoComplete="off"
                />
                <button type="button" className={ghostBtn} onClick={addRecipient} disabled={!text.trim()}>
                  {t('share.recipients.add')}
                </button>
              </div>
              {recipients.length === 0 ? (
                <p className="text-label text-[var(--muted)]">{t('share.recipients.none')}</p>
              ) : (
                <ul className="space-y-1">
                  {recipients.map((r) => (
                    <li key={`${r.kind}:${r.principal}`} className="flex items-center gap-2 text-body text-[var(--text)]">
                      {r.kind === 'group' ? <Icon.Users size={14} className="shrink-0 text-[var(--muted)]" /> : <Icon.User size={14} className="shrink-0 text-[var(--muted)]" />}
                      <span className="min-w-0 flex-1 truncate">{r.principal}</span>
                      {isLive ? (
                        <select
                          aria-label={t('share.role.aria', { name: r.principal })}
                          value={r.role ?? 'view'}
                          onChange={(e) => setRole(r, e.target.value as LiveRole)}
                          className={selectCls}
                        >
                          {roles.map((role) => (
                            <option key={role} value={role}>
                              {t(`share.role.${role}`)}
                            </option>
                          ))}
                        </select>
                      ) : versioned && access !== 'versions' ? (
                        <span className="text-label text-[var(--muted)]">{t(`share.role.${access === 'edit' ? (manage ? 'manage' : 'edit') : 'view'}`)}</span>
                      ) : (
                        <span title={t('share.recipient.viewTip')} className="text-label text-[var(--muted)]">
                          {t('share.recipient.view')}
                        </span>
                      )}
                      <button type="button" className={iconBtn} aria-label={t('share.recipients.remove', { name: r.principal })} title={t('share.recipients.remove', { name: r.principal })} onClick={() => setRecipients((prev) => prev.filter((x) => x !== r))}>
                        <Icon.Close size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={expiryId} className="text-label font-semibold text-[var(--text)]">
                {t('share.expiry.label')}
              </label>
              <ExpiryPicker id={expiryId} value={expiry} onChange={setExpiry} policy={preview?.policy} />
            </div>

            <section aria-labelledby={`${titleId}-sources`} className="space-y-2 rounded-control border border-[var(--border)] bg-[var(--surface-2)] p-3">
              <h3 id={`${titleId}-sources`} className="text-label font-semibold text-[var(--text)]">
                {t('share.sources.title')}
              </h3>
              <p className="text-label text-[var(--muted)]">{t('share.sources.hint')}</p>
              {previewError ? (
                <div role="alert" className="flex items-start gap-2 text-label font-semibold text-[var(--text)]">
                  <Icon.AlertTriangle size={16} className="shrink-0 text-[var(--danger)]" />
                  <span className="min-w-0 flex-1">{t(shareErrorKey(previewError))}</span>
                  <button type="button" className={ghostBtn} onClick={loadPreview}>
                    {t('projects.retry')}
                  </button>
                </div>
              ) : !preview ? (
                <p role="status" className="text-label text-[var(--muted)]">{t('share.manage.loading')}</p>
              ) : (
                <>
                  {(preview.dataSources ?? []).length === 0 ? (
                    <p className="text-label text-[var(--muted)]">{t('share.sources.none')}</p>
                  ) : (
                    <ul className="space-y-1">
                      {(preview.dataSources ?? []).map((d) => (
                        <li key={d.key} className="text-body text-[var(--text)]">
                          <span>{d.label}</span>
                          <span className="text-label text-[var(--muted)]">
                            {' '}
                            · {d.count}
                            {d.obo ? ` · ${t('share.sources.obo')}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {isChat && authors > 1 && <p className="text-label font-semibold text-[var(--text)]">{t('share.sources.authors', { n: authors })}</p>}
                  {needsAck(preview) && (
                    <label className="flex items-start gap-2 text-body text-[var(--text)] min-h-9 [@media(hover:none)]:min-h-11">
                      <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="mt-1 accent-[var(--accent)]" />
                      <span>{t('share.ack')}</span>
                    </label>
                  )}
                </>
              )}
            </section>

            {error && (
              <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
                <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" />
                <p className="min-w-0 flex-1 text-body font-semibold text-[var(--text)]">
                  {t(shareErrorKey(error))}
                  {waitSeconds > 0 && <span className="font-normal"> {t('share.retryIn', { n: waitSeconds })}</span>}
                </p>
              </div>
            )}

            <div className="sticky bottom-0 z-raised -mx-5 -mb-5 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-5 pb-5 pt-3">
              {onMoveToProject && (
                <button type="button" className={`${ghostBtn} mr-auto border-transparent bg-transparent`} onClick={onMoveToProject} disabled={movePending} aria-busy={movePending}>
                  {t('share.projectInstead')}
                </button>
              )}
              <button type="button" className={ghostBtn} onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button type="button" className={primaryBtn} onClick={() => void submit()} disabled={!canSubmit}>
                {busy ? t('share.submitting') : t('share.submit')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
