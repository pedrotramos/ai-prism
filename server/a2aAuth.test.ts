// The credential strategies of the A2A client (design-agents §6.6, D52, T10): which token a call carries and which hosts may see it.
//   databricks-obo   the invoker's own Databricks token, ONLY to this workspace's host, its Apps and `databricks:` allowlisted hosts
//   app-credential   a secret the app holds for ONE agent (an app secret resource, opted in by an admin), ONLY to that agent's own host; never a Databricks token
//   oauth2-user      T11: until it lands, an agent that needs it answers auth_required
//
//   node --test server/a2aAuth.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { A2aError, a2aConfig } from './a2aGuard.ts'
import { appCredentialEnvName, credentialFor } from './a2aAuth.ts'

const USER = ['user', 'tok', Math.random().toString(36).slice(2), 'y'.repeat(12)].join('_')
const SECRET = ['app', 'sec', Math.random().toString(36).slice(2), 'z'.repeat(12)].join('_')
const WS = a2aConfig({ DATABRICKS_WORKSPACE_ID: '1234567890', DATABRICKS_HOST: 'https://dbc-abc.cloud.databricks.com' })
const entry = (over: Record<string, unknown> = {}) => ({ slug: 'meu-agente', cardUrl: 'https://agent-1234567890.aws.databricksapps.com/.well-known/agent-card.json', authStrategy: 'databricks-obo', providerId: null, ...over }) as any
const allows = (c: { allowUrl: (u: URL) => boolean }, u: string) => c.allowUrl(new URL(u))

test('databricks-obo: the invoker token, to this workspace only', () => {
  const c = credentialFor(entry(), { userToken: USER, cfg: WS, env: {} })
  assert.equal(c.token, USER)
  assert.equal(c.runsAs, 'invoker')
  assert.ok(allows(c, 'https://agent-1234567890.aws.databricksapps.com/rpc'))
  assert.ok(allows(c, 'https://dbc-abc.cloud.databricks.com/serving-endpoints/x'))
  assert.ok(!allows(c, 'https://agent-999.aws.databricksapps.com/rpc'), 'another workspace\'s App')
  assert.ok(!allows(c, 'https://example.com/rpc'))
  assert.ok(!allows(c, 'https://evil.com/?h=agent-1234567890.aws.databricksapps.com'))
  assert.ok(!allows(c, 'https://agent-1234567890.aws.databricksapps.com.evil.com/rpc'))
  assert.ok(!allows(c, 'http://agent-1234567890.aws.databricksapps.com/rpc'), 'https only')
})

test('databricks-obo without a user token has none to send (the call fails closed as no_token)', () => {
  const c = credentialFor(entry(), { userToken: '', cfg: WS, env: {} })
  assert.equal(c.token, null)
})

test('app-credential: the app\'s secret for THIS agent, only to that agent\'s own host, never the user token', () => {
  const e = entry({ authStrategy: 'app-credential', providerId: 'crm-prod', cardUrl: 'https://agents.example.com/.well-known/agent-card.json' })
  assert.equal(appCredentialEnvName(e), 'A2A_APP_CRED_CRM_PROD')
  const c = credentialFor(e, { userToken: USER, cfg: WS, env: { A2A_APP_CRED_CRM_PROD: SECRET } })
  assert.equal(c.token, SECRET)
  assert.notEqual(c.token, USER)
  assert.equal(c.runsAs, 'app')
  assert.ok(allows(c, 'https://agents.example.com/rpc'))
  assert.ok(!allows(c, 'https://other.example.com/rpc'))
  assert.ok(!allows(c, 'https://example.com/rpc'))
  assert.ok(!allows(c, 'https://169.254.169.254/'), 'the metadata address is never an audience')
  assert.ok(c.secrets.includes(SECRET) && !c.secrets.includes(USER))
})

test('app-credential with no secret configured has no token: nothing is sent, and the user token is not the fallback', () => {
  const e = entry({ authStrategy: 'app-credential', providerId: 'crm-prod', cardUrl: 'https://agents.example.com/card' })
  const c = credentialFor(e, { userToken: USER, cfg: WS, env: {} })
  assert.equal(c.token, null)
  assert.equal(c.runsAs, 'app')
  assert.ok(!JSON.stringify(c.secrets).includes(USER))
})

test('app-credential names its secret by the provider id (a fixed pattern), never by free text', () => {
  assert.equal(appCredentialEnvName(entry({ authStrategy: 'app-credential', providerId: 'a-b_c9' })), 'A2A_APP_CRED_A_B_C9')
  assert.throws(() => appCredentialEnvName(entry({ authStrategy: 'app-credential', providerId: 'PATH; rm' })), (e: unknown) => e instanceof A2aError && e.code === 'unsupported_auth')
  assert.throws(() => appCredentialEnvName(entry({ authStrategy: 'app-credential', providerId: null })), (e: unknown) => e instanceof A2aError && e.code === 'unsupported_auth')
})

test('oauth2-user is not available before T11: auth_required, never a fallback to another token', () => {
  assert.throws(() => credentialFor(entry({ authStrategy: 'oauth2-user', providerId: 'google' }), { userToken: USER, cfg: WS, env: {} }), (e: unknown) => e instanceof A2aError && e.code === 'auth_required')
})

test('an unknown strategy is refused', () => {
  assert.throws(() => credentialFor(entry({ authStrategy: 'basic' }), { userToken: USER, cfg: WS, env: {} }), (e: unknown) => e instanceof A2aError && e.code === 'unsupported_auth')
})
