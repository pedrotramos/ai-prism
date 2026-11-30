// SH4: the studio side of the artifact revision and AI-edit lease (server/lib/artifactRevision.ts).
// Spreadsheets and documents behave like decks (DeckStudio, N6): every save and AI edit names the
// revision it was based on; a stale one answers 409 <kind>_conflict with the current artifact, a
// second simultaneous AI edit answers 409 <kind>_busy before anything is spent.
import { useRef, useState } from 'react'
import { StudioConfirmDialog } from './StudioChrome.tsx'

export type ArtifactKind = 'spreadsheet' | 'document'

export interface ArtifactRequestError extends Error {
  status?: number
  code?: string
  limit?: number
  /** the server's current artifact, on a 409 <kind>_conflict */
  conflict?: unknown
  /** another AI edit holds the artifact right now (409 <kind>_busy) */
  busy?: boolean
}

/**
 * JSON request that keeps what the studios need from an error: `status`, `code`/`limit` (a localized
 * copy by code), `conflict` (the current artifact of a 409 <kind>_conflict) and `busy`.
 */
export async function artifactRequest<T = unknown>(kind: ArtifactKind, method: string, url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (r.ok) return r.json()
  const payload = await r.json().catch(() => null)
  const err: ArtifactRequestError = Object.assign(new Error(payload?.error || `HTTP ${r.status}`), { status: r.status, code: payload?.code, limit: payload?.limit })
  if (r.status === 409 && payload?.code === `${kind}_conflict` && payload[kind]) err.conflict = payload[kind]
  if (r.status === 409 && payload?.code === `${kind}_busy`) err.busy = true
  throw err
}

/** A pending decision after a stale write: `source` says what was refused (a save, or an AI edit). */
export interface ConflictState<T> {
  current: T
  source: 'save' | 'tweak'
  open: boolean
}

/**
 * The revision the working copy is based on (a ref, so tracking it never re-renders or triggers a
 * write), the pending conflict, and the "another AI edit is running" flag.
 */
export function useArtifactConcurrency<T extends { revision?: number }>() {
  const revisionRef = useRef<number | null>(null)
  const conflictRef = useRef<ConflictState<T> | null>(null)
  const [conflict, setConflictState] = useState<ConflictState<T> | null>(null)
  const [busy, setBusy] = useState(false)
  const setConflict = (c: ConflictState<T> | null) => {
    conflictRef.current = c
    setConflictState(c)
  }
  /** Takes the revision of an artifact the server just sent (a load, a save, a reload). */
  const adopt = (a: { revision?: unknown } | null | undefined) => {
    revisionRef.current = Number.isInteger(a?.revision) ? (a!.revision as number) : null
  }
  /** Sorts a request error: true when it was a conflict or a busy answer (handled here). */
  const handle = (err: unknown, source: 'save' | 'tweak'): boolean => {
    const e = err as ArtifactRequestError
    if (e?.conflict) {
      setConflict({ current: e.conflict as T, source, open: true })
      return true
    }
    if (e?.busy) {
      setBusy(true)
      return true
    }
    return false
  }
  return { revisionRef, adopt, conflict, conflictRef, setConflict, busy, setBusy, handle }
}

interface DialogsProps<T> {
  conflict: ConflictState<T> | null
  busy: boolean
  text: { conflictTitle: string; conflictBody: string; reload: string; overwrite: string; busyTitle: string; busyBody: string; busyOk: string }
  onReload: () => void
  onOverwrite: () => void
  onCloseConflict: () => void
  onCloseBusy: () => void
}

/** The two dialogs. A refused AI edit offers only "reload" (the edit runs on the saved copy, so there is nothing of the user's to keep). */
export function ArtifactConcurrencyDialogs<T>({ conflict, busy, text, onReload, onOverwrite, onCloseConflict, onCloseBusy }: DialogsProps<T>) {
  return (
    <>
      {busy && (
        <StudioConfirmDialog
          title={text.busyTitle}
          body={text.busyBody}
          onCancel={onCloseBusy}
          actions={[{ id: 'ok', label: text.busyOk, tone: 'primary', default: true, onClick: onCloseBusy }]}
        />
      )}
      {conflict?.open && (
        <StudioConfirmDialog
          title={text.conflictTitle}
          body={text.conflictBody}
          onCancel={onCloseConflict}
          actions={[
            { id: 'reload', label: text.reload, tone: 'primary', default: true, onClick: onReload },
            ...(conflict.source === 'save' ? [{ id: 'overwrite', label: text.overwrite, tone: 'danger' as const, onClick: onOverwrite }] : []),
          ]}
        />
      )}
    </>
  )
}
