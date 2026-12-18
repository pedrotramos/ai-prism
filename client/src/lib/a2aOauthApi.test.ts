// agents-t11 (QA r1): how the browser opens the authorization window. `noopener` makes window.open return null EVEN WHEN the window opened, so a null
// could not tell "blocked" from "opened": the card showed an error for a working popup. The window is opened WITHOUT noopener and its `opener` is
// nulled at once (the provider's page never reaches back into the app); a null return then means the popup was really blocked.
//
//   node --test client/src/lib/a2aOauthApi.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { openAuthorize } from './a2aOauthApi.ts'

type Call = { url: string; target: string; features: string | undefined }
function withWindow<T>(open: (...a: any[]) => unknown, fn: (calls: Call[]) => T): T {
  const calls: Call[] = []
  const g = globalThis as { window?: unknown }
  const prev = g.window
  g.window = { open: (url: string, target: string, features?: string) => (calls.push({ url, target, features }), open(url, target, features)) }
  try {
    return fn(calls)
  } finally {
    g.window = prev
  }
}

test('a window that opened is a success, opened with no noopener feature, and its opener is cut at once', () => {
  const win: { opener: unknown } = { opener: 'the app' }
  withWindow(() => win, (calls) => {
    assert.equal(openAuthorize('crm', 'a2a:3'), true)
    assert.deepEqual(calls, [{ url: '/api/a2a/oauth/crm/start?agent=a2a%3A3', target: 'aip_a2a_oauth', features: undefined }])
    assert.equal(win.opener, null, 'the provider\'s page can never reach back into the app')
  })
})

test('a popup the browser blocked (null) is the only failure', () => {
  withWindow(() => null, () => assert.equal(openAuthorize('crm', 'a2a:3'), false))
})

test('a window whose opener cannot be written is still a success (it opened)', () => {
  const win = Object.defineProperty({}, 'opener', { set() { throw new Error('no') }, get: () => 'x' })
  withWindow(() => win, () => assert.equal(openAuthorize('crm'), true))
})

test('no valid provider id: nothing is opened', () => {
  withWindow(() => ({}), (calls) => {
    assert.equal(openAuthorize('../x'), false)
    assert.deepEqual(calls, [])
  })
})
