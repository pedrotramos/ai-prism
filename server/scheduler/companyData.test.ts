// An unattended scheduled run as the app never reaches company data (v2-scope runner-t4, D.6 AC4 + AC5, S12): the guard sits in invokeTool, below
// admission, so a tool injected AFTER admission still throws before any network call. A Wave-4 agent run (also app_sp, no 'schedule' route) is unaffected.
import test from 'node:test'
import assert from 'node:assert/strict'
import { assertCompanyDataAllowed, currentRunRoute, withRunIdentity, SP_NO_COMPANY_DATA } from '../runIdentity.ts'
import { invokeTool } from '../tools.ts'

const inSchedule = <T>(fn: () => T) => withRunIdentity({ runAs: 'app_sp', route: 'schedule' }, fn)

test('the route rides the run identity and is sticky like app_sp', () => {
  assert.equal(currentRunRoute(), null)
  inSchedule(() => {
    assert.equal(currentRunRoute(), 'schedule')
    withRunIdentity({ runAs: 'user' }, () => assert.equal(currentRunRoute(), 'schedule', 'a nested call cannot drop the route'))
  })
})

test('S12/AC4 under route schedule + app_sp a company_data kind throws sp_no_company_data; public_web and none do not', () => {
  inSchedule(() => {
    for (const kind of ['genie', 'genie-one', 'vector-search', 'uc', 'python', 'mcp-external', 'mcp-external-error', 'brand-new-kind']) {
      assert.throws(() => assertCompanyDataAllowed(kind), (e: any) => e.code === SP_NO_COMPANY_DATA, kind)
    }
    for (const kind of ['web-search', 'web-fetch', 'image-gen', 'artifact']) assert.doesNotThrow(() => assertCompanyDataAllowed(kind), kind)
  })
})

test('AC5 a Wave-4 agent run (app_sp, no schedule route) and a user run are unaffected', () => {
  withRunIdentity({ runAs: 'app_sp' }, () => assert.doesNotThrow(() => assertCompanyDataAllowed('genie-one')))
  withRunIdentity({ runAs: 'user' }, () => assert.doesNotThrow(() => assertCompanyDataAllowed('genie-one')))
  assert.doesNotThrow(() => assertCompanyDataAllowed('genie-one'), 'a plain request')
  // a schedule route run as the USER (the catch-up on a visit) may read company data: it carries her own token
  withRunIdentity({ runAs: 'user', route: 'schedule' }, () => assert.doesNotThrow(() => assertCompanyDataAllowed('genie-one')))
})

test('AC4 invokeTool refuses before any network call, even for a tool injected after admission', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    throw new Error('no network in this test')
  }) as typeof fetch
  try {
    for (const resolver of [{ kind: 'genie-one' }, { kind: 'genie', ref: { spaceId: 's', title: 't' } }, { kind: 'vector-search', ref: { indexName: 'a.b.c' } }, { kind: 'uc', ref: { catalog: 'a', schema: 'b', name: 'c' } }, { kind: 'mcp-external', ref: { connectionName: 'a.b.c' } }]) {
      await assert.rejects(async () => inSchedule(() => invokeTool('tok', resolver as never, {}, { email: 'o@test.invalid' } as never)), (e: any) => e.code === SP_NO_COMPANY_DATA, resolver.kind)
    }
    assert.equal(calls, 0, 'zero network calls')
  } finally {
    globalThis.fetch = realFetch
  }
})
