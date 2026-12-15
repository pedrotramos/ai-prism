// What this process believes about the admin's envelope switch (sched-t7, design-schedules-jobs.md §5.5, §7.1).
// The schedule engine keeps `enabled` in its next-due cache (a boot read, then signals and its own refreshes), so asking costs NO database read. It answers
// false when no engine runs (SCHEDULES_ENABLED off, or not started yet): "off" is the safe answer.
// Callers: the `capability` function of GET /api/schedules/bridge (sched-t4) returns 'admin_off' when this is false and the env flag is on.
let provider: (() => boolean) | null = null
let current: object | null = null

/** The engine registers its cache on start and clears it on stop; `owner` lets a later engine's registration survive an earlier one's stop. */
export function setEnvelopeProvider(fn: (() => boolean) | null, owner?: object): void {
  if (fn === null && owner !== undefined && current !== owner) return
  provider = fn
  current = fn === null ? null : (owner ?? null)
}

/** true when the admin's switch is on, as far as this process's engine knows; false with no engine. No database read. */
export function schedulesEnvelopeEnabled(): boolean {
  return provider ? provider() === true : false
}
