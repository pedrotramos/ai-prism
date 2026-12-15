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
  cadence_cap: 'schedules.error.cadenceCap',
  not_activated: 'schedules.error.notActivated',
  not_runnable: 'schedules.error.notRunnable',
  schedules_off: 'schedules.error.schedulesOff',
  not_found: 'schedules.error.notFound',
}
export const errorKeyOf = (code: string | undefined): string => (code && ERRORS[code]) || 'schedules.error.generic'

/** Fires in 24 h (the server's cap counts the same way, 48 per user). */
export const fireCountPerDay = (c: { freq: Cadence['freq'] }): number => (c.freq === 'hourly' ? 24 : 1)

export const RUN_STATUS_KEY: Record<string, string> = {
  succeeded: 'schedules.run.succeeded',
  failed: 'schedules.run.failed',
  skipped: 'schedules.run.skipped',
  running: 'schedules.run.running',
  claimed: 'schedules.run.waiting',
  dispatched: 'schedules.run.waiting',
}
export const runStatusKey = (s: string | null | undefined): string => (s && RUN_STATUS_KEY[s]) || 'schedules.run.unknown'

export const FREQUENCIES: Cadence['freq'][] = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly']
