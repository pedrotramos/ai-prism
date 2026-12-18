// SH4: the studio side of the artifact revision and AI-edit lease (server/lib/artifactRevision.ts).
// Spreadsheets and documents behave like decks (DeckStudio, N6): every save and AI edit names the
// revision it was based on; a stale one answers 409 <kind>_conflict with the current artifact, a
// second simultaneous AI edit answers 409 <kind>_busy before anything is spent.
import { useRef, useState } from 'react'
import { StudioConfirmDialog } from './StudioChrome.tsx'
import { focusablesIn } from '../../lib/useModalDialog.ts'

export type ArtifactKind = 'spreadsheet' | 'document'

export interface ArtifactRequestError extends Error {
  status?: number
  code?: string
  limit?: number
  /** the server's current artifact, on a 409 <kind>_conflict */
  conflict?: unknown
  /** another AI edit holds the artifact right now (409 <kind>_busy) */
  busy?: boolean
  /** on a busy answer: the lease phase, and how long until it lapses (the save queue retries once after it) */
  phase?: 'generating' | 'reviewing'
  retryAfterMs?: number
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
  if (r.status === 409 && payload?.code === `${kind}_busy`) {
    err.busy = true
    // versioning-v2: the lease phase and how long until it lapses; the save queue retries once after it
    if (typeof payload.retryAfterMs === 'number') err.retryAfterMs = payload.retryAfterMs
    if (payload.phase === 'generating' || payload.phase === 'reviewing') err.phase = payload.phase
  }
  throw err
}

/**
 * The error a save throws after `handle` took a conflict or a busy answer: the studio's own message (a conflict, or "another edit is running"), carrying
 * `busy` and `retryAfterMs` so the save queue retries once after the delay the server named (versioning-v2) and nothing else.
 */
export function handledError(err: unknown, conflictMessage: string, busyMessage: string): Error {
  const e = err as ArtifactRequestError
  if (e?.busy) return Object.assign(new Error(busyMessage), { busy: true, retryAfterMs: e.retryAfterMs })
  return new Error(conflictMessage)
}

/**
 * A pending decision after a stale write: `source` says what was refused: a hand-edit `save` (the user's own
 * text, so "keep mine" is a deliberate choice), an accepted AI `preview` (built on the stale base, so
 * overwriting could drop someone else's newer save), or an AI edit (`tweak`).
 */
export interface ConflictState<T> {
  current: T
  source: 'save' | 'preview' | 'tweak'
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
  const handle = (err: unknown, source: ConflictState<T>['source']): boolean => {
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

/**
 * Where focus returns when a concurrency dialog closes and its opener cannot take it back: Accept (a pending save
 * disables it, so focus was on <body> when the dialog opened) while it still exists, else the first control of the
 * studio's AI panel (the preview is gone after Reload), else the studio itself.
 */
export function studioFocusFallback(studio: 'sheet' | 'doc'): Element | null {
  const root = document.querySelector<HTMLElement>(`[data-studio="${studio}"]`)
  if (!root) return null
  const accept = root.querySelector<HTMLElement>('[data-studio-ai-panel] [data-studio-ai-accept]:not([disabled])')
  if (accept) return accept
  const panel = root.querySelector<HTMLElement>('[data-studio-ai-panel]')
  return (panel && focusablesIn(panel)[0]) || root
}

interface DialogsProps<T> {
  conflict: ConflictState<T> | null
  busy: boolean
  text: { conflictTitle: string; conflictBody: string; reload: string; overwrite?: string; busyTitle: string; busyBody: string; busyOk: string }
  onReload: () => void
  onOverwrite?: () => void
  onCloseConflict: () => void
  onCloseBusy: () => void
  /** the studio this dialog belongs to, for the focus fallback on close */
  studio: 'sheet' | 'doc'
}

/** The two dialogs. "Keep mine and overwrite" is offered only for a hand-edit save; a refused AI edit or an AI preview that cannot be saved offers only "reload". */
export function ArtifactConcurrencyDialogs<T>({ conflict, busy, text, onReload, onOverwrite, onCloseConflict, onCloseBusy, studio }: DialogsProps<T>) {
  const returnFocus = () => studioFocusFallback(studio)
  return (
    <>
      {busy && (
        <StudioConfirmDialog
          title={text.busyTitle}
          body={text.busyBody}
          onCancel={onCloseBusy}
          returnFocus={returnFocus}
          actions={[{ id: 'ok', label: text.busyOk, tone: 'primary', default: true, onClick: onCloseBusy }]}
        />
      )}
      {conflict?.open && (
        <StudioConfirmDialog
          title={text.conflictTitle}
          body={text.conflictBody}
          onCancel={onCloseConflict}
          returnFocus={returnFocus}
          actions={[
            { id: 'reload', label: text.reload, tone: 'primary', default: true, onClick: onReload },
            ...(conflict.source === 'save' && text.overwrite ? [{ id: 'overwrite', label: text.overwrite, tone: 'danger' as const, onClick: () => onOverwrite?.() }] : []),
          ]}
        />
      )}
    </>
  )
}
