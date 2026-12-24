import { printDocumentArea } from '../lib/printDocument'
import { useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import type { Ref } from 'react'
import Markdown from 'react-markdown'
import { MARKDOWN_COMPONENTS, markdownUrlTransform } from './message/Markdown.tsx'
import { safeMessageMarkdown } from './message/safeMessageMarkdown.ts'
import remarkGfm from 'remark-gfm'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { notifyUsageChanged } from './CostMeter.tsx'
import RichTextEditor, { DocPage } from './RichTextEditor.tsx'
import { getJSON } from '../api.ts'
import StudioAIPanel from './studio/StudioAIPanel.tsx'
import type { CloseOutcome, StudioCloseHandle } from '../app/studioClose.ts'
import StudioExportMenu from './studio/StudioExportMenu.tsx'
import { LockBanner, VersionsButton, VersionsDialogs, VersionsPanel, ViewingBar } from './studio/VersionsPanel.tsx'
import { useArtifactVersioning } from './studio/useArtifactVersioning.ts'
import { inertAttr } from './studio/versionsLogic.ts'
import { ArtifactConcurrencyDialogs, artifactRequest, handledError, studioFocusFallback, useArtifactConcurrency } from './studio/artifactConcurrency.tsx'
import { SaveStatus, StudioConfirmDialog, StudioHeader, StudioIconButton, studioPanelClass, useHistoryBack, useIsMobile, useIsOverlay, useSaveStatus, useStudioDialog } from './studio/StudioChrome.tsx'

// Full-screen studio for a generated `document` — the prose sibling of Deck/
// Spreadsheet Studio. The model writes markdown; the Studio renders it as rich
// text (react-markdown), lets the user tweak it with AI (content OR style) via
// POST /api/documents/:id/tweak, edit by hand — either in a WYSIWYG rich-text
// editor (default, for non-technical users) or in raw markdown (advanced) — and
// export to DOCX, Markdown, or PDF (PDF = browser print of the rendered document).
//
// Layout (design.md §2.7): a panel docked beside the chat above 1100 px, a modal
// overlay from the right at ≤ 1100 px and a full screen on phones. Header (kind
// icon, name, "Document · N words", Edit, Export), the formatting toolbar while
// editing, the white page, and the shared AI ask bar under it. No suggestion
// mode, versions or comments (Q12-A): every change is an Edit or an AI preview.
//
// Keyboard: Esc leaves hand-editing first (asking before unsaved changes are
// dropped), and only closes the studio, where it is a modal overlay, when
// nothing is being edited.

interface DocDto {
  revision?: number // the server's revision this copy is based on (SH4)
  title?: string
  markdown?: string
}

interface TweakPreview {
  before: { title?: string; markdown?: string }
  label: string
}

interface TweakCost {
  usage: Record<string, number>
  model: string
}

interface DocumentStudioProps {
  open?: boolean
  documentId?: number | string | null
  onClose?: () => void
  pushToast?: (message: string) => void
  /** an info toast (good news such as "v5 saved"); pushToast is the shell's error notifier */
  notify?: (message: string) => void
  models?: Array<{ id: string; in?: number; out?: number }>
  model?: string
  /** moves the chat into a project and opens its members; the button shows only when this is passed */
  onShare?: () => void
  /** Share was clicked and waits for the projects list: the button shows it is busy */
  sharePending?: boolean
  /** filled with this studio's guarded close for the Shell (Share closes a studio with unsaved edits through its own prompt) */
  closeHandleRef?: Ref<StudioCloseHandle>
}

// live mirror of the render state, read by handlers that run later
interface StudioState {
  editing: boolean
  dirty: boolean
  tweaking: boolean
  saving: boolean
  confirm: 'exit' | 'close' | null
  doc: DocDto | null | undefined
  draft: string
  tweakPreview: TweakPreview | null
}

function TweakOverlay({ instruction }: { instruction: string }) {
  const t = useT()
  const STEPS = [t('docStudio.step1'), t('docStudio.step2'), t('docStudio.step3')]
  const [step, setStep] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setStep((s) => (s + 1) % STEPS.length), 2200)
    return () => clearInterval(id)
  }, [instruction]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div role="status" className="absolute inset-0 z-raised grid place-items-center bg-bg/70 backdrop-blur-sm">
      <div className="text-center max-w-md px-6">
        <span className="inline-block w-6 h-6 rounded-pill border-2 border-accent border-t-transparent motion-safe:animate-spin" aria-hidden />
        <div className="mt-3 text-body text-muted italic">“{instruction}”</div>
        <div className="mt-1 text-label text-faint">{STEPS[step]}</div>
      </div>
    </div>
  )
}

