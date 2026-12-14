// A Settings tab with an explicit Save reports its unsaved edits here, so the
// modal can show one always-visible bar in its footer (Save / Discard) and ask
// before anything that would drop them (Done, X, Esc, the scrim, a tab switch).
// The tab keeps its own save/discard handlers: this only surfaces them.
import { createContext, useContext, useEffect, useRef } from 'react'

export interface UnsavedHandle {
  /** true when the draft differs from what is saved */
  dirty: boolean
  /** the tab's existing save handler; resolves true when the edits were persisted */
  save: () => Promise<boolean> | boolean
  /** the tab's existing discard / cancel handler */
  discard: () => void
}

type Report = (handle: UnsavedHandle | null) => void

export const SettingsUnsavedContext = createContext<Report>(() => {})

export function useSettingsUnsaved(handle: UnsavedHandle): void {
  const report = useContext(SettingsUnsavedContext)
  const ref = useRef(handle)
  ref.current = handle
  const dirty = handle.dirty
  useEffect(() => {
    if (!dirty) return undefined
    report({ dirty: true, save: () => ref.current.save(), discard: () => ref.current.discard() })
    return () => report(null)
  }, [dirty, report])
}
