// The engine guard (sched-g-t4, design §15.19.3 item 3): the engine, the keep-alive and the key rotation start only inside the deployment of record, so a local
// process sharing the database can never mint against real rows, invalidate them or rotate the shared keys.
//   node --test server/domains/schedules/engineGuard.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { schedulesEngineGuard } from './engineGuard.ts'

const never = async () => {
  throw new Error('the database must not be read')
}

test('inside the deployment of record (DATABRICKS_APP_NAME is set, and equals SCHEDULES_APP_NAME when that is configured): start, with no database read', async () => {
  assert.deepEqual(await schedulesEngineGuard({ env: { DATABRICKS_APP_NAME: 'ai-prism' }, nonProd: never }), { ok: true, reason: 'app' })
  assert.deepEqual(await schedulesEngineGuard({ env: { DATABRICKS_APP_NAME: 'ai-prism', SCHEDULES_APP_NAME: 'ai-prism' }, nonProd: never }), { ok: true, reason: 'app' })
})

test('another app name than the configured one refuses, and so does a local process without the opt-in; no database read either way', async () => {
  assert.deepEqual(await schedulesEngineGuard({ env: { DATABRICKS_APP_NAME: 'ai-prism-copy', SCHEDULES_APP_NAME: 'ai-prism' }, nonProd: never }), { ok: false, reason: 'not_the_configured_app' })
  assert.deepEqual(await schedulesEngineGuard({ env: {}, nonProd: never }), { ok: false, reason: 'no_app_runtime' })
  assert.deepEqual(await schedulesEngineGuard({ env: { SCHEDULES_ENGINE_LOCAL: '0' }, nonProd: never }), { ok: false, reason: 'no_app_runtime' })
})

test('SCHEDULES_ENGINE_LOCAL=1 starts only on a database that is MARKED non-prod; unmarked, unreadable or marked prod refuses', async () => {
  const env = { SCHEDULES_ENGINE_LOCAL: '1' }
  assert.deepEqual(await schedulesEngineGuard({ env, nonProd: async () => true }), { ok: true, reason: 'local_non_prod' })
  assert.deepEqual(await schedulesEngineGuard({ env, nonProd: async () => false }), { ok: false, reason: 'database_not_marked_non_prod' })
  assert.deepEqual(await schedulesEngineGuard({ env, nonProd: never }), { ok: false, reason: 'database_not_marked_non_prod' }, 'a failed read fails closed')
  assert.deepEqual(await schedulesEngineGuard({ env: { ...env, DATABRICKS_APP_NAME: 'other', SCHEDULES_APP_NAME: 'ai-prism' }, nonProd: async () => true }), { ok: false, reason: 'not_the_configured_app' }, 'the opt-in never overrides a wrong app')
})
