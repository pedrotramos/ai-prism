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

// Bumped by every local change. A boot read that started before a change must not overwrite it: the user's click (and its PUT) is newer
// than whatever the GET saw, so a late GET answer is dropped once `version` moved.
let version = 0

/** Reads the saved preferences once at boot. Best-effort: any failure leaves the defaults; a toggle made meanwhile wins. */
export async function loadPreferences(): Promise<void> {
  const started = version
  try {
    const p = await getJSON<Partial<Preferences>>('/api/preferences')
    if (version === started && typeof p?.showConfidence === 'boolean') set({ ...state, showConfidence: p.showConfidence })
  } catch {
    /* keep the defaults */
  }
}

export async function setShowConfidence(value: boolean): Promise<void> {
  const previous = state.showConfidence
  const mine = ++version
  set({ ...state, showConfidence: value })
  try {
    const saved = await putJSON<Partial<Preferences>>('/api/preferences', { showConfidence: value })
    // the PUT answer is the source of truth, unless a newer change already took over
    if (version === mine && typeof saved?.showConfidence === 'boolean') set({ ...state, showConfidence: saved.showConfidence })
  } catch {
    if (version === mine) set({ ...state, showConfidence: previous })
  }
}

export function useShowConfidence(): boolean {
  return useSyncExternalStore(subscribe, () => state.showConfidence, () => true)
}
