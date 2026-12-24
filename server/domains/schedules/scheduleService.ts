// The owner's side of "Meus agendamentos" as the schedule routes see it: types only, so the route imports no database module (server/domains/schedules/schedule.lint.test.ts).
// The implementation is server/db/schedules.ts, handed to the route by server/domains/schedules/fireWiring.ts.
import type { AgentSchedule } from '../agents/agents/definition.ts'

export interface ScheduleView {
  id: string
  name: string
  prompt: string
  language: string | null
  cadence: AgentSchedule
  status: string
  disabledReason: string | null
  nextRunAt: string | null
  lastRunAt: string | null
  lastRunStatus: string | null
  /** the reason code of the last finished run when it failed (a fixed code, never a message), and its chat; null when there is none */
  lastRunErrorCode: string | null
  lastRunSessionId: string | null
  runCount: number
  /** runs whose chat the owner has not opened */
  unread: number
}
export interface RunView {
  id: string
  slotAt: string
  trigger: string
  status: string
  errorCode: string | null
  sessionId: string | null
  finishedAt: string | null
  unread: boolean
}
export interface SchedulePatch {
  name?: string
  prompt?: string
  cadence?: unknown
}

export interface ScheduleService {
  list(owner: string): Promise<ScheduleView[]>
  update(owner: string, id: string, patch: SchedulePatch): Promise<ScheduleView | null>
  setPaused(owner: string, id: string, paused: boolean): Promise<boolean>
  remove(owner: string, id: string): Promise<boolean>
  runs(owner: string, id: string, page: { limit: number; offset: number }): Promise<{ runs: RunView[]; total: number } | null>
  markOpened(owner: string, sessionId: string): Promise<number>
  unread(owner: string): Promise<string[]>
}
