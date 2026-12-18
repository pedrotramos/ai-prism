// The schedule whose Resume is waiting for an authorization, kept across the SAME-TAB redirect (a blocked popup sends the tab to the platform and back, which destroys the
// page's state). sessionStorage: same origin, same tab, gone when the tab closes; a short life so an old click never resumes anything later. The id is only ever a hint: after the
// return the page calls the owner-scoped resume route, and the server re-checks the owner and the grant (a made-up or foreign id is a 404, never a resume).
const KEY = 'aiprism-schedule-resume-intent'
const TTL_MS = 10 * 60_000
const ID = /^\d{1,18}$/

export function setResumeIntent(id: string, now: number = Date.now()): void {
  try {
    if (ID.test(id)) sessionStorage.setItem(KEY, JSON.stringify({ id, at: now }))
  } catch {
    /* storage refused: the redirect then loses the intent, and she presses Resume again */
  }
}

export function clearResumeIntent(): void {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    /* nothing to clear */
  }
}

/** Reads AND removes the intent (once). null when none, malformed or older than the TTL. */
export function takeResumeIntent(now: number = Date.now()): string | null {
  try {
    const raw = sessionStorage.getItem(KEY)
    sessionStorage.removeItem(KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as { id?: unknown; at?: unknown }
    if (typeof v.id !== 'string' || !ID.test(v.id) || typeof v.at !== 'number' || now - v.at > TTL_MS || now < v.at) return null
    return v.id
  } catch {
    return null
  }
}
