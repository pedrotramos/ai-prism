// The engine guard (sched-g-t4, design-schedules-jobs.md §15.19.3 item 3): the schedule engine, the keep-alive and the key rotation start only inside the deployment
// of record. A local process that shares the database (local dev uses the app's Lakebase) with SCHEDULES_ENABLED=1 would otherwise mint against real grants, mark them
// revoked under another client id, or rotate the shared keys.
//   - DATABRICKS_APP_NAME set (the Apps runtime) and, when SCHEDULES_APP_NAME is configured, equal to it  -> start
//   - SCHEDULES_ENGINE_LOCAL=1 without the Apps runtime, on a database whose app_settings `schedules_non_prod` is true -> start
//   - anything else (including a failed read of the marker) -> refuse, with a fixed reason
export type EngineGuardReason = 'app' | 'local_non_prod' | 'not_the_configured_app' | 'no_app_runtime' | 'database_not_marked_non_prod'

export async function schedulesEngineGuard(o: { env?: Record<string, string | undefined>; nonProd: () => Promise<boolean> }): Promise<{ ok: boolean; reason: EngineGuardReason }> {
  const env = o.env ?? process.env
  const app = String(env.DATABRICKS_APP_NAME ?? '').trim()
  const configured = String(env.SCHEDULES_APP_NAME ?? '').trim()
  if (app && configured && app !== configured) return { ok: false, reason: 'not_the_configured_app' }
  if (app) return { ok: true, reason: 'app' }
  if (env.SCHEDULES_ENGINE_LOCAL !== '1') return { ok: false, reason: 'no_app_runtime' }
  let marked = false
  try {
    marked = (await o.nonProd()) === true
  } catch {
    marked = false // fails closed
  }
  return marked ? { ok: true, reason: 'local_non_prod' } : { ok: false, reason: 'database_not_marked_non_prod' }
}
