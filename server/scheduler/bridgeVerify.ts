// Verifies a user's bridge job (design-schedules-jobs.md 5.2, 5.6, 14.1, probe P6). Pure: no I/O, no clock.
//
// Two sources, because of what the app SP can see. With CAN_MANAGE_RUN the SP can read `jobs/get` but NOT `permissions/jobs/<id>`
// (403, measured on lojinha 2026-12-14), so the job's settings are checked by the app and the ACL comes from the bridge's own
// report (activation runs as the owner, who can read it). The self-report can only be wrong in the owner's own disfavour: the
// owner already holds every right over the job.
//
// What is refused, and why each one matters:
//   - a schedule, trigger or continuous run: the job must run only when the app starts it (zero cost idle, D52);
//   - the SP at CAN_MANAGE or above, or another direct manager: whoever can edit the job runs code as the owner (P5);
//   - a script outside /Users/<owner>/.ai-prism/: the code that runs must be the owner's own file (a path the SP cannot write);
//   - creator or run_as not the owner: the run would not be the owner's;
//   - email notifications: a platform email would name the job to the user (14.2);
//   - concurrency, queue, retries, task count, tags: the shape activation creates, so a changed job is noticed.
export type BridgeCode =
  | 'not_run_as_owner'
  | 'sp_permission_too_broad'
  | 'sp_permission_missing'
  | 'script_outside_home'
  | 'script_outdated'
  | 'owner_inactive'
  | 'bridge_missing'
  | 'serverless_unavailable'
  | 'bridge_unverified'

export type VerifyResult = { ok: true } | { ok: false; code: BridgeCode; reason: string }

interface Notifications {
  [key: string]: unknown
}
interface JobTask {
  task_key?: string
  max_retries?: number
  email_notifications?: Notifications
  spark_python_task?: { python_file?: string; parameters?: string[] }
  notebook_task?: { notebook_path?: string }
}
export interface JobSnapshot {
  job_id?: number
  creator_user_name?: string
  run_as_user_name?: string
  settings?: {
    name?: string
    max_concurrent_runs?: number
    queue?: { enabled?: boolean }
    email_notifications?: Notifications
    schedule?: unknown
    trigger?: unknown
    continuous?: unknown
    tags?: Record<string, string>
    tasks?: JobTask[]
  }
}
export interface SelfReportedAcl {
  spLevel: string
  otherManagers: string[]
}
export interface Expectation {
  ownerEmail: string
  /** the value of the ai_prism_app tag on this installation (costTagValue) */
  appTag: string
}

const fail = (code: BridgeCode, reason: string): VerifyResult => ({ ok: false, code, reason })
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

/** True when a notification block names a recipient or turns anything on. The API echoes empty containers when none was set. */
function hasNotifications(n: Notifications | undefined): boolean {
  if (!n || typeof n !== 'object') return false
  return Object.values(n).some((v) => (Array.isArray(v) ? v.length > 0 : v === true || (typeof v === 'string' && v !== '')))
}

/** `/Users/<owner>/.ai-prism/<file>` with a plain file name: no sub-folder, no `..`. The owner segment compares case-insensitively. */
function scriptInHome(path: unknown, ownerEmail: string): boolean {
  if (typeof path !== 'string') return false
  const prefix = `/Users/${ownerEmail}/.ai-prism/`
  if (path.length <= prefix.length || path.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return false
  const file = path.slice(prefix.length)
  return /^[A-Za-z0-9._-]+$/.test(file) && file !== '.' && file !== '..'
}

/** What the app can check by itself, from jobs/get as the SP. */
export function verifyJob(job: JobSnapshot, expect: Expectation): VerifyResult {
  const s = job.settings
  if (!s) return fail('bridge_unverified', 'no_settings')
  if (!same(job.creator_user_name, expect.ownerEmail)) return fail('not_run_as_owner', 'creator')
  if (!same(job.run_as_user_name, expect.ownerEmail)) return fail('not_run_as_owner', 'run_as')
  if (s.schedule != null || s.trigger != null || s.continuous != null) return fail('bridge_unverified', 'schedule_present')
  const tasks = Array.isArray(s.tasks) ? s.tasks : []
  if (hasNotifications(s.email_notifications) || tasks.some((t) => hasNotifications(t.email_notifications))) return fail('bridge_unverified', 'email_notifications_present')
  if (s.max_concurrent_runs !== 1) return fail('bridge_unverified', 'max_concurrent_runs')
  if (s.queue?.enabled !== true) return fail('bridge_unverified', 'queue')
  if (tasks.length !== 1) return fail('bridge_unverified', 'task_count')
  const task = tasks[0]
  if (!task) return fail('bridge_unverified', 'task_count')
  if ((task.max_retries ?? 0) !== 0) return fail('bridge_unverified', 'max_retries')
  if (!scriptInHome(task.spark_python_task?.python_file, expect.ownerEmail)) return fail('script_outside_home', 'path')
  const tags = s.tags ?? {}
  if (tags.ai_prism_kind !== 'schedule_bridge' || tags.ai_prism_app !== expect.appTag) return fail('bridge_unverified', 'tags')
  return { ok: true }
}

/** The ACL the owner reported at registration. */
export function verifyAcl(acl: SelfReportedAcl): VerifyResult {
  if (acl.spLevel === 'CAN_MANAGE' || acl.spLevel === 'IS_OWNER') return fail('sp_permission_too_broad', 'sp_level')
  if (acl.spLevel !== 'CAN_MANAGE_RUN') return fail('sp_permission_missing', 'sp_level')
  if (acl.otherManagers.length > 0) return fail('sp_permission_too_broad', 'other_manager')
  return { ok: true }
}

export function checkScriptVersion(version: unknown, min: number): VerifyResult {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version < min) return fail('script_outdated', 'version')
  return { ok: true }
}

export function verifyBridge(job: JobSnapshot, acl: SelfReportedAcl, expect: Expectation): VerifyResult {
  const j = verifyJob(job, expect)
  return j.ok ? verifyAcl(acl) : j
}
