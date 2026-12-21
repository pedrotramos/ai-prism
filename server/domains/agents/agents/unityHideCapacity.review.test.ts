import test from 'node:test'
import assert from 'node:assert/strict'
import { createUnitySource } from './unitySource.ts'

test('one user’s active 10-minute hide is not evicted by other users’ 403s', async () => {
  let calls = 0
  const source = createUnitySource({
    baseUrl: 'https://workspace.invalid',
    fetchImpl: async () => {
      calls++
      return new Response('{}', { status: 403, headers: { 'content-type': 'application/json' } })
    },
  })
  const opts = { signal: new AbortController().signal, deadline: Date.now() + 60_000, sessionId: null, onProgress() {} }
  const invokeFor = (email: string) => source.invoke(
    { email, groups: [], token: 'qa-token', isAdmin: false, lang: 'en' },
    'unity:serving:agent',
    { message: 'x' },
    opts,
  )

  for (let i = 0; i < 5001; i++) await invokeFor(`user-${i}@example.invalid`)
  const before = calls
  const result = await invokeFor('user-0@example.invalid')

  assert.deepEqual({ calls, state: result.meta.state }, { calls: before, state: 'no_access' })
})
