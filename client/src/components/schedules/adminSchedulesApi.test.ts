// sched-t7: the admin schedules client keeps ONE stable code per failure and calls the documented routes.
//   node --test client/src/components/schedules/adminSchedulesApi.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { adminSchedulesApi, AdminSchedulesApiError } from './adminSchedulesApi.ts'

const real = globalThis.fetch
const calls: { url: string; init?: RequestInit }[] = []
function mock(status: number, body: unknown) {
  calls.length = 0
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}
test.afterEach(() => {
  globalThis.fetch = real
})

test('the list builds its query from the filters that are set', async () => {
  mock(200, { items: [], nextCursor: null })
  await adminSchedulesApi.list({ status: 'paused_admin', owner: 'a@example.com', cursor: '' })
  assert.equal(calls[0]!.url, '/api/admin/schedules?status=paused_admin&owner=a%40example.com')
  await adminSchedulesApi.list()
  assert.equal(calls[1]!.url, '/api/admin/schedules')
})

test('pause, resume and the owner variants hit their routes with the documented bodies', async () => {
  mock(200, { ok: true })
  await adminSchedulesApi.pause('7', 'why')
  assert.equal(calls[0]!.url, '/api/admin/schedules/7/pause')
  assert.equal(calls[0]!.init?.body, JSON.stringify({ reason: 'why' }))
  await adminSchedulesApi.resume('7')
  assert.equal(calls[1]!.url, '/api/admin/schedules/7/resume')
  mock(200, { changed: 2 })
  await adminSchedulesApi.pauseOwner('a@example.com', 'x')
  assert.equal(calls[0]!.url, '/api/admin/schedule-owners/pause')
})

test('a failure keeps the status and one stable code; free text and a network error become codes', async () => {
  mock(409, { error: 'not_active', code: 'not_active' })
  await assert.rejects(adminSchedulesApi.pause('7', 'x'), (e: unknown) => e instanceof AdminSchedulesApiError && e.status === 409 && e.code === 'not_active')
  mock(500, { error: 'password authentication failed for user "x"' })
  await assert.rejects(adminSchedulesApi.list(), (e: unknown) => e instanceof AdminSchedulesApiError && e.code === 'internal_error')
  globalThis.fetch = (async () => {
    throw new Error('boom')
  }) as typeof fetch
  await assert.rejects(adminSchedulesApi.settings(), (e: unknown) => e instanceof AdminSchedulesApiError && e.code === 'network')
})
