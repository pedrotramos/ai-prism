import { useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { projectsApi } from './projectsApi.ts'
import { can, contextSummary, fileContextState, precheckUploads, uploadOutcome } from './projectsLogic.ts'
import { BundleTooLargeError, entriesFromFileList, markBundle, MAX_WALK, packFolder, prefilter, refusalText, setBundleMeta } from '../../lib/folderBundle.ts'
import type { ArchiveSupport } from '../../lib/folderBundle.ts'
import BundleConfirm from '../composer/BundleConfirm.tsx'
import type { PendingFolder } from '../composer/BundleConfirm.tsx'
import SkippedList from '../message/SkippedList.tsx'
import type { ApiFailure, FilesContext, ProjectFile, ProjectLimits } from './projectsLogic.ts'
import { FailureNotice, Section, ghostBtn, iconBtn } from './ui.tsx'

const fmtBytes = (n: number, locale: string) => {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toLocaleString(locale, { maximumFractionDigits: 0 })} KB`
  return `${(n / 1024 / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} MB`
}

// what a chat in this project reads of a file, in words (the server decides it,
// with the same selection the turn uses; this only shows it)
const STATE_ICON: Record<string, typeof Icon.Check> = { full: Icon.Check, partial: Icon.AlertTriangle, excluded: Icon.AlertTriangle, unknown: Icon.File }

interface FilesSectionProps {
  projectId: string | number
  role: string | null
  limits?: ProjectLimits | null
  /** ZIP / folder uploads (B31-4); null or absent hides them (ARCHIVE_UPLOADS=off) */
  archive?: ArchiveSupport | null
  files: ProjectFile[]
  context: FilesContext | null
  loadError: ApiFailure | null
  onReload: () => unknown
  onRefused: (err: ApiFailure) => void
  onChanged?: () => unknown
}

export default function FilesSection({ projectId, role, limits, archive, files, context, loadError, onReload, onRefused, onChanged }: FilesSectionProps) {
  const { t, locale } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiFailure | null>(null)
  const [refused, setRefused] = useState<{ name: string; reason: string }[]>([])
  const [removingId, setRemovingId] = useState<string | number | null>(null)
  const [note, setNote] = useState('')
  // a folder waiting for its confirm line, what the server did not take from the last archive, and an archive refusal in words
  const [pending, setPending] = useState<PendingFolder | null>(null)
  const [notTaken, setNotTaken] = useState<{ name: string; items: { path: string; reason: string }[] } | null>(null)
  const [archiveError, setArchiveError] = useState('')
  const editable = can(role, 'files')
  const summary = contextSummary(context)
  const accept = [...(limits?.supportedExtensions || []), ...(archive?.extensions || [])].map((e) => `.${e}`).join(',')
  const archiveOpt = archive ? { extensions: archive.extensions } : null
  // a project upload is capped by the project limit (GET /api/projects `limits`), not by the chat archive cap
  const zipCap = limits?.fileMaxBytes ?? archive?.policy.maxBytes

  // one upload path for picked files, a picked .zip and a packed folder
  const send = async (ok: File[]) => {
    setBusy(true)
    try {
      const out = uploadOutcome(await projectsApi.upload(projectId, ok), ok.length)
      const zipName = ok.find((f) => /\.zip$/i.test(f.name))?.name.replace(/\.zip$/i, '') || ''
      setNotTaken(out.skipped.length ? { name: zipName, items: out.skipped } : null)
      setNote(zipName ? t(out.skipped.length ? 'projects.files.archiveResult' : 'projects.files.archiveClean', { added: out.added, name: zipName, skipped: out.skipped.length }) : t('projects.files.uploaded', { n: out.added }))
      await onReload()
      onChanged?.()
    } catch (err) {
      const code = (err as ApiFailure).code
      // an archive refusal has its own copy (attach.err.<code>); everything else is the shared failure notice
      if (code && /^zip_/.test(code)) setArchiveError(refusalText(t, code))
      else {
        setError(err as ApiFailure)
        onRefused(err as ApiFailure)
      }
    } finally {
      setBusy(false)
    }
  }

  const reset = () => {
    setError(null)
    setNote('')
    setNotTaken(null)
    setArchiveError('')
  }

  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = [...(e.target.files || [])]
    e.target.value = ''
    if (!picked.length) return
    reset()
    if (archive) for (const f of picked) if (archive.extensions.some((x) => f.name.toLowerCase().endsWith(`.${x}`))) markBundle(f, 'zip')
    const { ok, rejected } = precheckUploads(picked, limits, files.length, archiveOpt)
    setRefused(rejected)
    if (!ok.length) return
    await send(ok)
  }

  // a folder: decide what goes (the server's policy, and the project's free slots), ask once, then pack and upload ONE zip
  const pickFolder = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { folderName, entries } = entriesFromFileList(e.target.files || [])
    e.target.value = ''
    if (!archive || !entries.length) return
    reset()
    setRefused([])
    const name = folderName || t('attach.folder')
    const free = (limits?.filesPerProject ?? archive.policy.maxFiles) - files.length
    if (free <= 0) return setRefused([{ name, reason: 'cap' }])
    const result = prefilter(entries, archive.policy, { maxFiles: free, maxBytes: zipCap, images: false })
    if (result.refusal === 'too_many_entries') return setArchiveError(t('attach.refuse.too_many_entries', { max: MAX_WALK }))
    if (result.refusal) return setArchiveError(t(`attach.refuse.${result.refusal}`))
    setPending({ name, result })
  }

  const confirmFolder = async () => {
    if (!pending || busy) return
    const head = pending
    setBusy(true)
    try {
      const zip = await packFolder(head.result.keep, head.name, zipCap)
      setBundleMeta(zip, { read: head.result.keep.length, skipped: head.result.skipped.length, skippedList: head.result.skipped })
      setPending(null)
      const { ok, rejected } = precheckUploads([zip], limits, files.length, archiveOpt)
      setRefused(rejected)
      if (ok.length) await send(ok)
    } catch (err) {
      setArchiveError(err instanceof BundleTooLargeError ? refusalText(t, err.code) : t('attach.packFailed'))
    } finally {
      setPending(null)
      setBusy(false)
    }
  }

  const remove = async (f: ProjectFile) => {
    setRemovingId(f.id)
    setError(null)
    setNote('')
    try {
      await projectsApi.removeFile(projectId, f.id)
      setNote(t('projects.files.removed', { name: f.name }))
      await onReload()
    } catch (err) {
      setError(err as ApiFailure)
      onRefused(err as ApiFailure)
    } finally {
      setRemovingId(null)
    }
  }

  return (
    <Section
      title={t('projects.files.title')}
      hint={t('projects.files.hint')}
      action={
        editable && (
          <>
            <input ref={inputRef} type="file" multiple hidden tabIndex={-1} accept={accept || undefined} onChange={pick} data-testid="project-file-input" />
            <button type="button" onClick={() => inputRef.current?.click()} disabled={busy} className={ghostBtn}>
              <Icon.Upload size={14} /> {busy ? t('projects.files.uploading') : t('projects.files.upload')}
            </button>
            {archive && (
              <>
                <input ref={folderRef} type="file" multiple hidden tabIndex={-1} onChange={pickFolder} data-testid="project-folder-input" {...({ webkitdirectory: '' } as object)} />
                <button type="button" onClick={() => folderRef.current?.click()} disabled={busy || !!pending} className={ghostBtn}>
                  <Icon.Folder size={14} /> {t('attach.folder')}
                </button>
              </>
            )}
          </>
        )
      }
    >
      {!editable && <p className="text-label text-[var(--muted)]">{t('projects.files.readOnly')}</p>}
      {summary && (
        <p className="text-label text-[var(--muted)]">
          {t('projects.files.budget', { used: summary.used.toLocaleString(locale), budget: summary.budget.toLocaleString(locale) })}
          {summary.excluded > 0 && ` ${t('projects.files.excludedCount', { n: summary.excluded })}`}
        </p>
      )}
      {limits && editable && (
        <p className="text-label text-[var(--muted)]">
          {t('projects.files.limits', {
            size: fmtBytes(limits.fileMaxBytes, locale),
            types: (limits.supportedExtensions || []).join(', '),
          })}
        </p>
      )}
      {refused.length > 0 && (
        <div role="alert" className="rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5 text-body text-[var(--text)]">
          <p className="font-semibold">{t('projects.files.notUploaded')}</p>
          <ul className="list-disc pl-5">
            {refused.map((r) => (
              <li key={r.name}>
                <span className="font-medium">{r.name}</span>: {t(`projects.files.reject.${r.reason}`, { size: fmtBytes(limits?.fileMaxBytes || 0, locale), n: limits?.filesPerUpload, cap: limits?.filesPerProject })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {pending && <BundleConfirm pending={pending} busy={busy} onConfirm={confirmFolder} onCancel={() => setPending(null)} className="mt-1" />}
      {archiveError && (
        <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5 text-body text-[var(--text)]">
          <span className="flex-1">{archiveError}</span>
          <button type="button" onClick={() => setArchiveError('')} aria-label={t('attach.dismiss')} title={t('attach.dismiss')} className={iconBtn}>
            <Icon.Close size={12} />
          </button>
        </div>
      )}
      {notTaken && (
        <div className="rounded-control border border-[var(--border)] px-3 py-2 text-label">
          <p className="font-semibold">{t('projects.files.archiveSkipped', { n: notTaken.items.length })}</p>
          <SkippedList items={notTaken.items} />
        </div>
      )}
      <FailureNotice error={error} ctx="files" onDismiss={() => setError(null)} />
      <p role="status" className="text-label text-[var(--muted)] empty:hidden">
        {note}
      </p>
      {loadError && <FailureNotice error={loadError} ctx="files" onRetry={onReload} />}
      {files.length === 0 ? (loadError ? null : (
        <p className="text-body text-[var(--muted)]">{editable ? t('projects.files.empty') : t('projects.files.emptyReadOnly')}</p>
      )) : (
        <ul className="divide-y divide-[var(--border)]">
          {files.map((f) => {
            const state = fileContextState(f)
            const StateIcon = STATE_ICON[state]!
            return (
              <li key={f.id} className="flex items-center gap-3 py-2">
                <Icon.File size={16} className="shrink-0 text-[var(--muted)]" />
                <div className="min-w-0 flex-1">
                  <p className="text-body text-[var(--text)] truncate" title={f.name}>
                    {f.name}
                  </p>
                  <p className="text-label text-[var(--muted)] flex flex-wrap items-center gap-x-2">
                    <span>{fmtBytes(f.size_bytes, locale)}</span>
                    {f.context_tokens != null && <span>{t('projects.files.tokens', { n: f.context_tokens.toLocaleString(locale) })}</span>}
                    <span className={`inline-flex items-center gap-1 font-semibold ${state === 'excluded' || state === 'partial' ? 'text-[var(--warn-text,var(--text))]' : ''}`}>
                      <StateIcon size={12} /> {t(`projects.files.context.${state}`)}
                    </span>
                    {f.truncated_at_upload && <span>{t('projects.files.truncated')}</span>}
                  </p>
                </div>
                {editable && (
                  <button type="button" onClick={() => remove(f)} disabled={removingId === f.id} className={`${iconBtn} hover:text-[var(--danger)]`} aria-label={t('projects.files.remove', { name: f.name })} title={t('common.delete')}>
                    <Icon.Trash size={15} />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Section>
  )
}
