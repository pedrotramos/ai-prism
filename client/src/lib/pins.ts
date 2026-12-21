// The pure part of pins (F1): which items are pinned, the pinned-first order, the optimistic toggle, dropping a pin whose target is gone, and the
// sidebar's "Fixados" grouping. No React, no fetch (hooks/usePins.ts uses it). A pin is { kind, ref, pinnedAt }; ref is the id as a string.
import type { Pin, PinKind } from '../../../shared/contracts/pins.ts'

export type { Pin, PinKind }

/** The reference of an item as a pin stores it: ids are strings ('5'); an agent key or an artifact ('deck:4') is already one. */
export const ref = (_kind: PinKind, id: string | number): string => String(id)

export const isPinned = (pins: readonly Pin[], kind: PinKind, id: string | number): boolean => {
  const r = ref(kind, id)
  return pins.some((p) => p.kind === kind && p.ref === r)
}

const byNewest = (a: Pin, b: Pin) => (a.pinnedAt < b.pinnedAt ? 1 : a.pinnedAt > b.pinnedAt ? -1 : 0)

/** The pins of one kind, most recently pinned first. */
export const pinsOf = (pins: readonly Pin[], kind: PinKind): Pin[] => pins.filter((p) => p.kind === kind).sort(byNewest)

/** `items` with the pinned ones on top (newest pin first); the rest keep their order. */
export function pinnedFirst<T>(items: readonly T[], kind: PinKind, idOf: (item: T) => string | number, pins: readonly Pin[]): T[] {
  const rank = new Map(pinsOf(pins, kind).map((p, i) => [p.ref, i]))
  const top: { item: T; at: number }[] = []
  const rest: T[] = []
  for (const item of items) {
    const at = rank.get(String(idOf(item)))
    if (at === undefined) rest.push(item)
    else top.push({ item, at })
  }
  return [...top.sort((a, b) => a.at - b.at).map((x) => x.item), ...rest]
}

/** The pins after pinning (`on`) or unpinning one target; a new array, idempotent per direction. */
export function applyToggle(pins: readonly Pin[], kind: PinKind, id: string | number, on: boolean, now: string): Pin[] {
  const r = ref(kind, id)
  const without = pins.filter((p) => !(p.kind === kind && p.ref === r))
  if (!on) return without.length === pins.length ? [...pins] : without
  return isPinned(pins, kind, id) ? [...pins] : [...without, { kind, ref: r, pinnedAt: now }]
}

/** The refs the viewer still has, per kind that has a complete list on the client; a kind absent here is left alone (artifacts load page by page). */
export interface LiveRefs {
  chat?: ReadonlySet<string>
  project?: ReadonlySet<string>
  agent?: ReadonlySet<string>
}

/** The pins whose target the viewer still has. The server already filters chats, projects and artifacts; this covers a list that changed since. */
export const dropDangling = (pins: readonly Pin[], live: LiveRefs): Pin[] => pins.filter((p) => !live[p.kind as keyof LiveRefs] || live[p.kind as keyof LiveRefs]!.has(p.ref))

/** The sidebar's split: pinned chats and projects (newest pin first), and the chats that stay in their own groups (a pinned chat is not shown twice). */
export function groupChatsForSidebar<S extends { id: string | number }, P extends { id: string | number }>(sessions: readonly S[], projects: readonly P[], pins: readonly Pin[]) {
  const chatRank = new Map(pinsOf(pins, 'chat').map((p, i) => [p.ref, i]))
  const projectRank = new Map(pinsOf(pins, 'project').map((p, i) => [p.ref, i]))
  const pinnedChats = sessions.filter((s) => chatRank.has(String(s.id))).sort((a, b) => chatRank.get(String(a.id))! - chatRank.get(String(b.id))!)
  const pinnedProjects = projects.filter((p) => projectRank.has(String(p.id))).sort((a, b) => projectRank.get(String(a.id))! - projectRank.get(String(b.id))!)
  const rest = sessions.filter((s) => !chatRank.has(String(s.id)))
  return { pinnedChats, pinnedProjects, rest }
}

/** The "Fixados" group is shown only when at least one chat or project is pinned and still there. */
export const hasSidebarPins = (g: { pinnedChats: readonly unknown[]; pinnedProjects: readonly unknown[] }): boolean => g.pinnedChats.length + g.pinnedProjects.length > 0
