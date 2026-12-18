// A Settings tab with an explicit Save reports its unsaved edits here, so the
// modal can show one always-visible bar in its footer (Save / Discard) and ask
// before anything that would drop them (Done, X, Esc, the scrim, a tab switch).
// The tab keeps its own save/discard handlers: this only surfaces them.
//
// Several forms can be dirty at once (Tools hosts three panels), so each caller
// registers under its own key and the modal aggregates them: Save runs every
// dirty form's save in turn (stopping at the first failure), Discard drops all.
import { createContext, useContext, useEffect, useId, useRef } from 'react'

export interface UnsavedHandle {
  /** true when the draft differs from what is saved */
  dirty: boolean
  /** the tab's existing save handler; resolves true when the edits were persisted */
  save: () => Promise<boolean> | boolean
  /** the tab's existing discard / cancel handler */
  discard: () => void
}

export type UnsavedReport = (key: string, handle: UnsavedHandle | null) => void

export const SettingsUnsavedContext = createContext<UnsavedReport>(() => {})

export function useSettingsUnsaved(handle: UnsavedHandle): void {
  const report = useContext(SettingsUnsavedContext)
  const key = useId()
  const ref = useRef(handle)
  ref.current = handle
  const dirty = handle.dirty
  useEffect(() => {
    if (!dirty) return undefined
    report(key, { dirty: true, save: () => ref.current.save(), discard: () => ref.current.discard() })
    return () => report(key, null)
  }, [dirty, report, key])
}

/** Folds the registered handles into the one the modal footer and prompt use. */
export function aggregateUnsaved(handles: UnsavedHandle[]): UnsavedHandle | null {
  if (!handles.length) return null
  return {
    dirty: true,
    save: async () => {
      for (const h of handles) if (!(await h.save())) return false
      return true
    },
    discard: () => handles.forEach((h) => h.discard()),
  }
}
