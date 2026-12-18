// "Meus agendamentos": the pure helpers of the page (sched-t5). Copy comes from the catalog (schedules.*), never from here.

export interface Cadence {
  freq: 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly'
  minute: number
  hour?: number
  weekday?: number
  monthday?: number
  tz: string
}
export type ScheduleStatus = 'active' | 'paused_user' | 'paused_admin' | 'paused_system'
type T = (key: string, vars?: Record<string, string | number>) => string

const pad = (n: number | undefined) => String(n ?? 0).padStart(2, '0')
export const timeOf = (c: Pick<Cadence, 'hour' | 'minute'>) => `${pad(c.hour)}:${pad(c.minute)}`

/** "Every day at 08:00", never a cron string. */
export function cadenceLabel(c: Cadence, t: T): string {
  switch (c.freq) {
    case 'hourly':
      return t('schedules.cadence.hourly', { minute: c.minute })
    case 'weekdays':
      return t('schedules.cadence.weekdays', { time: timeOf(c) })
    case 'weekly':
      return t('schedules.cadence.weekly', { day: t(`schedules.weekday.${c.weekday ?? 0}`), time: timeOf(c) })
    case 'monthly':
      return t('schedules.cadence.monthly', { day: c.monthday ?? 1, time: timeOf(c) })
    default:
      return t('schedules.cadence.daily', { time: timeOf(c) })
  }
}

/** The proposal card's frequency line: "A cada hora" (minute 0 needs no words), the other presets as in the page. The zone is said once, in the next-run line. */
export function proposalCadenceLine(c: Cadence, t: T): string {
  return c.freq === 'hourly' && !c.minute ? t('schedules.freq.hourly') : cadenceLabel(c, t)
}

