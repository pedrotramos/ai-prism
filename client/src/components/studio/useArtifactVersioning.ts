// versioning-v4: the version panel's state, shared by the three studios (design-versioning.md §4.8, the V3 ruling's "what the V4 brief must now say").
//  - Opening a version reads it with GET …/versions/:n and the studio renders it read-only, in the same renderer as the head; the head and its working copy are
//    never touched until Restore. The viewed version is state of THIS hook, never written into the studio's head state, so no autosave can carry it to the head.
//  - Save version and Restore send If-Match from the revision store the autosave uses, and adopt the revision the answer carries, so the next autosave is based on it.
//  - A 409 conflict opens the studio's existing conflict dialog (onConflict); a 409 busy enters the lock; a 428 is a client bug (the api logs it; never retried).
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { emitVersionsChanged, onOpenVersionRequest, takePendingOpen } from '../../lib/artifactEvents.ts'
import type { ArtifactVersion, ArtifactVersionMeta } from '../../../../shared/artifactVersions.ts'
import { useArtifactState } from './useArtifactState.ts'
import type { ArtifactStateOptions } from './useArtifactState.ts'
import type { VersionApiError } from './versionsApi.ts'
import { canRestore, canSaveVersion, writeToast } from './versionsLogic.ts'

export interface ArtifactVersioningOptions extends ArtifactStateOptions {
  /** this studio's own conflict dialog: the base moved. (Reload takes the server's head.) */
  onConflict: () => void
  /** whoever may write the head: false for a read-only recipient */
  canEdit?: boolean
  /** hand-editing, an AI preview or a save in flight: nothing to open a version over */
  localEditing?: boolean
}

