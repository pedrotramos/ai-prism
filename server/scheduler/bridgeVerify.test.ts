// The bridge verification (design-schedules-jobs.md 5.2, 14.1, probe P6): one fixture per refusal code, built from what the
// Jobs API answers for a job the app SP can read with CAN_MANAGE_RUN (jobs/get; the SP cannot read permissions/jobs, so the ACL
// comes from the bridge's own report).
//
//   node --test server/scheduler/bridgeVerify.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkScriptVersion, verifyAcl, verifyBridge, verifyJob } from './bridgeVerify.ts'
import type { JobSnapshot } from './bridgeVerify.ts'

const OWNER = 'ana@example.com'
const expectation = { ownerEmail: OWNER, appTag: 'ai-prism' }

function goodJob(over: Record<string, unknown> = {}): JobSnapshot {
  return {
    job_id: 777,
    creator_user_name: OWNER,
    run_as_user_name: OWNER,
    settings: {
      name: 'AI Prism · agendamentos (não editar)',
      max_concurrent_runs: 1,
      queue: { enabled: true },
      email_notifications: {}, // the API answers an empty object when none was set (measured, probe P6)
      webhook_notifications: {},
      tags: { ai_prism_kind: 'schedule_bridge', ai_prism_app: 'ai-prism', ai_prism_bridge_version: '1' },
      tasks: [
        {
          task_key: 'bridge',
          max_retries: 0,
          email_notifications: {},
          spark_python_task: { python_file: `/Users/${OWNER}/.ai-prism/bridge.py`, parameters: ['--dispatch-id', '{{job.parameters.dispatch_id}}'] },
        },
      ],
      ...over,
    },
  } as JobSnapshot
}
const withSettings = (over: Record<string, unknown>) => goodJob(over)
const refused = (r: ReturnType<typeof verifyJob>) => (r.ok ? 'ok' : `${r.code}:${r.reason}`)

test('a bridge made the way activation makes it passes', () => {
  assert.deepEqual(verifyJob(goodJob(), expectation), { ok: true })
  assert.deepEqual(verifyAcl({ spLevel: 'CAN_MANAGE_RUN', otherManagers: [] }), { ok: true })
  assert.deepEqual(verifyBridge(goodJob(), { spLevel: 'CAN_MANAGE_RUN', otherManagers: [] }, expectation), { ok: true })
})

test('refusal: a cron, a trigger or a continuous run (the bridge must only run when the app triggers it)', () => {
  assert.equal(refused(verifyJob(withSettings({ schedule: { quartz_cron_expression: '0 0 8 * * ?', timezone_id: 'UTC' } }), expectation)), 'bridge_unverified:schedule_present')
  assert.equal(refused(verifyJob(withSettings({ trigger: { file_arrival: { url: 'abfss://x' } } }), expectation)), 'bridge_unverified:schedule_present')
  assert.equal(refused(verifyJob(withSettings({ continuous: { pause_status: 'UNPAUSED' } }), expectation)), 'bridge_unverified:schedule_present')
})

test('refusal: the SP holds more than CAN_MANAGE_RUN, or somebody else holds CAN_MANAGE', () => {
  for (const spLevel of ['CAN_MANAGE', 'IS_OWNER']) {
    const r = verifyAcl({ spLevel, otherManagers: [] })
    assert.deepEqual(r, { ok: false, code: 'sp_permission_too_broad', reason: 'sp_level' }, spLevel)
  }
  assert.deepEqual(verifyAcl({ spLevel: 'CAN_MANAGE_RUN', otherManagers: ['bob@example.com'] }), { ok: false, code: 'sp_permission_too_broad', reason: 'other_manager' })
})

test('refusal: the SP cannot run the job (a level below CAN_MANAGE_RUN, or none)', () => {
  for (const spLevel of ['CAN_VIEW', 'NONE', '', 'CAN_RUN']) {
    assert.deepEqual(verifyAcl({ spLevel, otherManagers: [] }), { ok: false, code: 'sp_permission_missing', reason: 'sp_level' }, spLevel)
  }
})

test('refusal: the script lives outside the owners .ai-prism folder', () => {
  const at = (python_file: string) => withSettings({ tasks: [{ task_key: 'bridge', max_retries: 0, spark_python_task: { python_file } }] })
  for (const p of [
    '/Workspace/Shared/bridge.py',
    `/Users/bob@example.com/.ai-prism/bridge.py`,
    `/Users/${OWNER}/bridge.py`,
    `/Users/${OWNER}/.ai-prism/../x/bridge.py`,
    `/Users/${OWNER}/.ai-prism-evil/bridge.py`,
    `/Users/${OWNER.toUpperCase()}x/.ai-prism/bridge.py`,
    '/Repos/x/y/bridge.py',
    '',
  ]) {
    assert.equal(refused(verifyJob(at(p), expectation)), 'script_outside_home:path', p)
  }
  // a notebook task is a script outside the contract too
  assert.equal(refused(verifyJob(withSettings({ tasks: [{ task_key: 'b', max_retries: 0, notebook_task: { notebook_path: `/Users/${OWNER}/.ai-prism/bridge` } }] }), expectation)), 'script_outside_home:path')
  // the owner's folder is matched case-insensitively (an email is), and the path is accepted as written
  assert.deepEqual(verifyJob(at(`/Users/${OWNER.toUpperCase()}/.ai-prism/bridge.py`), expectation), { ok: true })
})

