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

// One rule, whatever the order of the answers: the SERVER is the truth, and a local change is only ever optimistic.
//  - `version` counts local changes. A read (boot, or the refetch below) applies only if no local change happened since it started:
//    a stale answer never undoes a newer click.
//  - A successful PUT applies its own answer (unless a newer click took over).
//  - A FAILED PUT restores nothing locally: it asks the server what is saved and applies that (unless a newer click took over).
//    Only when the server cannot be read either does the value go back to what it was before the click.
let version = 0

async function read(): Promise<boolean | null> {
  try {
    const p = await getJSON<Partial<Preferences>>('/api/preferences')
    return typeof p?.showConfidence === 'boolean' ? p.showConfidence : null
  } catch {
    return null
  }
}

/** Reads the saved preferences once at boot. Best-effort: any failure leaves the defaults. */
export async function loadPreferences(): Promise<void> {
  const started = version
  const saved = await read()
  if (version === started && saved !== null) set({ ...state, showConfidence: saved })
}

export async function setShowConfidence(value: boolean): Promise<void> {
  const previous = state.showConfidence
  const mine = ++version
  set({ ...state, showConfidence: value })
  try {
    const saved = await putJSON<Partial<Preferences>>('/api/preferences', { showConfidence: value })
    if (version === mine && typeof saved?.showConfidence === 'boolean') set({ ...state, showConfidence: saved.showConfidence })
  } catch {
    const saved = await read()
    if (version !== mine) return // an even newer click owns the value now
    set({ ...state, showConfidence: saved ?? previous })
  }
}

export function useShowConfidence(): boolean {
  return useSyncExternalStore(subscribe, () => state.showConfidence, () => true)
}
