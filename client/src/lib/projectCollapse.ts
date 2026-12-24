// fb-sidebar (feedback 13): which project groups of the sidebar are folded to their title. Kept per browser in localStorage as a JSON array of project
// ids (collapsed ones only, so a new project starts open). Pure over a Storage-like; a broken or unavailable store means "all open", never an error.
export const COLLAPSE_KEY = 'aip.sidebar.collapsedProjects'

interface StoreLike {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
}

export function loadCollapsed(store: StoreLike | null | undefined): Set<string> {
  try {
    const raw = store?.getItem(COLLAPSE_KEY)
    const v: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveCollapsed(store: StoreLike | null | undefined, ids: ReadonlySet<string>): void {
  try {
    store?.setItem(COLLAPSE_KEY, JSON.stringify([...ids]))
  } catch {
    // private mode or a full quota: the fold lasts for this page only
  }
}

/** The set with one project folded or opened; a new set. */
export function toggleCollapsed(ids: ReadonlySet<string>, projectId: string | number): Set<string> {
  const next = new Set(ids)
  const k = String(projectId)
  if (!next.delete(k)) next.add(k)
  return next
}