test('refusal: the job does not run as its owner', () => {
  assert.equal(refused(verifyJob(Object.assign(goodJob(), { run_as_user_name: 'bob@example.com' }), expectation)), 'not_run_as_owner:run_as')
  assert.equal(refused(verifyJob(Object.assign(goodJob(), { creator_user_name: 'bob@example.com' }), expectation)), 'not_run_as_owner:creator')
  assert.equal(refused(verifyJob(Object.assign(goodJob(), { run_as_user_name: undefined }), expectation)), 'not_run_as_owner:run_as')
  // a service principal as run_as is not the caller
  assert.equal(refused(verifyJob(Object.assign(goodJob(), { run_as_user_name: '0b37e4a8-cbf8-4b07-a325-4164c31be58f' }), expectation)), 'not_run_as_owner:run_as')
  // the caller is compared as an email, not as a prefix
  assert.equal(refused(verifyJob(goodJob(), { ownerEmail: 'ana@example.org', appTag: 'ai-prism' })), 'not_run_as_owner:creator')
})

test('refusal: email notifications (a platform email would name the job to the user)', () => {
  assert.equal(refused(verifyJob(withSettings({ email_notifications: { on_failure: ['ana@example.com'] } }), expectation)), 'bridge_unverified:email_notifications_present')
  assert.equal(refused(verifyJob(withSettings({ email_notifications: { on_start: ['x@y.z'] } }), expectation)), 'bridge_unverified:email_notifications_present')
  assert.equal(refused(verifyJob(withSettings({ email_notifications: { no_alert_for_skipped_runs: true } }), expectation)), 'bridge_unverified:email_notifications_present')
  const task = { task_key: 'bridge', max_retries: 0, email_notifications: { on_failure: ['a@b.c'] }, spark_python_task: { python_file: `/Users/${OWNER}/.ai-prism/bridge.py` } }
  assert.equal(refused(verifyJob(withSettings({ tasks: [task] }), expectation)), 'bridge_unverified:email_notifications_present')
  // empty containers are what the API echoes back when nothing was set: not a refusal
  assert.deepEqual(verifyJob(withSettings({ email_notifications: { on_failure: [], on_start: [] } }), expectation), { ok: true })
})

test('refusal: concurrency, queue, retries, task count and tags are part of the contract', () => {
  assert.equal(refused(verifyJob(withSettings({ max_concurrent_runs: 4 }), expectation)), 'bridge_unverified:max_concurrent_runs')
  assert.equal(refused(verifyJob(withSettings({ queue: { enabled: false } }), expectation)), 'bridge_unverified:queue')
  assert.equal(refused(verifyJob(withSettings({ queue: undefined }), expectation)), 'bridge_unverified:queue')
  const t = goodJob().settings!.tasks![0]
  assert.equal(refused(verifyJob(withSettings({ tasks: [{ ...t, max_retries: 2 }] }), expectation)), 'bridge_unverified:max_retries')
  assert.equal(refused(verifyJob(withSettings({ tasks: [t, { ...t, task_key: 'other' }] }), expectation)), 'bridge_unverified:task_count')
  assert.equal(refused(verifyJob(withSettings({ tasks: [] }), expectation)), 'bridge_unverified:task_count')
  assert.equal(refused(verifyJob(withSettings({ tags: { ai_prism_app: 'ai-prism' } }), expectation)), 'bridge_unverified:tags')
  assert.equal(refused(verifyJob(withSettings({ tags: { ai_prism_kind: 'schedule_bridge', ai_prism_app: 'other-app' } }), expectation)), 'bridge_unverified:tags')
  assert.equal(refused(verifyJob({ job_id: 1 } as JobSnapshot, expectation)), 'bridge_unverified:no_settings')
})

test('the script version: below the minimum is script_outdated', () => {
  assert.deepEqual(checkScriptVersion(1, 1), { ok: true })
  assert.deepEqual(checkScriptVersion(5, 2), { ok: true })
  assert.deepEqual(checkScriptVersion(1, 2), { ok: false, code: 'script_outdated', reason: 'version' })
  for (const v of [0, -1, 1.5, NaN, '2', null]) assert.equal(checkScriptVersion(v as never, 1).ok, false, String(v))
})

test('verifyBridge reports the first thing wrong: the job before the ACL', () => {
  const r = verifyBridge(withSettings({ schedule: { quartz_cron_expression: 'x' } }), { spLevel: 'CAN_MANAGE', otherManagers: [] }, expectation)
  assert.equal(r.ok, false)
  assert.equal((r as { code: string }).code, 'bridge_unverified')
})