/** the zone's calendar day number, to tell today from tomorrow in the SCHEDULE's zone and not the browser's */
const dayNumber = (d: Date, tz: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(d).map((x) => [x.type, x.value]))
  return Math.floor(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86400000)
}
/** "horário de Brasília", "Brasilia Time": Intl's generic zone name without the standard/daylight qualifier, which means nothing to the reader. */
function zoneName(d: Date, tz: string, locale: string): string {
  const name = (style: 'longGeneric' | 'long') => new Intl.DateTimeFormat(locale, { timeZone: tz, timeZoneName: style }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value ?? ''
  let n = name('longGeneric')
  if (!n || /^(GMT|UTC)[+-−]/.test(n)) n = name('long')
  n = n.replace(/\s+(?:padr[ãa]o|standard|est[áa]ndar)\b/i, '').replace(/\s+/g, ' ').trim()
  // pt and es write the name in lower case inside the parentheses ("horário de Brasília"); en keeps its own ("Brasilia Time")
  return /^(pt|es)/i.test(locale) ? n.charAt(0).toLocaleLowerCase(locale) + n.slice(1) : n
}
/**
 * §15.5: "hoje às 15:00 (horário de Brasília)". The relative day ("hoje", "amanhã"; a weekday and date further out), the time and a human zone name, from Intl in the
 * user's locale and the schedule's zone. `withZone: false` drops the parentheses (the "Agendado. Próxima execução hoje às 15:00" line). Never throws: a zone Intl cannot read
 * is shown by its id.
 */
export function nextRunText(iso: string, tz: string, locale: string, t: T, now: Date = new Date(), withZone = true): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  let zone = tz || 'UTC'
  let loc = locale || 'en'
  try {
    new Intl.DateTimeFormat(loc, { timeZone: zone })
  } catch {
    try {
      new Intl.DateTimeFormat(loc)
      zone = 'UTC'
    } catch {
      loc = 'en'
      zone = 'UTC'
    }
  }
  const time = new Intl.DateTimeFormat(loc, { timeZone: zone, hour: /^en/i.test(loc) ? 'numeric' : '2-digit', minute: '2-digit' }).format(at)
  const diff = dayNumber(at, zone) - dayNumber(now, zone)
  let day: string
  if (diff === 0 || diff === 1) day = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' }).format(diff, 'day')
  else day = new Intl.DateTimeFormat(loc, { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long' }).format(at)
  const zoneLabel = tz === zone ? zoneName(at, zone, loc) : tz
  return withZone ? t('schedules.proposal.when', { day, time, zone: zoneLabel }) : t('schedules.proposal.whenNoZone', { day, time })
}

export interface StateInfo {
  key: string
  canPause: boolean
  canResume: boolean
  canEdit: boolean
  /** an administrator's pause: shown, never changed from here */
  readOnly: boolean
}
export function scheduleState(status: string): StateInfo {
  switch (status) {
    case 'active':
      return { key: 'schedules.state.active', canPause: true, canResume: false, canEdit: true, readOnly: false }
    case 'paused_admin':
      return { key: 'schedules.state.pausedAdmin', canPause: false, canResume: false, canEdit: false, readOnly: true }
    case 'paused_system':
      return { key: 'schedules.state.pausedSystem', canPause: false, canResume: true, canEdit: true, readOnly: false }
    default:
      return { key: 'schedules.state.pausedUser', canPause: false, canResume: true, canEdit: true, readOnly: false }
  }
}

/** "Executar agora" needs an active schedule (a paused one is skipped at the fire) and an activated bridge. */
export const canRunNow = (status: string, bridge: string): boolean => status === 'active' && bridge === 'active'

const ERRORS: Record<string, string> = {
  run_pending: 'schedules.error.runPending',
  admin_paused: 'schedules.error.adminPaused',
  frequency_too_high: 'schedules.error.frequencyTooHigh',
  frequency_below_floor: 'schedules.error.frequencyBelowFloor',
  not_activated: 'schedules.error.notActivated',
  not_runnable: 'schedules.error.notRunnable',
  schedules_off: 'schedules.error.schedulesOff',
  not_found: 'schedules.error.notFound',
  grant_required: 'schedules.resume.stillPaused',
}
export const errorKeyOf = (code: string | undefined): string => (code && ERRORS[code]) || 'schedules.error.generic'

export const RUN_STATUS_KEY: Record<string, string> = {
  succeeded: 'schedules.run.succeeded',
  failed: 'schedules.run.failed',
  skipped: 'schedules.run.skipped',
  running: 'schedules.run.running',
  claimed: 'schedules.run.waiting',
  dispatched: 'schedules.run.waiting',
}
export type RunTone = 'success' | 'failed' | 'neutral'
/** The dot's tone: green for a success, red for a failure; skipped, running, waiting and anything a newer server adds are neutral (the word says which). */
export const runTone = (s: string | null | undefined): RunTone => (s === 'succeeded' ? 'success' : s === 'failed' ? 'failed' : 'neutral')

const REASON_KEY: Record<string, string> = {
  not_authorized: 'schedules.reason.authorization',
  token_expired: 'schedules.reason.authorization',
  app_access_revoked: 'schedules.reason.authorization',
  app_access_check_failed: 'schedules.reason.authorization',
  sp_no_user_credentials: 'schedules.reason.authorization',
  cost_cap: 'schedules.reason.cost',
  turn_limit: 'schedules.reason.turnLimit',
  timeout: 'schedules.reason.timeout',
  dispatch_timeout: 'schedules.reason.timeout',
  gateway_error: 'schedules.reason.service',
  sp_unavailable: 'schedules.reason.service',
  db_error: 'schedules.reason.service',
  lease_lost: 'schedules.reason.service',
  lease_expired: 'schedules.reason.service',
  turn_start_failed: 'schedules.reason.service',
  turn_failed: 'schedules.reason.service',
  shutdown: 'schedules.reason.service',
  cancelled: 'schedules.reason.service',
  tool_not_admitted: 'schedules.reason.notAllowed',
  model_not_allowed: 'schedules.reason.notAllowed',
  sp_model_denied: 'schedules.reason.notAllowed',
  approval_expired: 'schedules.reason.notAllowed',
  approval_changed: 'schedules.reason.notAllowed',
}
/** The catalog key of a failure's reason: one of a few fixed sentences in the user's language. The raw code is never shown and an unknown one is "unknown". */
export const runReasonKey = (code: string | null | undefined): string => (typeof code === 'string' && Object.hasOwn(REASON_KEY, code) ? REASON_KEY[code]! : 'schedules.reason.unknown')

/** own properties only: '__proto__', 'constructor' and the like are not statuses */
export const runStatusKey = (s: string | null | undefined): string => (typeof s === 'string' && Object.hasOwn(RUN_STATUS_KEY, s) ? RUN_STATUS_KEY[s]! : 'schedules.run.unknown')

export const FREQUENCIES: Cadence['freq'][] = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly']
