// The readiness part of the admin schedules panel (sched-k4 D2, sched-k6): from GET /api/admin/schedules/settings, what to warn about, whether to say "ready", and whether the
// key-store probe was too slow to give a verdict. A slow probe is neutral ("still checking"), and it REPLACES the ready line: a hung store must not look like a green.

export interface ReadinessAnswer {
  readiness?: { integration: boolean; keyStore: boolean; ready: boolean }
  /** the key-store probe had not answered in time: the server did not refuse, but nobody knows yet */
  readinessSlow?: boolean
}
export interface ReadinessParts {
  warning: { integration: boolean; keyStore: boolean } | null
  ready: boolean
  slow: boolean
}

export function readinessParts(s: ReadinessAnswer): ReadinessParts {
  const r = s.readiness
  const slow = s.readinessSlow === true
  if (!r) return { warning: null, ready: false, slow }
  if (!r.ready) return { warning: { integration: !r.integration, keyStore: !r.keyStore }, ready: false, slow }
  return { warning: null, ready: !slow, slow }
}
