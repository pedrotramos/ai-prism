// The user's display preferences that live server-side (GET/PUT /api/preferences) so they follow the user across devices.
// A tiny external store: the chat messages and the Settings tab read the same value, and a change shows at once, without a reload.
// Default ON; a failed read keeps the default, a failed write puts the previous value back.
import { useSyncExternalStore } from 'react'
import { getJSON, putJSON } from '../api.ts'

export interface Preferences {
  showConfidence: boolean
}

let state: Preferences = { showConfidence: true }
const listeners = new Set<() => void>()
const set = (next: Preferences) => {
  state = next
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** Reads the saved preferences once at boot. Best-effort: any failure leaves the defaults. */
export async function loadPreferences(): Promise<void> {
  try {
    const p = await getJSON<Partial<Preferences>>('/api/preferences')
    if (typeof p?.showConfidence === 'boolean') set({ ...state, showConfidence: p.showConfidence })
  } catch {
    /* keep the defaults */
  }
}

export async function setShowConfidence(value: boolean): Promise<void> {
  const previous = state.showConfidence
  set({ ...state, showConfidence: value })
  try {
    await putJSON('/api/preferences', { showConfidence: value })
  } catch {
    set({ ...state, showConfidence: previous })
  }
}

export function useShowConfidence(): boolean {
  return useSyncExternalStore(subscribe, () => state.showConfidence, () => true)
}
