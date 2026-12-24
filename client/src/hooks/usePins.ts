// The caller's pins (F1), shared by every screen that shows a pin button or a pinned-first order: one module-level store, so pinning a
// chat in the sidebar and a project on its page read the same list. Toggling is optimistic and rolls back (with a notice) when the
// server refuses. Pins of this user only: the server scopes GET /api/pins to her (user_pins is owner-only).
import { useEffect, useSyncExternalStore } from 'react'
import { del, getJSON, putJSON } from '../api.ts'
import { applyToggle, isPinned } from '../lib/pins.ts'
import type { Pin, PinKind } from '../lib/pins.ts'
import { pinsResponse } from '../../../shared/contracts/pins.ts'

export type PinFailure = 'limit' | 'generic'

interface Snapshot {
  pins: readonly Pin[]
  loaded: boolean
}

let snap: Snapshot = { pins: [], loaded: false }
let started = false
const listeners = new Set<() => void>()
let notify: ((f: PinFailure) => void) | null = null

const set = (next: Snapshot) => {
  snap = next
  for (const l of listeners) l()
}

/** Where a refused pin is told (the shell wires its toast); one handler at a time. */
export function onPinFailure(fn: ((f: PinFailure) => void) | null): void {
  notify = fn
}

async function loadPins(): Promise<void> {
  started = true
  try {
    const parsed = pinsResponse.safeParse(await getJSON('/api/pins'))
    // a toggle made while the list was loading is newer than the list: keep what the optimistic state already holds
    if (parsed.success) set({ pins: snap.loaded ? snap.pins : mergeLocal(parsed.data.pins), loaded: true })
    else set({ ...snap, loaded: true })
  } catch {
    set({ ...snap, loaded: true }) // no pins is a calm state, never a blocked screen
  }
}

const mergeLocal = (server: readonly Pin[]): readonly Pin[] => {
  const mine = snap.pins.filter((p) => !server.some((s) => s.kind === p.kind && s.ref === p.ref))
  return [...server, ...mine]
}

/** Reads the list again after another tab or device changed it (a sidebar_changed frame): the server's list wins. */
export async function refreshPins(): Promise<void> {
  try {
    const parsed = pinsResponse.safeParse(await getJSON('/api/pins'))
    if (parsed.success) set({ pins: parsed.data.pins, loaded: true })
  } catch {
    // the next frame or focus reload tries again
  }
}

/** Pin (`on`) or unpin one target: the list changes at once and is put back when the server says no. */
async function togglePin(kind: PinKind, id: string | number, on: boolean): Promise<void> {
  const before = snap.pins
  if (isPinned(before, kind, id) === on) return
  set({ pins: applyToggle(before, kind, id, on, new Date().toISOString()), loaded: true })
  const path = `/api/pins/${kind}/${encodeURIComponent(String(id))}`
  try {
    if (on) {
      const r = await putJSON<{ pin: Pin }>(path, {})
      // the server's time is the order's truth
      set({ pins: [...snap.pins.filter((p) => !(p.kind === kind && p.ref === r.pin.ref)), r.pin], loaded: true })
    } else await del(path)
  } catch (e) {
    set({ pins: applyToggle(snap.pins, kind, id, !on, new Date().toISOString()), loaded: true })
    notify?.((e as Error)?.message === 'pin_limit' ? 'limit' : 'generic')
  }
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function usePins() {
  const s = useSyncExternalStore(subscribe, () => snap)
  useEffect(() => {
    if (!started) void loadPins()
  }, [])
  return { pins: s.pins, loaded: s.loaded, isPinned: (kind: PinKind, id: string | number) => isPinned(s.pins, kind, id), toggle: togglePin }
}
