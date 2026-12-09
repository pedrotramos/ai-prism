// The credential strategies of the A2A client (design-agents §6.6, D52, T10): which token a call carries and which hosts may see it.
//   databricks-obo   the invoker's own Databricks token, ONLY to this workspace's host, its Apps and `databricks:` allowlisted hosts
//   app-credential   a Unity Catalog secret REFERENCE the app's service principal reads at call time (D112), ONLY to that agent's own host; never a Databricks token
//   oauth2-user      T11: until it lands, an agent that needs it answers auth_required
//
//   node --test server/a2aAuth.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { A2aError, a2aConfig } from './a2aGuard.ts'
import { credentialFor } from './a2aAuth.ts'

const USER = ['user', 'tok', Math.random().toString(36).slice(2), 'y'.repeat(12)].join('_')
const SECRET = ['app', 'sec', Math.random().toString(36).slice(2), 'z'.repeat(12)].join('_')
const WS = a2aConfig({ DATABRICKS_WORKSPACE_ID: '1234567890', DATABRICKS_HOST: 'https://dbc-abc.cloud.databricks.com' })
const reader = (value: string | null = SECRET, fail?: string) => ({ calls: [] as string[], async read(ref: string) { this.calls.push(ref); if (fail) throw Object.assign(new Error(fail), { code: fail }); return value as string }, invalidate() {}, async check() {}, size: () => 0 }) as any
const entry = (over: Record<string, unknown> = {}) => ({ slug: 'meu-agente', cardUrl: 'https://agent-1234567890.aws.databricksapps.com/.well-known/agent-card.json', authStrategy: 'databricks-obo', providerId: null, secretRef: null, ...over }) as any
const allows = (c: { allowUrl: (u: URL) => boolean }, u: string) => c.allowUrl(new URL(u))

test('databricks-obo: the invoker token, to this workspace only', async () => {
  const c = await credentialFor(entry(), { userToken: USER, cfg: WS })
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

test('databricks-obo without a user token has none to send (the call fails closed as no_token)', async () => {
  assert.equal((await credentialFor(entry(), { userToken: '', cfg: WS })).token, null)
})

test('app-credential: the UC secret named by the entry, only to that agent\'s own host, never the user token', async () => {
  const e = entry({ authStrategy: 'app-credential', secretRef: 'main.agents.crm_key', cardUrl: 'https://agents.example.com/.well-known/agent-card.json' })
  const r = reader()
  const c = await credentialFor(e, { userToken: USER, cfg: WS, secrets: r })
  assert.deepEqual(r.calls, ['main.agents.crm_key'])
  assert.equal(c.token, SECRET)
  assert.notEqual(c.token, USER)
  assert.equal(c.runsAs, 'app')
  assert.ok(allows(c, 'https://agents.example.com/rpc'))
  assert.ok(!allows(c, 'https://other.example.com/rpc'))
  assert.ok(!allows(c, 'https://169.254.169.254/'))
  assert.ok(c.secrets.includes(SECRET) && !c.secrets.includes(USER))
})

test('app-credential with no reference, or a malformed one, is unsupported_auth and reads nothing', async () => {
  const r = reader()
  for (const secretRef of [null, 'a.b', 'a.b.*']) await assert.rejects(credentialFor(entry({ authStrategy: 'app-credential', secretRef }), { userToken: USER, cfg: WS, secrets: r }), (e: unknown) => e instanceof A2aError && e.code === 'unsupported_auth')
  assert.deepEqual(r.calls, [])
})

test('app-credential: a UC failure is its own code and the user token is never the fallback', async () => {
  for (const f of ['secret_forbidden', 'secret_not_found', 'needs_secret', 'secret_unavailable']) {
    await assert.rejects(credentialFor(entry({ authStrategy: 'app-credential', secretRef: 'main.agents.crm_key' }), { userToken: USER, cfg: WS, secrets: reader(null, f) }), (e: unknown) => (e as { code?: string }).code === f)
  }
})

test('oauth2-user is not available before T11: auth_required, never a fallback to another token', async () => {
  await assert.rejects(credentialFor(entry({ authStrategy: 'oauth2-user', providerId: 'google' }), { userToken: USER, cfg: WS }), (e: unknown) => e instanceof A2aError && e.code === 'auth_required')
})

test('an unknown strategy is refused', async () => {
  await assert.rejects(credentialFor(entry({ authStrategy: 'basic' }), { userToken: USER, cfg: WS }), (e: unknown) => e instanceof A2aError && e.code === 'unsupported_auth')
})
