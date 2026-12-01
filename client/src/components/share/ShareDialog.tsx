import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { ghostBtn, iconBtn, inputCls, primaryBtn, selectCls } from '../projects/ui.tsx'
import ManageSharesPanel from './ManageSharesPanel.tsx'
import ShareInfoPopover from './ShareInfoPopover.tsx'
import { ShareApiError, shareApi } from './shareApi.ts'
import { DEFAULT_EXPIRY, EXPIRY_PRESETS, ackKeys, authorCount, createBody, liveState, needsAck, parseRecipientInput, shareErrorKey } from './shareLogic.ts'
import type { Preview, Recipient, Source } from './shareLogic.ts'

// Share a chat or an artifact as a SNAPSHOT (ui-polish-r3 SH6, design section 2 "UX"). Live is shown and disabled ("coming soon") until
// it ships; in snapshot mode there is no role select, only a fixed "View" (D87). The data the share exposes is listed first and has to
// be acknowledged before it can be sent (the server repeats the check with the same keys). After sharing, the dialog opens the manage view.
export interface ShareDialogProps {
  source: Source
  /** the chat is in a project: live shows the project tooltip, and sharing goes through project members */
  inProject?: boolean
  initialTab?: 'new' | 'manage'
  onClose: () => void
  /** a personal chat can also be put in a project (the previous Share flow) */
  onMoveToProject?: () => void
  /** the projects list is still loading: the link waits for it */
  movePending?: boolean
  onChanged?: () => void
}

export default function ShareDialog({ source, inProject = false, initialTab = 'new', onClose, onMoveToProject, movePending = false, onChanged }: ShareDialogProps) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const inputId = useId()
  const expiryId = useId()
  const [tab, setTab] = useState<'new' | 'manage'>(initialTab)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewError, setPreviewError] = useState<ShareApiError | null>(null)
  const [recipients, setRecipients] = useState<Recipient[]>([])
  const [text, setText] = useState('')
  const [days, setDays] = useState<number>(DEFAULT_EXPIRY)
  const [understood, setUnderstood] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ShareApiError | null>(null)
  const [projectConflict, setProjectConflict] = useState(false)
  const [created, setCreated] = useState<string | null>(null)
  const [waitUntil, setWaitUntil] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  useModalDialog(ref, { onClose: busy ? undefined : onClose })

  const loadPreview = () => {
    setPreviewError(null)
    shareApi.preview(source).then(setPreview, (e) => setPreviewError(e as ShareApiError))
  }
  useEffect(loadPreview, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Retry-After: the Share button waits out the seconds the server asked for
  useEffect(() => {
    if (waitUntil <= Date.now()) return undefined
    const id = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(id)
  }, [waitUntil])
  const waitSeconds = Math.max(0, Math.ceil((waitUntil - now) / 1000))

  const live = liveState({ inProject, projectConflict })
  const isChat = source.kind === 'chat'
  const authors = preview ? authorCount(preview) : 1
  const acknowledged = !preview || !needsAck(preview) || understood
  const canSubmit = !!preview && recipients.length > 0 && acknowledged && !busy && waitSeconds === 0

  const addRecipient = () => {
    const r = parseRecipientInput(text)
    if (!r) return
    setRecipients((prev) => (prev.some((x) => x.kind === r.kind && x.principal === r.principal) ? prev : [...prev, r]))
    setText('')
  }
  const submit = async () => {
    if (!preview || !canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const out = await shareApi.create(createBody({ source, recipients, days, ack: ackKeys(preview) }))
      setCreated(out.token)
      setTab('manage')
      onChanged?.()
      shareApi.preview(source).then(setPreview, () => {})
    } catch (e) {
      const f = e as ShareApiError
      if (f.code === 'use_project_membership') setProjectConflict(true)
      if (f.code === 'sources_changed') loadPreview()
      if (f.retryAfter) {
        setWaitUntil(Date.now() + f.retryAfter * 1000)
        setNow(Date.now())
      }
      setError(f)
    } finally {
      setBusy(false)
    }
  }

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
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault()
          setTab(id === 'new' ? 'manage' : 'new')
          queueMicrotask(() => document.getElementById(`${titleId}-tab-${id === 'new' ? 'manage' : 'new'}`)?.focus())
        }
      }}
      className={`min-h-9 px-3 rounded-control text-label font-semibold border-b-2 [@media(hover:none)]:min-h-11 ${tab === id ? 'border-[var(--accent)] text-[var(--text)]' : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'}`}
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

        <div role="tablist" aria-label={t('share.dialog.title')} className="flex gap-1 border-b border-[var(--border)]">
          {tabBtn('new', t('share.tab.new'))}
          {tabBtn('manage', t('share.tab.manage', { n: preview?.existingShares?.length ?? 0 }))}
        </div>

        {tab === 'manage' ? (
          <div role="tabpanel" id={`${titleId}-panel-manage`} aria-labelledby={`${titleId}-tab-manage`}>
            <ManageSharesPanel source={source} openToken={created} onChanged={() => { onChanged?.(); loadPreview() }} />
          </div>
        ) : (
          <div role="tabpanel" id={`${titleId}-panel-new`} aria-labelledby={`${titleId}-tab-new`} className="space-y-4">
            <fieldset className="space-y-2">
              <legend className="text-label font-semibold text-[var(--text)]">{t('share.mode.label')}</legend>
              <div className="flex flex-wrap items-center gap-2">
                <div role="radiogroup" aria-label={t('share.mode.label')} className="flex flex-wrap gap-2">
                  <label className="inline-flex items-center gap-2 min-h-9 px-3 rounded-control border border-[var(--accent)] bg-[var(--surface-3)] text-label font-medium text-[var(--text)] [@media(hover:none)]:min-h-11">
                    <input type="radio" name={`${titleId}-mode`} checked readOnly className="accent-[var(--accent)]" />
                    {t('share.mode.snapshot')}
                  </label>
                  <label
                    title={live.reason === 'project' ? t('share.live.project') : t('share.live.soon')}
                    className="inline-flex items-center gap-2 min-h-9 px-3 rounded-control border border-[var(--border)] text-label font-medium text-[var(--muted)] opacity-70 [@media(hover:none)]:min-h-11"
                  >
                    <input type="radio" name={`${titleId}-mode`} checked={false} disabled readOnly />
                    {t('share.mode.live')}
                    {live.reason === 'soon' && <span>({t('share.live.soon')})</span>}
                  </label>
                </div>
                <ShareInfoPopover />
              </div>
              {live.reason === 'project' && <p className="text-label text-[var(--muted)]">{t('share.live.project')}</p>}
            </fieldset>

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
                      <span title={t('share.recipient.viewTip')} className="text-label text-[var(--muted)]">
                        {t('share.recipient.view')}
                      </span>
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
              <select id={expiryId} value={days} onChange={(e) => setDays(Number(e.target.value))} className={selectCls}>
                {EXPIRY_PRESETS.map((d) => (
                  <option key={d} value={d}>
                    {t('share.expiry.days', { n: d })}
                  </option>
                ))}
              </select>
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

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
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