export function useArtifactVersioning(o: ArtifactVersioningOptions) {
  const { t } = useI18n()
  const st = useArtifactState(o)
  const { api } = st
  const optsRef = useRef(o)
  optsRef.current = o
  const [panelOpen, setPanelOpen] = useState(false)
  const [items, setItems] = useState<ArtifactVersionMeta[]>([])
  const [listState, setListState] = useState<{ loading: boolean; error: boolean }>({ loading: false, error: false })
  const [draftOnList, setDraftOnList] = useState(false)
  const [viewing, setViewing] = useState<ArtifactVersion | null>(null)
  const [viewLoading, setViewLoading] = useState(false)
  const [acting, setActing] = useState<'save' | 'restore' | 'export' | null>(null)
  const [restoreAsk, setRestoreAsk] = useState<number | null>(null)
  const actingRef = useRef(false)
  const idKey = `${o.kind}:${o.artifactId ?? ''}`
  const idKeyRef = useRef(idKey)
  idKeyRef.current = idKey

  const canEdit = o.canEdit !== false
  const draft = st.state?.draft ?? draftOnList
  const headNo = st.state?.versionNo ?? 0

  const loadList = useCallback(async () => {
    const { kind, artifactId } = optsRef.current
    if (artifactId == null) return
    const key = idKeyRef.current
    setListState({ loading: true, error: false })
    try {
      const page = await api.list(kind, artifactId)
      if (key !== idKeyRef.current) return
      setItems(page.items)
      setDraftOnList(page.draft)
      setListState({ loading: false, error: false })
    } catch {
      if (key === idKeyRef.current) setListState({ loading: false, error: true })
    }
  }, [api])

  // another artifact (or a closed studio) starts clean
  useEffect(() => {
    setPanelOpen(false)
    setItems([])
    setViewing(null)
    setRestoreAsk(null)
    setActing(null)
    actingRef.current = false
  }, [idKey, o.open])
  // the list follows the panel, and the head's version: a new sealed version (a save, the chat's commit) shows without reopening
  useEffect(() => {
    if (panelOpen && o.open) void loadList()
  }, [panelOpen, o.open, idKey, st.state?.versionNo, st.state?.draft, loadList])

  const closeVersion = useCallback(() => setViewing(null), [])
  const openVersion = useCallback(
    async (n: number) => {
      const { kind, artifactId } = optsRef.current
      if (artifactId == null) return
      const key = idKeyRef.current
      setViewLoading(true)
      try {
        const v = await api.get(kind, artifactId, n)
        if (key === idKeyRef.current) setViewing(v)
      } catch (e) {
        if (key === idKeyRef.current) optsRef.current.toast?.((e as Error).message || t('versions.loadError'))
      } finally {
        setViewLoading(false)
      }
    },
    [api, t],
  )

  // an older chat card asks for the version it was stamped with
  useEffect(() => {
    if (!o.open || o.artifactId == null) return undefined
    const pending = takePendingOpen(o.kind, o.artifactId)
    if (pending != null) void openVersion(pending)
    return onOpenVersionRequest((d) => {
      if (d.kind === optsRef.current.kind && d.id === String(optsRef.current.artifactId)) {
        takePendingOpen(d.kind, d.id)
        void openVersion(d.n)
      }
    })
  }, [o.open, o.artifactId, o.kind, openVersion])

  /** A refusal of a version write: the conflict dialog, the lock, or a toast. */
  const refused = useCallback(
    (e: unknown): void => {
      const err = e as VersionApiError
      if (err?.conflict) return optsRef.current.onConflict()
      if (err?.busy) return st.noteBusy(err)
      optsRef.current.toast?.(err?.message || t('versions.writeError'))
    },
    [st, t],
  )

  const afterWrite = useCallback(
    async (revision: number) => {
      const { kind, artifactId } = optsRef.current
      optsRef.current.revisionRef.current = revision // the next autosave is based on it, so it never conflicts with itself
      await st.refreshState()
      if (panelOpen) void loadList()
      if (artifactId != null) emitVersionsChanged({ kind, id: artifactId })
    },
    [st, panelOpen, loadList],
  )

  const saveVersion = useCallback(async () => {
    const { kind, artifactId } = optsRef.current
    if (artifactId == null || actingRef.current) return // a double click is one request
    actingRef.current = true
    setActing('save')
    try {
      const r = await api.save(kind, artifactId, optsRef.current.revisionRef.current)
      await afterWrite(r.revision)
      const toast = writeToast('save', r)
      if (toast) (optsRef.current.notify ?? optsRef.current.toast)?.(t(toast.key, toast.vars))
    } catch (e) {
      refused(e)
    } finally {
      actingRef.current = false
      setActing(null)
    }
  }, [api, afterWrite, refused, t])

  const askRestore = useCallback((n: number) => setRestoreAsk(n), [])
  const cancelRestore = useCallback(() => setRestoreAsk(null), [])
  const confirmRestore = useCallback(async () => {
    const n = restoreAsk
    const { kind, artifactId } = optsRef.current
    setRestoreAsk(null)
    if (n == null || artifactId == null || actingRef.current) return
    actingRef.current = true
    setActing('restore')
    try {
      const r = await api.restore(kind, artifactId, n, optsRef.current.revisionRef.current)
      await afterWrite(r.revision)
      setViewing(null)
      await optsRef.current.reloadHead() // the head with the new revision
      const toast = writeToast('restore', r, n)
      if (toast) (optsRef.current.notify ?? optsRef.current.toast)?.(t(toast.key, toast.vars))
    } catch (e) {
      refused(e)
    } finally {
      actingRef.current = false
      setActing(null)
    }
  }, [restoreAsk, api, afterWrite, refused, t])

  /**
   * Export the version on screen. A deck passes `buildOps`, which extracts the paint-ops from THIS version's rendered slides; the others export by GET.
   * Returns the blob and the file's name stem, or null when it failed (a toast says so; a 400 export_slides_mismatch is logged by the api and never retried).
   */
  const exportViewed = useCallback(
    async (opts: { format?: string; buildOps?: () => Promise<unknown[]>; embedFonts?: boolean }): Promise<Blob | null> => {
      const { kind, artifactId } = optsRef.current
      if (!viewing || artifactId == null) return null
      setActing('export')
      try {
        const ops = opts.buildOps ? await opts.buildOps() : undefined
        return await api.exportVersion(kind, artifactId, viewing.versionNo, { format: opts.format, ops, embedFonts: opts.embedFonts })
      } catch {
        optsRef.current.toast?.(t('versions.exportError'))
        return null
      } finally {
        setActing(null)
      }
    },
    [api, viewing, t],
  )

  const locked = st.locked
  return {
    ...st,
    panelOpen,
    setPanelOpen,
    items,
    listState,
    draft,
    headNo,
    viewing,
    viewLoading,
    openVersion,
    closeVersion,
    acting,
    saveVersion,
    canSave: canSaveVersion({ draft, locked, viewing: !!viewing, canEdit }) && !o.localEditing,
    canRestoreViewed: !!viewing && canRestore({ viewedNo: viewing.versionNo, headNo, draft, locked, canEdit }),
    restoreAsk,
    askRestore,
    cancelRestore,
    confirmRestore,
    exportViewed,
    canEdit,
    /** the studio's edit affordances are off: the lock, or an old version on screen */
    readOnly: locked || !!viewing,
  }
}
export type ArtifactVersioning = ReturnType<typeof useArtifactVersioning>