export default function DocumentStudio({ notify, open, documentId, onClose, pushToast, models, model, onShare, sharePending = false, closeHandleRef }: DocumentStudioProps) {
  const t = useT()
  // the head document: what the studio edits and saves. The document on screen (`doc`, below) is this, or an older version opened read-only (versioning-v4)
  const [headDoc, setDoc] = useState<DocDto | null | undefined>(null)
  const [versionConflict, setVersionConflict] = useState(false) // a version write answered 409 conflict: the existing conflict dialog, reload only
  // optimistic concurrency (SH4): the revision the document is based on, a pending 409 conflict, and 'another AI edit is running'
  const cc = useArtifactConcurrency<DocDto>()
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false) // hand-edit mode (WYSIWYG or raw)
  const [rawMode, setRawMode] = useState(false) // within editing: raw markdown (advanced) vs WYSIWYG
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [tweak, setTweak] = useState('')
  const [tweaking, setTweaking] = useState(false)
  const [tweakCost, setTweakCost] = useState<TweakCost | null>(null) // { usage, model } of the last AI edit
  const [lastInstruction, setLastInstruction] = useState('')
  // Pending AI edit shown in the document with Accept/Discard. null = none. The
  // edit is NOT persisted until accepted (server ran it in preview mode), so
  // closing or discarding leaves the saved document untouched.
  const [tweakPreview, setTweakPreview] = useState<TweakPreview | null>(null) // null | { before: { title, markdown }, label }
  const [exporting, setExporting] = useState(false)
  // unsaved hand edits: leaving edit mode or the studio asks first — null | 'exit' | 'close'
  const [confirm, setConfirm] = useState<'exit' | 'close' | null>(null)
  const save = useSaveStatus()
  const mobile = useIsMobile()
  const overlay = useIsOverlay() // ≤ 1100 px: the panel floats over the chat as a modal layer
  const rootRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const printRef = useRef<HTMLDivElement>(null)

  const dirty = editing && !!headDoc && draft !== (headDoc.markdown || '')
  const state = useRef<StudioState>({} as StudioState)
  // live state for keyboard handlers and for writes that run later (queued
  // behind an older save, or re-run by Retry): they read it when they RUN
  state.current = { editing, dirty, tweaking, saving, confirm, doc: headDoc, draft, tweakPreview } // writes read the HEAD, never a version on screen

  // Share's guarded close (design-guarded-close.md). The Shell asks through the handle and learns the outcome of THIS
  // studio's prompt. The promise lives exactly as long as the 'close' prompt on screen: Cancel, Keep editing, Esc, a new
  // document under the prompt, the studio closing or unmounting all settle it 'cancelled'; 'closed' is settled only
  // right before onClose(). So an unknown outcome is never success, and nothing waits forever.
  const pendingClose = useRef<{ promise: Promise<CloseOutcome>; resolve: (o: CloseOutcome) => void } | null>(null)
  const settle = (o: CloseOutcome) => {
    const p = pendingClose.current
    if (!p) return // nothing pending (or already settled): safe to call twice
    pendingClose.current = null
    p.resolve(o)
  }
  useEffect(() => {
    if (confirm !== 'close' || !open) settle('cancelled')
  }, [confirm, open]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => settle('cancelled'), []) // eslint-disable-line react-hooks/exhaustive-deps
  useImperativeHandle(closeHandleRef, () => ({
    hasUnsavedWork: () => !!open && state.current.dirty,
    requestClose: () => {
      if (!open) return Promise.resolve<CloseOutcome>('closed') // nothing is shown, so there is nothing to close
      if (pendingClose.current) return pendingClose.current.promise // a second ask joins the first
      // a prompt the user opened (their own X, or 'exit' from Esc) keeps its own meaning: never hijack it
      if (state.current.confirm) return Promise.resolve<CloseOutcome>('cancelled')
      if (!state.current.dirty) {
        onClose?.()
        return Promise.resolve<CloseOutcome>('closed')
      }
      let resolve!: (o: CloseOutcome) => void
      const promise = new Promise<CloseOutcome>((r) => (resolve = r))
      pendingClose.current = { promise, resolve }
      setConfirm('close')
      return promise
    },
  }))

  useEffect(() => {
    if (!open || !documentId) return
    setLoading(true)
    setLoadError(null)
    setEditing(false)
    setTweakPreview(null)
    setConfirm(null)
    save.reset()
    getJSON<{ document?: DocDto }>(`/api/documents/${documentId}`)
      .then((r) => {
        setDoc(r.document)
        cc.adopt(r.document)
        cc.setConflict(null)
        setDraft(r.document?.markdown || '')
      })
      .catch((e: Error) => setLoadError(e.message || t('docStudio.loadError')))
      .finally(() => setLoading(false))
  }, [open, documentId]) // eslint-disable-line react-hooks/exhaustive-deps

  // reload the head from the server (after a restore, the chat's sealed version, or a conflict): a fresh revision, nothing pending
  const reloadHeadDoc = async () => {
    if (!documentId) return
    const r = await getJSON<{ document?: DocDto }>(`/api/documents/${documentId}`)
    setDoc(r.document)
    cc.adopt(r.document)
    cc.setConflict(null)
    setDraft(r.document?.markdown || '')
    setEditing(false)
    setTweakPreview(null)
    save.reset()
  }
  // versioning-v4: the lock, the version panel and the read-only view of an older version. Writes read the revision from the same store the autosave uses.
  const versioning = useArtifactVersioning({
    kind: 'document',
    artifactId: documentId,
    open: !!open && !!documentId,
    revisionRef: cc.revisionRef,
    reloadHead: reloadHeadDoc,
    hasPendingSave: () => save.status === 'error',
    retryPendingSave: () => save.retry(),
    hasUnsavedEdits: () => state.current.dirty || !!state.current.tweakPreview,
    onConflict: () => setVersionConflict(true),
    toast: pushToast,
    notify,
    localEditing: editing || !!tweakPreview || saving,
  })
  const ro = versioning.readOnly // the lock, or an older version on screen: every edit affordance is off
  const viewedVersion = versioning.viewing
  const doc: DocDto | null | undefined = viewedVersion
    ? { ...(headDoc || {}), title: viewedVersion.title, markdown: (viewedVersion.content as { markdown?: string } | null)?.markdown ?? '' }
    : headDoc
  useEffect(() => {
    if (save.status === 'saved') void versioning.refreshState()
  }, [save.status]) // eslint-disable-line react-hooks/exhaustive-deps

  const leaveEdit = () => {
    setDraft(doc?.markdown || '')
    setEditing(false)
    // a failed Save of the draft just thrown away has nothing left to retry
    if (save.status === 'error') save.reset()
  }
  const requestLeaveEdit = () => (state.current.dirty ? setConfirm('exit') : leaveEdit())
  const requestClose = () => {
    if (state.current.dirty) {
      setConfirm('close')
      return false
    }
    onClose?.()
    return true
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const s = state.current
      if (s.confirm || s.tweaking || s.saving) return
      if (s.editing) {
        e.preventDefault()
        requestLeaveEdit()
        return
      }
      // viewing: Esc closes the modal overlay (the docked panel is not modal)
      if (overlay) onClose?.()
    }
    if (open) window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, doc, overlay]) // eslint-disable-line react-hooks/exhaustive-deps

  // on phones and at ≤ 1100 px the studio covers the app: a modal dialog with its own Tab loop
  useStudioDialog(rootRef, open && overlay, { inertBackground: true })
  useHistoryBack(open && mobile, requestClose)

  if (!open) return null

  // Run the AI edit in PREVIEW mode: the server returns the revised document
  // WITHOUT saving it. We show it and offer Accept/Discard — the change only
  // reaches the database once the user accepts (acceptTweak).
  const runTweak = async () => {
    const instruction = tweak.trim()
    if (ro || !instruction || tweaking || saving) return
    setLastInstruction(instruction)
    setTweaking(true)
    try {
      const r = await artifactRequest<{ document?: DocDto; usage?: Record<string, number>; model: string }>('document', 'POST', `/api/documents/${documentId}/tweak`, { instruction, model, preview: true, baseRevision: cc.revisionRef.current ?? undefined })
      if (r.document) {
        // doc is loaded whenever the tweak panel is shown (hence `doc!`)
        setTweakPreview({ before: { title: doc!.title, markdown: doc!.markdown }, label: instruction })
        setDoc(r.document)
        setDraft(r.document.markdown || '')
        setTweak('')
        if (r.usage) setTweakCost({ usage: r.usage, model: r.model })
        notifyUsageChanged() // the AI edit is on the taxímetro now
      }
    } catch (e) {
      if (cc.handle(e, 'tweak')) return // stale base or another AI edit running: the dialog says so
      pushToast?.((e as Error).message || t('docStudio.tweakError'))
    } finally {
      setTweaking(false)
    }
  }

  // Accept the pending edit → persist it (PATCH revalidates + saves). Kept as a
  // separate step so an AI change is never written to the document the user
  // didn't confirm — and, once confirmed, it IS saved; a failure stays on
  // screen ("Couldn't save · Retry") with the preview still pending.
  const acceptTweak = async () => {
    if (!tweakPreview || tweaking || saving) return
    await save.run(writePreview) // writePreview marks the save busy itself, so Accept and Retry share one path
  }

  // Discard the pending edit → restore the pre-edit document (nothing was saved).
  // A failed Accept of this preview is moot now: the error clears, so Retry can
  // never write the discarded AI text.
  const discardTweak = () => {
    if (!tweakPreview || saving) return
    setDoc((d) => ({ ...d, ...tweakPreview.before }))
    setDraft(tweakPreview.before.markdown || '')
    setTweakPreview(null)
    setTweakCost(null)
    save.reset()
  }

  // returns true once saved; a failure keeps the editor open with Retry
  const saveEdit = async () => {
    if (saving || ro) return false
    return save.run(writeDraft) // writeDraft marks the save busy itself
  }

  // The writes. Each reads the live state when it runs, so Retry saves the
  // draft as it is NOW (not the one that failed) and a preview discarded in the
  // meantime is never written.
  // a conflict is waiting for a decision: never re-send (no retry loop on 409); Retry brings the dialog back
  function guardConflict() {
    if (!cc.conflictRef.current) return
    cc.setConflict({ ...cc.conflictRef.current, open: true })
    throw new Error(t('docStudio.conflict.title'))
  }
  async function writePreview() {
    const s = state.current
    if (!s.tweakPreview || !s.doc) return true // discarded: nothing to write
    // busy for the whole write, on every path (Accept, Retry): Export reads the stored document and waits on it
    guardConflict()
    setSaving(true)
    try {
      const r = await artifactRequest<{ document?: DocDto }>('document', 'PATCH', `/api/documents/${documentId}`, { title: s.doc.title, markdown: s.doc.markdown, baseRevision: cc.revisionRef.current ?? undefined, commit: true, source: 'studio_ai' })
      if (r.document) {
        setDoc(r.document)
        cc.adopt(r.document)
        setDraft(r.document.markdown || '')
      }
      setTweakPreview(null)
      return true
    } catch (e) {
      if ((e as { busy?: boolean })?.busy) versioning.noteBusy(e as { phase?: string; retryAfterMs?: number })
      if (cc.handle(e, 'preview')) throw handledError(e, t('docStudio.conflict.title'), t('docStudio.busy.title'))
      throw e
    } finally {
      setSaving(false)
    }
  }
  async function writeDraft() {
    const s = state.current
    if (!s.editing || !s.doc) return true // the draft was discarded: nothing to write
    guardConflict()
    setSaving(true) // busy for the whole write, on every path (Save, Retry)
    try {
      const sent = s.draft
      const r = await artifactRequest<{ document?: DocDto }>('document', 'PATCH', `/api/documents/${documentId}`, { title: s.doc.title, markdown: sent, baseRevision: cc.revisionRef.current ?? undefined, commit: true })
      if (r.document) {
        setDoc(r.document)
        cc.adopt(r.document)
      }
      // typing that continued during the request stays open (and dirty)
      if (state.current.draft === sent) setEditing(false)
      return true
    } catch (e) {
      if ((e as { busy?: boolean })?.busy) versioning.noteBusy(e as { phase?: string; retryAfterMs?: number })
      if (cc.handle(e, 'save')) throw handledError(e, t('docStudio.conflict.title'), t('docStudio.busy.title'))
      throw e
    } finally {
      setSaving(false)
    }
  }
  // 409 document_conflict: someone saved first. Reload theirs: take the server's document (the pending edit or draft is dropped).
  const conflictReload = () => {
    const c = cc.conflictRef.current
    if (!c) return
    setDoc(c.current)
    cc.adopt(c.current)
    setDraft(c.current.markdown || '')
    cc.setConflict(null)
    setTweakPreview(null)
    setTweakCost(null)
    setEditing(false)
    save.reset()
  }
  // Keep mine (a hand-edit save only): re-send the draft on top of theirs, explicitly, with the new base.
  const conflictOverwrite = () => {
    const c = cc.conflictRef.current
    if (!c) return
    cc.adopt(c.current)
    cc.setConflict(null)
    save.run(writeDraft)
  }
  // studio/StudioChrome is still JS: its retryRef infers `null`, so widen it here
  ;(save.retryRef as { current: (() => Promise<boolean>) | null }).current = () => {
    const s = state.current
    if (s.editing) return writeDraft()
    if (s.tweakPreview) return writePreview()
    return Promise.resolve(true)
  }

  const download = async (format: string) => {
    setExporting(true)
    try {
      let blob: Blob
      if (viewedVersion) {
        // an older version: the server renders ITS content (GET …/versions/:n/export), never the head's
        const got = await versioning.exportViewed({ format })
        if (!got) return
        blob = got
      } else {
        const res = await fetch(`/api/documents/${documentId}/export?format=${format}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        blob = await res.blob()
      }
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${(doc!.title || 'documento').replace(/[^\w-]+/g, '_').slice(0, 60)}.${format === 'md' ? 'md' : 'docx'}`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (e) {
      pushToast?.((e as Error).message || t('docStudio.exportError'))
    } finally {
      setExporting(false)
    }
  }

  // PDF: print a clean copy of the rendered document (see lib/printDocument.ts + the print block in index.css)
  const printPdf = () => printDocumentArea(printRef.current)

  const confirmLeave = (after: 'exit' | 'close' | null) => {
    setConfirm(null)
    leaveEdit()
    if (after === 'close') {
      settle('closed') // Discard is the answer a pending Share was waiting for
      onClose?.()
    }
  }

  const words = (doc?.markdown || '').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length || 0
  const headerSubtitle = words ? t(words === 1 ? 'docStudio.header.kindOne' : 'docStudio.header.kindMany', { n: words.toLocaleString() }) : t('docStudio.header.kind')
  // a <section> (region) when docked; a modal dialog when the panel overlays the chat or covers the app
  const Root = (overlay ? 'div' : 'section') as 'div'

  return (
    <Root
      ref={rootRef}
      data-studio="doc"
      data-studio-dirty={dirty ? '' : undefined}
      role={overlay ? 'dialog' : undefined}
      aria-modal={overlay ? 'true' : undefined}
      aria-labelledby={titleId}
      tabIndex={-1}
      className={`doc-print-ancestor ${studioPanelClass()}`}
    >
      {/* header: close · kind icon · name + "Document · N words" · save status · edit · share · export */}
      <div className="no-print contents">
        <StudioHeader
          mobile={mobile}
          onClose={requestClose}
          icon={<Icon.FileText size={17} />}
          subtitle={headerSubtitle}
          title={
            <h2 id={titleId} className="font-semibold text-title leading-snug min-w-0 truncate">
              {doc?.title || t('docBlock.defaultTitle')}
            </h2>
          }
          actions={
            <>
              <SaveStatus status={save.status} error={save.error} onRetry={save.retry} dirty={dirty} />
              <StudioIconButton
                label={t('docStudio.edit')}
                onClick={() => (editing ? requestLeaveEdit() : (setDraft(doc?.markdown || ''), setRawMode(false), setEditing(true)))}
                disabled={!doc || !!tweakPreview || ro}
                pressed={editing}
                className={`grid-flow-col auto-cols-max gap-1.5 px-2 text-label font-semibold ${editing ? 'bg-accent-soft text-accent-text hover:text-accent-text' : ''}`}
              >
                <Icon.Edit size={15} aria-hidden /> <span className="max-md:hidden">{t('docStudio.edit')}</span>
              </StudioIconButton>
              {!!doc && !loading && <VersionsButton v={versioning} />}
              {onShare && (
                <StudioIconButton
                  label={t('docStudio.share')}
                  onClick={onShare}
                  aria-busy={sharePending}
                  disabled={!doc}
                  className="grid-flow-col auto-cols-max gap-1.5 border border-border px-2.5 text-label font-semibold aria-busy:cursor-progress aria-busy:opacity-60"
                >
                  <Icon.Users size={15} aria-hidden /> <span className="max-md:hidden">{t('docStudio.share')}</span>
                </StudioIconButton>
              )}
            </>
          }
          primary={
            <StudioExportMenu
              busy={exporting}
              // DOCX/Markdown export the STORED document: mid-save they would hand out the old text next to a
              // preview showing the new one, so Export waits for the save to resolve (or fail)
              disabled={!doc || saving}
              disabledReason={saving ? t('docStudio.export.savingWait') : undefined}
              options={[
                { id: 'docx', label: t('docStudio.export.docx'), description: t('docStudio.export.docxBody'), onSelect: () => download('docx') },
                { id: 'md', label: t('docStudio.export.md'), description: t('docStudio.export.mdBody'), onSelect: () => download('md') },
                { id: 'pdf', label: t('docStudio.export.pdf'), description: t('docStudio.export.pdfBody'), onSelect: printPdf },
              ]}
            />
          }
        />
      </div>

      <div className="no-print contents">
        <LockBanner v={versioning} />
        <ViewingBar v={versioning} onExport={() => download('docx')} />
      </div>

      {/* body: the page, and the shared AI ask bar under it; the version panel beside it */}
      <div className="doc-print-ancestor flex-1 min-h-0 flex flex-col md:flex-row">
      <div className="doc-print-ancestor flex-1 min-w-0 min-h-0 flex flex-col">
        <div className="doc-print-ancestor relative flex-1 min-h-0 flex flex-col">
          {loading && <div role="status" className="p-8 text-body text-muted">{t('docStudio.loading')}</div>}
          {loadError && <div role="alert" className="p-8 text-body text-danger">{loadError}</div>}
          {tweaking && <TweakOverlay instruction={lastInstruction} />}
          {doc && !loading && (
            editing ? (
              <>
                {rawMode ? (
                  // advanced: raw markdown source + live preview, side by side
                  <div className="flex-1 min-h-0 overflow-y-auto bg-sunk p-3 md:p-6">
                    <div className="grid min-h-[60vh] overflow-hidden rounded-card border border-border bg-surface lg:grid-cols-2">
                      <div className="flex min-h-[50vh] flex-col border-b border-border lg:border-b-0 lg:border-r">
                        <label htmlFor="doc-studio-md" className="shrink-0 border-b border-border-soft px-4 py-2 text-caption font-semibold uppercase text-faint">
                          {t('docStudio.markdownSource')}
                        </label>
                        <textarea
                          id="doc-studio-md"
                          value={draft}
                          readOnly={ro}
                          onChange={(e) => !ro && setDraft(e.target.value)}
                          spellCheck
                          autoFocus
                          className="min-h-[50vh] flex-1 resize-none bg-transparent p-4 font-mono text-body"
                        />
                      </div>
                      <div className="min-h-[50vh] bg-sunk">
                        <div className="sticky top-0 z-raised border-b border-border-soft bg-sunk px-4 py-2 text-caption font-semibold uppercase text-faint">
                          {t('docStudio.livePreview')}
                        </div>
                        <div className="p-3 md:p-4" aria-live="polite">
                          <DocPage>
                            <div className="prose-chat prose-doc p-5 md:p-7">
                              <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS} urlTransform={markdownUrlTransform}>{safeMessageMarkdown(draft)}</Markdown>
                            </div>
                          </DocPage>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  // default: WYSIWYG rich-text editor (click-and-type), toolbar over the page
                  // the lock: the rich editor has no read-only mode of its own, so its subtree is inert (unfocusable, unclickable, no shortcuts)
                  <div {...inertAttr(ro)} aria-readonly={ro || undefined} className="contents">
                    <RichTextEditor markdown={draft} onChange={setDraft} />
                  </div>
                )}
                <div className="shrink-0 flex flex-wrap items-center gap-2 justify-between border-t border-border bg-raised px-3 py-2">
                  <button
                    type="button"
                    onClick={() => setRawMode((r) => !r)}
                    disabled={ro}
                    className="min-h-8 max-md:min-h-11 flex items-center gap-1.5 rounded-control px-2.5 text-label font-medium text-muted hover:text-fg hover:bg-surface-3"
                    title={t('docStudio.toggleRawHint')}
                  >
                    <Icon.Edit size={14} aria-hidden />
                    {rawMode ? t('docStudio.switchToRich') : t('docStudio.switchToMarkdown')}
                  </button>
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={requestLeaveEdit} className="min-h-9 max-md:min-h-11 px-3 rounded-control text-body text-muted hover:bg-surface-3">
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={saveEdit}
                      disabled={saving || ro}
                      className="min-h-9 max-md:min-h-11 px-3 rounded-control text-body font-semibold bg-action text-on-action hover:opacity-90 disabled:bg-disabled disabled:text-disabled-text"
                    >
                      {saving ? t('common.saving') : t('docStudio.save')}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              // rendered rich text on the page — also the print area for PDF export
              <div role="region" aria-label={t('docStudio.pageLabel')} tabIndex={0} className="doc-print-ancestor flex-1 min-h-0 overflow-y-auto bg-sunk px-3 py-4 md:px-6 md:py-6 focus-visible:outline-offset-[-2px]">
                <div ref={printRef} className="doc-print-ancestor">
                  <DocPage printArea className="print:rounded-none print:border-0 print:shadow-none">
                    <div className="prose-chat prose-doc p-6 md:p-10">
                      <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS} urlTransform={markdownUrlTransform}>{safeMessageMarkdown(doc.markdown || '')}</Markdown>
                    </div>
                  </DocPage>
                </div>
              </div>
            )
          )}
        </div>

        {/* the shared AI ask bar — hidden while editing by hand (one editor at a time) */}
        {!editing && doc && !ro && (
          <div className="no-print shrink-0 border-t border-border bg-surface px-3 py-3 md:px-6">
            <div className="mx-auto w-full max-w-3xl">
              <StudioAIPanel
                compact
                hint={t('docStudio.aiHint')}
                value={tweak}
                onChange={setTweak}
                onSubmit={runTweak}
                placeholder={t('docStudio.aiPlaceholder')}
                busy={tweaking}
                // studio/StudioAIPanel is still JS: `preview`/`cost` infer as `null` from their defaults
                preview={
                  (tweakPreview
                    ? { label: tweakPreview.label, hint: t('docStudio.tweak.reviewHint'), onAccept: acceptTweak, onDiscard: discardTweak, saving }
                    : null) as null
                }
                cost={tweakCost as null}
                models={models}
              />
            </div>
          </div>
        )}
      </div>
      <div className="no-print contents">
        <VersionsPanel v={versioning} />
      </div>
      </div>

      <VersionsDialogs v={versioning} />
      {versionConflict && (
        <StudioConfirmDialog
          title={t('docStudio.conflict.title')}
          body={t('versions.conflictBody')}
          onCancel={() => setVersionConflict(false)}
          returnFocus={() => studioFocusFallback('doc')}
          actions={[{ id: 'reload', label: t('docStudio.conflict.reload'), tone: 'primary', default: true, onClick: () => { setVersionConflict(false); void reloadHeadDoc() } }]}
        />
      )}
      {confirm && (
        <StudioConfirmDialog
          title={t('docStudio.discardTitle')}
          body={t('docStudio.discardBody')}
          onCancel={() => setConfirm(null)}
          actions={[
            { id: 'keep', label: t('docStudio.keepEditing'), default: true, onClick: () => setConfirm(null) },
            { id: 'discard', label: t('docStudio.discardConfirm'), tone: 'danger', onClick: () => confirmLeave(confirm) },
            {
              id: 'save',
              label: t('docStudio.saveAndLeave'),
              tone: 'primary',
              busy: saving,
              onClick: async () => {
                const after = confirm
                if (await saveEdit()) {
                  setConfirm(null)
                  if (after === 'close') {
                    settle('closed') // a no-op when Keep editing already settled it while the Save was in flight
                    onClose?.()
                  }
                }
              },
            },
          ]}
        />
      )}
      <ArtifactConcurrencyDialogs
        studio="doc"
        conflict={cc.conflict}
        busy={cc.busy}
        text={{
          conflictTitle: t('docStudio.conflict.title'),
          conflictBody: cc.conflict?.source === 'tweak' ? t('docStudio.conflict.bodyTweak') : cc.conflict?.source === 'preview' ? t('docStudio.conflict.bodyPreview') : t('docStudio.conflict.body'),
          reload: t('docStudio.conflict.reload'),
          overwrite: t('docStudio.conflict.overwrite'),
          busyTitle: t('docStudio.busy.title'),
          busyBody: t('docStudio.busy.body'),
          busyOk: t('docStudio.busy.ok'),
        }}
        onReload={conflictReload}
        onOverwrite={conflictOverwrite}
        onCloseConflict={() => cc.conflict && cc.setConflict({ ...cc.conflict, open: false })}
        onCloseBusy={() => cc.setBusy(false)}
      />
    </Root>
  )
}
