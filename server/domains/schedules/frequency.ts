// The frequency rule of scheduled tasks (design-schedules-jobs.md 14.6): a schedule fires at most once an hour. It is a hard floor, per schedule; there is no total
// per user (the admin's maxPerUser caps how many schedules a user has). The admin's `minFrequency` can only raise it. Pure: no database, no clock but the argument.

export const MIN_GAP_MINUTES = 60
const WINDOW_DAYS = 7

/** The frequency presets, shortest first ('weekdays' counts as daily). */
const RANK: Record<string, number> = { hourly: 0, daily: 1, weekdays: 1, weekly: 2, monthly: 3 }

/** True when the admin's floor (`hourly` | `daily` | `weekly` | `monthly`) is higher than this frequency, or the frequency is below the hard hourly floor. */
export function frequencyBelowFloor(freq: string, minFrequency: string): boolean {
  const have = RANK[freq]
  if (have === undefined) return true
  return have < (RANK[minFrequency] ?? 0)
}

const FIELD_RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]]

function parseField(src: string, [lo, hi]: [number, number]): Set<number> | null {
  const out = new Set<number>()
  for (const part of src.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part)
    if (!m) return null
    const step = m[2] ? Number(m[2]) : 1
    if (step < 1) return null
    let a = lo
    let b = hi
    if (m[1] !== '*') {
      const [x, y] = m[1]!.split('-')
      a = Number(x)
      b = y === undefined ? (m[2] ? hi : a) : Number(y)
    }
    if (a < lo || b > hi || a > b) return null
    for (let v = a; v <= b; v += step) out.add(v)
  }
  return out.size ? out : null
}

/** The smallest number of minutes between two consecutive fires of a 5-field cron over the next 7 days (UTC), or null when fewer than two fall in the window. NaN: not a cron. */
export function minGapMinutes(cron: string, from: Date = new Date(Date.UTC(2026, 0, 5, 0, 0))): number | null {
  const f = String(cron).trim().split(/\s+/)
  if (f.length !== 5) return Number.NaN
  const sets = f.map((x, i) => parseField(x, FIELD_RANGES[i]!))
  if (sets.some((s) => !s)) return Number.NaN
  const [mi, ho, dom, mon, dow] = sets as Set<number>[]
  const domStar = f[2] === '*'
  const dowStar = f[4] === '*'
  const start = Math.floor(from.getTime() / 60_000)
  let last: number | null = null
  let min: number | null = null
  for (let k = 0; k < WINDOW_DAYS * 1440; k++) {
    const d = new Date((start + k) * 60_000)
    if (!mi!.has(d.getUTCMinutes()) || !ho!.has(d.getUTCHours()) || !mon!.has(d.getUTCMonth() + 1)) continue
    const dayOk = dom!.has(d.getUTCDate())
    const wdOk = dow!.has(d.getUTCDay())
    if (!(domStar || dowStar ? dayOk && wdOk : dayOk || wdOk)) continue
    if (last !== null) min = min === null ? k - last : Math.min(min, k - last)
    last = k
  }
  return min
}

/**
 * True when a requested cadence fires more than once an hour: a sub-hour name (`minutely`, `every_30_minutes`), a sub-hour interval (`everyMinutes`), or a cron
 * whose consecutive fires, over the next 7 days, are ever less than 60 minutes apart. The shape of a valid preset is checked elsewhere (parseCadence).
 */
export function frequencyTooHigh(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const r = raw as Record<string, unknown>
  if (typeof r.cron === 'string') {
    const gap = minGapMinutes(r.cron)
    return gap !== null && !Number.isNaN(gap) && gap < MIN_GAP_MINUTES
  }
  for (const k of ['everyMinutes', 'intervalMinutes']) if (typeof r[k] === 'number' && (r[k] as number) < MIN_GAP_MINUTES) return true
  return typeof r.freq === 'string' && RANK[r.freq] === undefined && /minute|second/i.test(r.freq)
}
