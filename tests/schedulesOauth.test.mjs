// sched-g-t6: scripts/schedules-oauth.sh (the one-time account setup the deploy automates, design §15.7) against a FAKE `databricks`
// CLI. No workspace or account call happens. The invariant under test: the client id, the client secret and the token keys reach the
// CLI on STDIN only (never argv), and are never printed. Also: find-or-create by name is idempotent, drift is reconciled, nothing is
// rotated without --rotate-client-secret, and without an account profile the run ends 0 with the one pt line.
// The .ps1 twin runs the same scenarios when pwsh is available (GitHub's ubuntu runners ship it; locally set PWSH=/path/to/pwsh).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { keyStoreConfig, keyStoreLocation } from '../server/keyStores.ts'
import { BASE_SCOPES, OFFLINE_SCOPES, REFRESH_TTL_MINUTES, SESSION_LIFETIME_MINUTES } from '../shared/schedulesOauth.ts'
import { APP_URL, installFakeCli } from './helpers/fakeAccountCli.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const which = (bin) => {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}
const PWSH = process.env.PWSH || which('pwsh')
const SYSTEM_TOOLS = ['bash', 'sh', 'sed', 'awk', 'mktemp', 'rm', 'dirname', 'cat', 'env', 'python3', 'mkdir', 'grep', 'tr', 'head', 'cp', 'cmp', 'diff', 'sleep']
const PT_LINE = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
// the integration name is PURE ASCII: the Databricks consent page mangles a non-ASCII name (the middle dot showed as "Â·") and refuses the authorization ("Unexpected consent data received")
const NAME = 'AI Prism - ai-prism - agendamentos'
const LEGACY_NAME = 'AI Prism \u00b7 ai-prism \u00b7 agendamentos'
const REDIRECT = `${APP_URL}/api/schedules/grant/callback`
const WANT_SCOPES = [...OFFLINE_SCOPES, ...BASE_SCOPES].sort()

function box() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ai-prism-schoauth-')))
  const fake = installFakeCli(dir)
  for (const tool of SYSTEM_TOOLS) {
    const p = which(tool)
    if (p) symlinkSync(realpathSync(p), path.join(fake.bin, tool))
  }
  // the repo root the script is run from: its own app.yaml + bundle/optional, scripts/ linked
  const work = path.join(dir, 'work')
  mkdirSync(path.join(work, 'bundle', 'optional'), { recursive: true })
  copyFileSync(path.join(ROOT, 'app.yaml'), path.join(work, 'app.yaml'))
  symlinkSync(path.join(ROOT, 'scripts'), path.join(work, 'scripts'))
  return { dir, work, ...fake }
}

function run(b, flavor, args, env = {}) {
  const script = path.join(b.work, 'scripts', 'schedules-oauth.sh')
  if (flavor === 'ps1') args = args.map((x) => ({ '--account-profile': '-AccountProfile', '--rotate-client-secret': '-RotateClientSecret', '--recreate-integration': '-RecreateIntegration', '--catalog': '-Catalog', '--schema': '-Schema', '--key-store': '-KeyStore', '--verify-only': '-VerifyOnly' })[x] || x)
  const base = { PATH: b.bin, HOME: b.dir, FAKE_DIR: b.dir, SCHEDULES_OAUTH_SKIP_VERIFY: '1', LANG: 'C.UTF-8', ...env }
  const r = flavor === 'ps1'
    ? spawnSync(PWSH, ['-NoProfile', '-NonInteractive', '-File', path.join(b.work, 'scripts', 'schedules-oauth.ps1'), ...args], { cwd: b.work, encoding: 'utf8', env: base, timeout: 120_000 })
    : spawnSync(path.join(b.bin, 'bash'), env.BASH_XTRACE === '1' ? ['-x', script, ...args] : [script, ...args], { cwd: b.work, encoding: 'utf8', env: base, timeout: 60_000 })
  const calls = existsSync(b.calls) ? readFileSync(b.calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  const jf = (f, d) => (existsSync(path.join(b.state, f)) ? JSON.parse(readFileSync(path.join(b.state, f), 'utf8')) : d)
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, calls, integrations: jf('integrations.json', []), secrets: jf('secrets.json', {}) }
}
const cmd = (c) => c.argv.join(' ')
// the create goes through the REST `api post` (is_agent is not a typed CLI field); the other verbs through `account custom-app-integration`
const accountCalls = (res, verb) => res.calls.filter((c) => (c.argv[0] === 'account' && c.argv[2] === verb) || (verb === 'create' && c.argv[0] === 'api' && c.argv[1] === 'post'))
const AGENT_NAME = `${NAME} - agent`
const putSecrets = (res) => res.calls.filter((c) => c.argv[0] === 'secrets' && c.argv[1] === 'put-secret')

const SP = '00000000-1111-2222-3333-444444444444' // what the fake `apps get` answers as the app's service principal
// D-6′ (design 15.19.2): the FULL policy, the numbers from shared/schedulesOauth.ts
const POLICY = { access_token_ttl_in_minutes: 60, refresh_token_ttl_in_minutes: REFRESH_TTL_MINUTES, enable_single_use_refresh_tokens: true, absolute_session_lifetime_in_minutes: SESSION_LIFETIME_MINUTES }

// ---- K1b: the key ladder (design §15.20.3). The script's outputs are plain values in the schedules-oauth block of app.yaml, and they must be EXACTLY what
// server/keyStores.ts keyStoreConfig() accepts (K2). ---------------------------------------------------------------------------------------------------------
const BLOCK_RE = /# BEGIN schedules-oauth\r?\n([\s\S]*?)\r?\n\s*# END schedules-oauth/
const ENTRY_RE = /^([ \t]*)(?:# )?- name: (\w+)(\r?\n)\1(?:# )?  value: '([^']*)'/gm
const KEY_ENV = ['SCHEDULES_KEY_STORE', 'SCHEDULES_KEY_SCHEMA', 'SCHEDULES_KEY_SCOPE', 'SCHEDULES_KEY_STORE_REASON']
/** the ENABLED (uncommented) entries of the schedules-oauth block of an app.yaml text */
function blockEnv(text) {
  const m = BLOCK_RE.exec(text)
  assert.ok(m, 'app.yaml has the schedules-oauth block')
  const env = {}
  for (const e of m[1].matchAll(/^[ \t]*- name: (\w+)\r?\n[ \t]*value: '([^']*)'/gm)) env[e[1]] = e[2]
  return env
}
/** an app.yaml text with these entries of the block enabled, exactly as an earlier run would have left it */
function enableBlock(text, values) {
  return text.replace(BLOCK_RE, (whole, inner) => {
    let out = inner
    for (const [name, v] of Object.entries(values)) {
      const before = out
      out = out.replace(new RegExp(`^([ \\t]*)(?:# )?- name: ${name}(\\r?\\n)\\1(?:# )?  value: '[^']*'`, 'm'), (_m, i, nl) => `${i}- name: ${name}${nl}${i}  value: '${v}'`)
      assert.notEqual(out, before, `the block has an entry ${name}`)
    }
    return whole.replace(inner, out)
  })
}
/** what the app would read: TOOLS_* outside the block + the block's values, through K2's parser */
function appConfig(text, app = 'ai-prism') {
  const outside = text.replace(BLOCK_RE, '')
  const val = (n) => new RegExp(`^[ \\t]*- name: ${n}\\r?\\n[ \\t]*value: '([^']*)'`, 'm').exec(outside)?.[1]
  return keyStoreConfig({ TOOLS_CATALOG: val('TOOLS_CATALOG'), TOOLS_SCHEMA: val('TOOLS_SCHEMA'), DATABRICKS_APP_NAME: app, ...blockEnv(text) })
}

for (const flavor of ['sh', 'ps1']) {
  const skip = flavor === 'ps1' && !PWSH && 'pwsh not installed'
  const t = (name, fn) => {
    void test(`[${flavor}] ${name}`, { skip }, () => {
      const b = box()
      try { fn(b, (args, env) => run(b, flavor, args, env)) } finally { rmSync(b.dir, { recursive: true, force: true }) }
    })
  }
  const ARGS = ['--account-profile', 'ACCT', 'WS']
  const appYaml = (b) => readFileSync(path.join(b.work, 'app.yaml'), 'utf8')
  const grantsOf = (res, type, name) => res.calls.filter((c) => c.argv[0] === 'grants' && c.argv[2] === type && c.argv[3] === name)

  t('a first run creates a PUBLIC integration (confidential:false) with the scope allowlist and the zero-ops token policy', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(res.integrations.length, 1)
    const i = res.integrations[0]
    assert.equal(i.name, NAME)
    assert.equal(i.confidential, false)
    assert.deepEqual(i.redirect_urls, [REDIRECT])
    assert.deepEqual([...i.scopes].sort(), WANT_SCOPES)
    assert.equal('user_authorized_scopes' in i, false)
    // absolute 365 d (D-6′): single-use refresh requires it, and the API rejects it unset
    assert.deepEqual(i.token_access_policy, POLICY)
  })

  t('AI agent: the create sends is_agent:true (REST) and the integration is created as an agent; the policy and everything else are unchanged', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    const post = res.calls.filter((c) => c.argv[0] === 'api' && c.argv[1] === 'post')
    assert.equal(post.length, 1)
    assert.match(post[0].argv[2], /^\/api\/2\.0\/accounts\/acct-0001\/oauth2\/custom-app-integrations$/)
    assert.equal(post[0].json.is_agent, true)
    assert.equal(post[0].json.confidential, false)
    assert.deepEqual(post[0].json.redirect_urls, [REDIRECT])
    assert.deepEqual(post[0].json.token_access_policy, POLICY)
    assert.equal(res.integrations[0].is_agent, true)
    assert.equal(res.calls.filter((c) => c.argv[0] === 'account' && c.argv[2] === 'create').length, 0, 'not the typed CLI create: it would drop is_agent')
    assert.ok(res.calls.some((c) => c.argv[0] === 'api' && c.argv[1] === 'get'), 'the answer is verified with a GET')
  })

  t('AI agent: an API that rejects is_agent fails the run with the manual steps and creates nothing', (b, go) => {
    const res = go(ARGS, { FAKE_REJECT_IS_AGENT: '1' })
    assert.notEqual(res.code, 0)
    assert.match(res.out, /rejected the is_agent field/)
    assert.match(res.out, /Settings > App connections/)
    assert.match(res.out, /"AI agent"/)
    assert.ok(res.out.includes(REDIRECT) && res.out.includes(NAME), res.out)
    assert.equal(res.integrations.length, 0)
    assert.doesNotMatch(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m)
  })

  t('AI agent: an API that silently drops is_agent (the GET says false) fails the run and deletes nothing', (b, go) => {
    const res = go(ARGS, { FAKE_IGNORE_IS_AGENT: '1' })
    assert.notEqual(res.code, 0)
    assert.match(res.out, /is_agent=false/)
    assert.equal(accountCalls(res, 'delete').length, 0)
  })

  t('AI agent: a GET that does not report the type only warns', (b, go) => {
    const res = go(ARGS, { FAKE_NO_AGENT_FIELD: '1' })
    assert.equal(res.code, 0, res.out)
    assert.match(res.out, /could not be verified/)
  })

  const STANDARD = (over = {}) => JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: false, is_agent: false, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: POLICY, ...over }])

  t('AI agent: an existing STANDARD integration is kept: a warning with the migration steps, no create, no delete, its client id stays', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), STANDARD())
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.match(res.out, /STANDARD application/)
    assert.match(res.out, /SCHEDULES_OAUTH_RECREATE_AS_AGENT=1/)
    assert.match(res.out, /authorizes? the schedules again|authorize/i)
    assert.equal(accountCalls(res, 'create').length + accountCalls(res, 'delete').length, 0)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-9'/m)
  })

  t('AI agent: an existing agent integration is quiet: no warning, no create', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), STANDARD({ is_agent: true }))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.doesNotMatch(res.out, /STANDARD application/)
    assert.equal(accountCalls(res, 'create').length, 0)
  })

  t('AI agent: an update never sends is_agent', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), STANDARD({ is_agent: true, scopes: ['openid'] }))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    const up = accountCalls(res, 'update')
    assert.equal(up.length, 1)
    assert.equal('is_agent' in up[0].json, false)
  })

  t('AI agent: SCHEDULES_OAUTH_RECREATE_AS_AGENT=1 creates a NEW agent integration under a new name, switches the client id, deletes nothing; a rerun is a no-op', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), STANDARD())
    const res = go(ARGS, { SCHEDULES_OAUTH_RECREATE_AS_AGENT: '1' })
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'delete').length, 0)
    const create = accountCalls(res, 'create')
    assert.equal(create.length, 1)
    assert.equal(create[0].json.name, AGENT_NAME)
    assert.equal(create[0].json.is_agent, true)
    assert.equal(res.integrations.length, 2)
    assert.equal(res.integrations[0].client_id, 'cid-9', 'the old one is untouched')
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-1'/m)
    const again = go(ARGS, { SCHEDULES_OAUTH_RECREATE_AS_AGENT: '1' })
    assert.equal(again.code, 0, again.out)
    assert.equal(accountCalls(again, 'create').length, 1, 'the second run created nothing new (only the first call is counted)')
    assert.equal(again.integrations.length, 2)
    // without the flag the agent twin is still the one in use
    const plain = go(ARGS)
    assert.equal(plain.code, 0, plain.out)
    assert.match(appYaml(b), /value: 'cid-1'/)
  })

  t('no secret exists: nothing on stdin, no secret scope, no client secret or token key anywhere', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(res.calls.filter((c) => c.argv[0] === 'secrets').length, 0, 'the schedules need no workspace secret scope')
    for (const c of res.calls) {
      assert.equal(c.stdinBytes, 0, `${cmd(c)} got stdin`)
      assert.equal(c.argv.some((a) => /string-value|bytes-value|client[_-]secret|token-keys/i.test(a)), false, cmd(c))
    }
    assert.ok(!/secret/i.test(res.out.replace(/UC secrets/g, '')), res.out)
    assert.equal(existsSync(path.join(b.work, 'bundle', 'optional', 'schedules-oauth.yml')), false, 'no bundle secret resources are generated')
  })

  t('the client id (not a secret) is written as a plain app.yaml value; no secret env is enabled', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-1'/m)
    assert.doesNotMatch(appYaml(b), /OAUTH_CONNECTION_CLIENT_SECRET|AI_PRISM_TOKEN_KEYS|valueFrom: 'schedules-oauth/)
    const before = appYaml(b)
    go(ARGS)
    assert.equal(appYaml(b), before)
  })

  t('one-time UC grants to the app SP: USE_CATALOG, USE_SCHEMA and CREATE_SECRET, idempotent', (b, go) => {
    const res = go(['--account-profile', 'ACCT', '--catalog', 'cat1', 'WS'])
    assert.equal(res.code, 0, res.out)
    const cat = grantsOf(res, 'catalog', 'cat1').find((c) => c.argv[1] === 'update')
    const sch = grantsOf(res, 'schema', 'cat1.default').find((c) => c.argv[1] === 'update')
    assert.ok(cat && sch, res.calls.map(cmd).join('\n'))
    const body = (c) => c.json
    assert.deepEqual(body(cat).changes, [{ principal: SP, add: ['USE_CATALOG'] }])
    assert.deepEqual(body(sch).changes, [{ principal: SP, add: ['USE_SCHEMA', 'CREATE_SECRET'] }])
    const n = res.calls.length
    const again = go(['--account-profile', 'ACCT', '--catalog', 'cat1', 'WS'])
    assert.equal(again.code, 0, again.out)
    assert.equal(again.calls.slice(n).filter((c) => c.argv[0] === 'grants' && c.argv[1] === 'update').length, 0, 'a second run grants nothing again')
  })

  t('the schema defaults to `default` (the key ring\'s schema); --schema overrides it', (b, go) => {
    const def = go(['--account-profile', 'ACCT', '--catalog', 'cat1', 'WS'])
    assert.equal(def.code, 0, def.out)
    assert.ok(grantsOf(def, 'schema', 'cat1.default').some((c) => c.argv[1] === 'update'), def.calls.map(cmd).join('\n'))
    assert.equal(grantsOf(def, 'schema', 'cat1.ai_prism').length, 0, 'no grant on the old default schema')
  })

  t('--schema picks the schema, and a re-run grants nothing again', (b, go) => {
    const res = go(['--account-profile', 'ACCT', '--catalog', 'cat1', '--schema', 'custom', 'WS'])
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(grantsOf(res, 'schema', 'cat1.custom').filter((c) => c.argv[1] === 'update').map((c) => c.json.changes), [[{ principal: SP, add: ['USE_SCHEMA', 'CREATE_SECRET'] }]])
    const n = res.calls.length
    const again = go(['--account-profile', 'ACCT', '--catalog', 'cat1', '--schema', 'custom', 'WS'])
    assert.equal(again.code, 0, again.out)
    assert.equal(again.calls.slice(n).filter((c) => c.argv[0] === 'grants' && c.argv[1] === 'update').length, 0)
  })

  t('D-7: when the grant cannot be made the run still ends 0, says UC secrets are unavailable, and does not enable the schedules', (b, go) => {
    const res = go(ARGS, { FAKE_FAIL: 'grants' })
    assert.equal(res.code, 0, res.out)
    assert.match(res.out, /UC secrets/)
    assert.doesNotMatch(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m)
  })

  // ---- the ladder ----------------------------------------------------------------------------------------------------------------------------------------
  const OWNED = 'ai_prism_keys'
  const SCOPE_NAME = 'aiprism-ai-prism-schedule-keys'
  const GRANT_ARGS = ['--account-profile', 'ACCT', '--catalog', 'cat1', 'WS']
  const schemaOwner = (b, full) => JSON.parse(readFileSync(path.join(b.state, 'schemas.json'), 'utf8'))[full]?.owner
  const grantedNothing = (b) => !existsSync(path.join(b.state, 'grants.json')) || Object.values(JSON.parse(readFileSync(path.join(b.state, 'grants.json'), 'utf8'))).every((rows) => rows.length === 0)
  const clientIdOn = (b) => /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m.test(appYaml(b))

  t('rung 1: the CREATE_SECRET grant works -> uc on the app schema; the block says exactly that and K2 reads it back', (b, go) => {
    const res = go(GRANT_ARGS)
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(blockEnv(appYaml(b)), { OAUTH_CONNECTION_CLIENT_ID: 'cid-1', SCHEDULES_KEY_STORE: 'uc' })
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'uc', location: 'ai_prism.default', reason: null })
    assert.match(res.out, /key store: uc/i, 'the deploy prints the chosen backend')
    assert.equal(res.calls.filter((c) => c.argv[0] === 'schemas').length, 0)
  })

  t('rung 3 (rung 2 off, the default): ONLY the privilege-version error moves on -> secret_scope; the deploy grants nothing and creates no scope', (b, go) => {
    const res = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(blockEnv(appYaml(b)), { OAUTH_CONNECTION_CLIENT_ID: 'cid-1', SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: SCOPE_NAME, SCHEDULES_KEY_STORE_REASON: 'privilege_model_1_0' })
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'secret_scope', location: SCOPE_NAME, reason: 'privilege_model_1_0' })
    assert.match(res.out, /key store: secret_scope/i)
    assert.ok(grantedNothing(b), 'rung 3 grants nothing: the app SP creates its own scope')
    assert.equal(res.calls.filter((c) => c.argv[0] === 'schemas' || (c.argv[0] === 'secrets' && c.argv[1] !== 'list-scopes')).length, 0, 'no schema (rung 2 is off), no scope created and no ACL put (the only secrets call is the list-scopes lookup)')
    assert.ok(clientIdOn(b), 'the schedules ARE enabled on the fallback')
  })

  t('rung 2 (behind SCHEDULES_OWNED_SCHEMA_RUNG=1): an app-SP-owned <catalog>.ai_prism_keys; uc with SCHEDULES_KEY_SCHEMA; idempotent', (b, go) => {
    const env = { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1' }
    const res = go(GRANT_ARGS, env)
    assert.equal(res.code, 0, res.out)
    assert.equal(schemaOwner(b, `cat1.${OWNED}`), SP, 'the app SP owns the schema, so it may create secrets without CREATE_SECRET')
    const g = JSON.parse(readFileSync(path.join(b.state, 'grants.json'), 'utf8'))
    assert.deepEqual(g['catalog cat1'], [{ principal: SP, privileges: ['USE_CATALOG'] }])
    assert.ok(!Object.keys(g).some((k) => k.startsWith('schema ')), 'no schema grant at all: ownership is the privilege')
    assert.deepEqual(blockEnv(appYaml(b)), { OAUTH_CONNECTION_CLIENT_ID: 'cid-1', SCHEDULES_KEY_STORE: 'uc', SCHEDULES_KEY_SCHEMA: OWNED, SCHEDULES_KEY_STORE_REASON: 'privilege_model_1_0' })
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'uc', location: `ai_prism.${OWNED}`, reason: 'privilege_model_1_0' })
    // a re-run changes nothing: detection is deterministic, so it probes rung 1 again (a REFUSED grant), then finds the schema and the grant already in place
    const state = () => ['grants.json', 'schemas.json'].map((f) => readFileSync(path.join(b.state, f), 'utf8'))
    const before = state()
    const beforeApp = appYaml(b)
    const n = res.calls.length
    const again = go(GRANT_ARGS, env)
    assert.equal(again.code, 0, again.out)
    const calls = again.calls.slice(n)
    assert.equal(calls.filter((c) => c.argv[0] === 'schemas' && c.argv[1] !== 'get').length, 0, calls.map(cmd).join('\n'))
    assert.deepEqual(state(), before, 'no grant and no owner changed')
    assert.equal(appYaml(b), beforeApp)
    assert.deepEqual(blockEnv(appYaml(b)).SCHEDULES_KEY_SCHEMA, OWNED)
  })

  const RUNG2_CFG = { ok: true, backend: 'uc', location: `ai_prism.${OWNED}`, reason: 'privilege_model_1_0' }

  t('rung 2 UC is not downgraded when a later deploy omits the opt-in flag (QA r1 B1)', (b, go) => {
    const first = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1' })
    assert.equal(first.code, 0, first.out)
    assert.deepEqual(appConfig(appYaml(b)), RUNG2_CFG)
    const second = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(second.code, 0, second.out)
    assert.deepEqual(appConfig(appYaml(b)), RUNG2_CFG)
  })

  t('a rung 2 uc that can no longer be verified (no opt-in) disables the schedules: never secret_scope', (b, go) => {
    assert.equal(go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1' }).code, 0)
    const again = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', FAKE_FAIL: 'schemas' })
    assert.equal(again.code, 0, again.out)
    assert.deepEqual(blockEnv(appYaml(b)), {}, 'disabled, not downgraded')
    assert.ok(!clientIdOn(b))
    assert.match(again.out, /DISABLED/)
  })

  t('rung 2 uc + an explicit --key-store secret_scope: the operator override still moves it', (b, go) => {
    assert.equal(go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1' }).code, 0)
    const res = go([...GRANT_ARGS, '--key-store', 'secret_scope'], { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'secret_scope', location: SCOPE_NAME, reason: 'operator' })
    assert.ok(!('SCHEDULES_KEY_SCHEMA' in blockEnv(appYaml(b))), 'the owned-schema location does not survive the move')
  })

  t('rung 2 failing (the deployer cannot create the schema) falls to rung 3', (b, go) => {
    const res = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1', FAKE_FAIL: 'schemas' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'secret_scope', location: SCOPE_NAME, reason: 'privilege_model_1_0' })
    assert.ok(!('SCHEDULES_KEY_SCHEMA' in blockEnv(appYaml(b))))
  })

  // D-7 stays: every OTHER grant failure disables, and the secret scope is not a way to hide a permission problem
  for (const [label, env] of [
    ['a permission error', { FAKE_GRANT_ERROR: 'PERMISSION_DENIED: User is not an owner of Schema cat1.default' }],
    ['"not applicable" WITHOUT "privilege version"', { FAKE_GRANT_ERROR: 'Privilege CREATE SECRET is not applicable to this entity' }],
    ['a generic failure', { FAKE_FAIL: 'grants' }],
  ]) {
    t(`any other grant failure (${label}) -> disabled (D-7): never secret_scope, never rung 2, even with rung 2 on`, (b, go) => {
      const res = go(GRANT_ARGS, { ...env, SCHEDULES_OWNED_SCHEMA_RUNG: '1' })
      assert.equal(res.code, 0, res.out)
      assert.match(res.out, /UC secrets/)
      assert.deepEqual(blockEnv(appYaml(b)), {}, 'the whole block is commented out')
      assert.equal(res.calls.filter((c) => c.argv[0] === 'schemas' || c.argv[0] === 'secrets').length, 0)
      assert.ok(!clientIdOn(b))
    })
  }

  t('never uc -> secret_scope by itself: with uc already in app.yaml, even the privilege-version error disables instead', (b, go) => {
    writeFileSync(path.join(b.work, 'app.yaml'), enableBlock(appYaml(b), { OAUTH_CONNECTION_CLIENT_ID: 'cid-existing', SCHEDULES_KEY_STORE: 'uc' }))
    const res = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(blockEnv(appYaml(b)), {}, 'disabled, not downgraded')
    assert.equal(res.calls.filter((c) => c.argv[0] === 'schemas').length, 0)
  })

  t('detection is deterministic: after an upgrade the same working copy goes secret_scope -> uc and clears the scope lines', (b, go) => {
    go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(blockEnv(appYaml(b)).SCHEDULES_KEY_STORE, 'secret_scope')
    const res = go(GRANT_ARGS)
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(blockEnv(appYaml(b)), { OAUTH_CONNECTION_CLIENT_ID: 'cid-1', SCHEDULES_KEY_STORE: 'uc' })
  })

  t('--key-store secret_scope (operator): skips detection and every grant; reason operator; K2 reads it back', (b, go) => {
    const res = go(['--key-store', 'secret_scope', ...GRANT_ARGS])
    assert.equal(res.code, 0, res.out)
    assert.equal(res.calls.filter((c) => c.argv[0] === 'grants' || c.argv[0] === 'schemas' || (c.argv[0] === 'secrets' && c.argv[1] !== 'list-scopes')).length, 0)
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'secret_scope', location: SCOPE_NAME, reason: 'operator' })
    assert.ok(clientIdOn(b))
  })

  t('--key-store uc (operator): the grant only, reason operator; on the privilege-version error it disables (no ladder)', (b, go) => {
    const ok = go(['--key-store', 'uc', ...GRANT_ARGS])
    assert.equal(ok.code, 0, ok.out)
    assert.deepEqual(appConfig(appYaml(b)), { ok: true, backend: 'uc', location: 'ai_prism.default', reason: 'operator' })
  })

  t('--key-store uc on a 1.0 metastore: disabled, with no rung 2 and no secret_scope', (b, go) => {
    const res = go(['--key-store', 'uc', ...GRANT_ARGS], { FAKE_PRIV_MODEL_1_0: '1', SCHEDULES_OWNED_SCHEMA_RUNG: '1' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(blockEnv(appYaml(b)), {})
    assert.equal(res.calls.filter((c) => c.argv[0] === 'schemas').length, 0)
  })

  // ---- an app recreated on an existing scope: the new SP has no ACL, so the deploy gives it MANAGE (put-acl only, never a secret) ------------------------
  const putAcls = (res) => res.calls.filter((c) => c.argv[0] === 'secrets' && c.argv[1] === 'put-acl')
  const seedScope = (b, acls = {}) => {
    mkdirSync(b.state, { recursive: true })
    writeFileSync(path.join(b.state, 'scopes.json'), JSON.stringify({ [SCOPE_NAME]: true }))
    writeFileSync(path.join(b.state, 'acls.json'), JSON.stringify({ [SCOPE_NAME]: acls }))
  }
  const aclsOf = (b) => JSON.parse(readFileSync(path.join(b.state, 'acls.json'), 'utf8'))[SCOPE_NAME]

  t('secret_scope on an EXISTING scope: the app SP gets MANAGE via put-acl (no secret touched, no principal printed)', (b, go) => {
    seedScope(b, { 'someone@example.com': 'MANAGE' })
    const res = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(putAcls(res).map((c) => c.argv.slice(2, 5)), [[SCOPE_NAME, SP, 'MANAGE']])
    assert.deepEqual(aclsOf(b), { 'someone@example.com': 'MANAGE', [SP]: 'MANAGE' }, 'other ACLs are never removed')
    assert.equal(res.calls.filter((c) => c.argv[0] === 'secrets' && /secret|delete/.test(c.argv[1]) && c.argv[1] !== 'list-secrets').length, 0, 'no secret is written or deleted')
    assert.equal(res.out.includes(SP), false, 'principal-free messages')
    assert.equal(blockEnv(appYaml(b)).SCHEDULES_KEY_STORE, 'secret_scope')
  })

  t('secret_scope with NO scope yet: no put-acl (the app creates the scope and owns it)', (b, go) => {
    const res = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(res.code, 0, res.out)
    assert.equal(putAcls(res).length, 0)
    assert.equal(blockEnv(appYaml(b)).SCHEDULES_KEY_STORE, 'secret_scope')
  })

  t('secret_scope ACL rerun is idempotent: a second run puts nothing', (b, go) => {
    seedScope(b)
    go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    const n = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(n.code, 0, n.out)
    assert.equal(putAcls(n).length, 1, 'still the one put-acl of the first run: the second run saw MANAGE and skipped')
  })

  t('--key-store secret_scope (operator) also ensures the ACL on an existing scope', (b, go) => {
    seedScope(b)
    const res = go(['--key-store', 'secret_scope', ...GRANT_ARGS])
    assert.equal(res.code, 0, res.out)
    assert.equal(aclsOf(b)[SP], 'MANAGE')
  })

  t('secret_scope: a put-acl failure warns (no principal), leaves the schedules DISABLED and still ends 0 like the other grant failures', (b, go) => {
    seedScope(b)
    const res = go(GRANT_ARGS, { FAKE_PRIV_MODEL_1_0: '1', FAKE_FAIL: 'put-acl' })
    assert.equal(res.code, 0, res.out)
    assert.match(res.out, /secret scope/i)
    assert.match(res.out, /DISABLED/)
    assert.equal(res.out.includes(SP), false)
    assert.deepEqual(blockEnv(appYaml(b)), {}, 'disabled, not enabled')
  })

  t('--key-store with any other value is a usage error and nothing runs', (b, go) => {
    const res = go(['--key-store', 'vault', ...GRANT_ARGS])
    assert.notEqual(res.code, 0)
    assert.equal(res.calls.length, 0)
  })

  t('a scope name K2 would refuse is never written (an app name that cannot form a valid scope disables)', (b, go) => {
    const res = go([...GRANT_ARGS.slice(0, -1), '--app', 'bad name', 'WS'].map((x) => x), { FAKE_PRIV_MODEL_1_0: '1' })
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(blockEnv(appYaml(b)), {}, 'what the parser would reject is not written')
  })

  t('D-7 also disables a previously enabled schedules client id when the grants fail', (b, go) => {
    // enable the block exactly as an earlier run would have left it (only the schedules-oauth block, not the other commented env entries)
    const app = appYaml(b).replace(/(# BEGIN schedules-oauth[\s\S]*?)  # - name: OAUTH_CONNECTION_CLIENT_ID\n  #   value: ''/, "$1  - name: OAUTH_CONNECTION_CLIENT_ID\n    value: 'cid-existing'")
    writeFileSync(path.join(b.work, 'app.yaml'), app)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m)
    const res = go(ARGS, { FAKE_FAIL: 'grants' })
    assert.equal(res.code, 0, res.out)
    assert.match(res.out, /UC secrets/)
    assert.doesNotMatch(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m)
    assert.doesNotMatch(appYaml(b), /cid-existing/)
  })

  t('D-7: once disabled, a later successful run enables the client id again', (b, go) => {
    go(ARGS)
    go(ARGS, { FAKE_FAIL: 'grants' })
    assert.doesNotMatch(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m)
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-1'/m)
  })

  t('a create whose answer has no client id does not claim the integration was not created', (b, go) => {
    go(ARGS)
    const res = go(['--recreate-integration', ...ARGS], { FAKE_CREATE_NO_CLIENT_ID: '1' })
    assert.notEqual(res.code, 0)
    assert.equal(res.integrations.length, 1, 'the integration exists')
    assert.ok(!/NOT created/.test(res.out), res.out)
    assert.match(res.out, /created/i)
  })

  t('a second run is a no-op: no create, update, delete or grant', (b, go) => {
    go(ARGS)
    const n = readFileSync(b.calls, 'utf8').split('\n').filter(Boolean).length
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    const again = res.calls.slice(n)
    assert.equal(again.filter((c) => ['create', 'update', 'delete'].includes(c.argv[2]) || (c.argv[0] === 'grants' && c.argv[1] === 'update')).length, 0, again.map(cmd).join('\n'))
    assert.equal(res.integrations.length, 1)
  })

  t('drift (redirect URL, scopes, policy) is reconciled by one update; nothing is recreated', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: false, redirect_urls: ['https://old.example/cb'], scopes: ['all-apis', 'openid'] }]))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'create').length, 0)
    assert.equal(accountCalls(res, 'update').length, 1)
    assert.deepEqual(res.integrations[0].redirect_urls, [REDIRECT])
    assert.deepEqual([...res.integrations[0].scopes].sort(), WANT_SCOPES)
    assert.deepEqual(res.integrations[0].token_access_policy, POLICY)
  })

  t('a policy-only drift is one update with the full desired policy', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: false, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: { access_token_ttl_in_minutes: 5 } }]))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'update').length, 1)
    assert.deepEqual(res.integrations[0].token_access_policy, POLICY)
  })

  // every update sends the FULL policy (T0 Q-l: a partial one fails with 'TTL of access token cannot be lower than 5 minutes'); drift is detected on all four fields
  for (const field of Object.keys(POLICY)) {
    t(`drift on ${field} alone is one update with the full policy`, (b, go) => {
      const stale = { ...POLICY, [field]: typeof POLICY[field] === 'boolean' ? !POLICY[field] : POLICY[field] + 1 }
      writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: false, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: stale }]))
      const res = go(ARGS)
      assert.equal(res.code, 0, res.out)
      const updates = accountCalls(res, 'update')
      assert.equal(updates.length, 1)
      assert.deepEqual(updates[0].json.token_access_policy, POLICY, 'the update carries all four fields')
      assert.deepEqual(res.integrations[0].token_access_policy, POLICY)
    })
  }

  t('a scopes-only drift still sends the full policy in its update', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: false, redirect_urls: [REDIRECT], scopes: ['openid'], token_access_policy: POLICY }]))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.deepEqual(accountCalls(res, 'update')[0].json.token_access_policy, POLICY)
  })

  t('the create sends the full policy, the canonical scopes and no dashboards.genie', (b, go) => {
    const res = go(ARGS)
    const create = accountCalls(res, 'create')[0]
    assert.deepEqual(create.json.token_access_policy, POLICY)
    assert.ok(!create.json.scopes.includes('dashboards.genie'))
    assert.deepEqual([...create.json.scopes].sort(), WANT_SCOPES)
  })

  t('a CONFIDENTIAL integration of that name is flagged: update cannot flip it, so the run says to recreate it and changes nothing', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: true, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: POLICY }]))
    const res = go(ARGS)
    assert.notEqual(res.code, 0)
    assert.match(res.out, /--recreate-integration|-RecreateIntegration/)
    assert.equal(accountCalls(res, 'delete').length + accountCalls(res, 'create').length, 0)
  })

  t('sched-k5: the integration name is pure ASCII, in the constant and in what the script creates (sh and ps1)', (b, go) => {
    assert.match(NAME, /^[\x20-\x7e]+$/, 'the test constant itself')
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.match(res.integrations[0].name, /^[\x20-\x7e]+$/)
    assert.equal(res.integrations[0].name, NAME)
  })

  const LEGACY = (over = {}) => JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: LEGACY_NAME, confidential: false, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: POLICY, ...over }])

  t('sched-k5: a workspace that still has the legacy "·" integration: it is RECOGNIZED, no second integration is created, nothing is deleted, and the run says to rerun with --recreate-integration because consent fails on that name', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), LEGACY())
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'create').length + accountCalls(res, 'delete').length, 0, 'no second integration, no delete')
    assert.equal(res.integrations.length, 1)
    assert.equal(res.integrations[0].name, LEGACY_NAME, 'left as it was')
    assert.match(res.out, /--recreate-integration|-RecreateIntegration/)
    assert.match(res.out, /consent/i)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-9'/m, 'the legacy integration still serves the existing authorizations')
  })

  t('sched-k5: the legacy integration with drift is still reconciled by one update (never recreated) and still warned about', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), LEGACY({ redirect_urls: ['https://old.example/cb'] }))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'update').length, 1)
    assert.equal(accountCalls(res, 'create').length, 0)
    assert.match(res.out, /--recreate-integration|-RecreateIntegration/)
  })

  t('sched-k5: --recreate-integration on the legacy name deletes it (after the warning) and creates the ASCII-named one', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), LEGACY())
    const res = go(['--recreate-integration', ...ARGS])
    assert.equal(res.code, 0, res.out)
    assert.equal(res.integrations.length, 1)
    assert.equal(res.integrations[0].name, NAME)
    assert.equal(accountCalls(res, 'delete').length, 1)
    assert.match(res.out, /authorize again/i)
  })

  t('sched-k5: both names exist: the ASCII one is used, the legacy one is NOT touched, and the run says it can be deleted', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([
      { integration_id: 'int-8', client_id: 'cid-8', name: LEGACY_NAME, confidential: false, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: POLICY },
      { integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: false, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: POLICY },
    ]))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'create').length + accountCalls(res, 'delete').length, 0)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-9'/m)
    assert.match(res.out, /legacy/i)
    assert.equal(res.integrations.length, 2)
  })

  t('--rotate-client-secret no longer exists', (b, go) => {
    const res = go(['--rotate-client-secret', ...ARGS])
    assert.notEqual(res.code, 0)
    assert.equal(res.calls.length, 0)
  })

  t('--recreate-integration (incident only): the warning comes before the delete, then a new public integration and its client id', (b, go) => {
    go(ARGS)
    const del = go(['--recreate-integration', ...ARGS], { FAKE_FAIL: 'delete' })
    assert.notEqual(del.code, 0)
    assert.match(del.out, /authorize again/i, 'the warning must come before the delete call')
    const res = go(['--recreate-integration', ...ARGS])
    assert.equal(res.code, 0, res.out)
    assert.equal(res.integrations.length, 1)
    assert.equal(res.integrations[0].client_id, 'cid-2')
    assert.equal(res.integrations[0].confidential, false)
    assert.match(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*value: 'cid-2'/m)
  })

  t('--recreate-integration: a create that fails after the delete prints the exact recovery command', (b, go) => {
    go(ARGS)
    const res = go(['--recreate-integration', ...ARGS], { FAKE_FAIL_CREATE_NTH: '2' })
    assert.notEqual(res.code, 0)
    assert.ok(!res.out.includes('SECRET-LEAK-PROBE'), res.out)
    const recover = flavor === 'ps1' ? 'scripts/schedules-oauth.ps1 -AccountProfile ACCT -App ai-prism WS' : 'scripts/schedules-oauth.sh --account-profile ACCT --app ai-prism WS'
    assert.ok(res.out.includes(recover), res.out)
  })

  t('a failed create prints a fixed message, never the CLI output', (b, go) => {
    const res = go(ARGS, { FAKE_FAIL_CREATE_NTH: '1' })
    assert.notEqual(res.code, 0)
    assert.ok(!res.out.includes('SECRET-LEAK-PROBE'), res.out)
    assert.match(res.out, /create.*exit code 1/)
  })

  t('without an account profile: exit 0, the one pt line, no account call, no grant', (b, go) => {
    const res = go(['WS'])
    assert.equal(res.code, 0, res.out)
    assert.ok(res.out.includes(PT_LINE), res.out)
    assert.equal(res.calls.filter((c) => c.argv[0] === 'account' || c.argv[0] === 'secrets' || c.argv[0] === 'grants').length, 0)
  })

  t('an account call that fails stops the run non-zero and enables nothing', (b, go) => {
    const res = go(ARGS, { FAKE_FAIL: 'create' })
    assert.notEqual(res.code, 0)
    assert.doesNotMatch(appYaml(b), /^\s*- name: OAUTH_CONNECTION_CLIENT_ID/m)
  })

  t('--verify-only never prints the token and a failing verify only warns', (b, go) => {
    const res = go(['--verify-only', 'WS'], { SCHEDULES_OAUTH_SKIP_VERIFY: '', SCHEDULES_OAUTH_VERIFY_URL: 'http://127.0.0.1:9' })
    assert.equal(res.code, 0, res.out)
    assert.ok(!res.out.includes('fake-oauth-token-never-printed'))
    assert.match(res.out, /verify/i)
  })
}

test('no secret machinery is left in the scripts or the optional bundle files (zero-ops, design 15.15)', () => {
  for (const f of ['scripts/schedules-oauth.sh', 'scripts/schedules-oauth.ps1']) {
    const text = readFileSync(path.join(ROOT, f), 'utf8')
    assert.doesNotMatch(text, /put-secret|create-scope|token-keys|client-secret|rotate-client-secret|RotateClientSecret/i, f)
  }
  assert.equal(existsSync(path.join(ROOT, 'bundle/optional/schedules-oauth.yml.example')), false)
})

test('app.yaml ships the schedules-oauth block commented out: the client id and the four plain key-store values, no secret', () => {
  const app = readFileSync(path.join(ROOT, 'app.yaml'), 'utf8')
  assert.match(app, /# BEGIN schedules-oauth/)
  assert.match(app, /# END schedules-oauth/)
  const block = app.slice(app.indexOf('# BEGIN schedules-oauth'), app.indexOf('# END schedules-oauth'))
  assert.doesNotMatch(block, /^\s*- name:/m, 'the block must be commented by default')
  for (const n of ['OAUTH_CONNECTION_CLIENT_ID', ...KEY_ENV]) assert.match(block, new RegExp(`# - name: ${n}\\n\\s*#   value: ''`), n)
  assert.doesNotMatch(block, /CLIENT_SECRET|TOKEN_KEYS|valueFrom/)
  assert.deepEqual(blockEnv(app), {}, 'nothing is enabled out of the box')
})

test('the fake account CLI enforces the live policy limits on create AND update (T0 Q-l, design 15.10)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ai-prism-fake-policy-'))
  try {
    const fake = installFakeCli(dir)
    const ok = { access_token_ttl_in_minutes: 60, refresh_token_ttl_in_minutes: 129600, enable_single_use_refresh_tokens: true, absolute_session_lifetime_in_minutes: 525600 }
    const cli = (args) => spawnSync(path.join(fake.bin, 'databricks'), args, { encoding: 'utf8', env: { ...process.env, FAKE_DIR: dir } })
    const create = (p) => cli(['account', 'custom-app-integration', 'create', '--json', JSON.stringify({ name: 'fixture', confidential: false, token_access_policy: p })])
    const update = (p) => cli(['account', 'custom-app-integration', 'update', 'int-1', '--json', JSON.stringify({ token_access_policy: p })])
    assert.equal(create(ok).status, 0, 'a valid policy is accepted (and creates int-1, so the updates below only fail on validation)')
    const { access_token_ttl_in_minutes: _a, ...noAccess } = ok
    const { absolute_session_lifetime_in_minutes: _b, ...noAbsolute } = ok
    const { enable_single_use_refresh_tokens: _c, ...noSingleUse } = ok
    const { refresh_token_ttl_in_minutes: _d, ...noRefresh } = ok
    const bad = {
      'access TTL 4 min': { ...ok, access_token_ttl_in_minutes: 4 },
      'absolute 525601 min': { ...ok, absolute_session_lifetime_in_minutes: 525601 },
      'absolute below refresh TTL': { ...ok, absolute_session_lifetime_in_minutes: 100 },
      'absolute unset with single-use': noAbsolute,
    }
    for (const [name, p] of Object.entries(bad)) {
      assert.notEqual(update(p).status, 0, `update accepted: ${name}`)
      if (name !== 'absolute 525601 min' || true) assert.notEqual(create(p).status, 0, `create accepted: ${name}`)
    }
    // an update must send the FULL policy
    for (const [name, p] of Object.entries({ noAccess, noSingleUse, noRefresh, noAbsolute })) assert.notEqual(update(p).status, 0, `update accepted a partial policy: ${name}`)
    assert.equal(update(ok).status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// K1a parity (design §15.20.6): the schema the script grants on, the schema in app.yaml and the schema the app reads its key ring from are ONE value.
test('parity: the script default (sh and ps1) = app.yaml TOOLS_SCHEMA = keyStoreLocation().schema; same for the catalog', () => {
  const app = readFileSync(path.join(ROOT, 'app.yaml'), 'utf8')
  const yamlValue = (name) => new RegExp(`^\\s*- name: ${name}\\r?\\n\\s*value: '([^']*)'`, 'm').exec(app)?.[1]
  const shText = readFileSync(path.join(ROOT, 'scripts/schedules-oauth.sh'), 'utf8')
  const ps1Text = readFileSync(path.join(ROOT, 'scripts/schedules-oauth.ps1'), 'utf8')
  const shSchema = /^SCHEMA=(\S+)$/m.exec(shText)?.[1]
  const ps1Schema = /\[string\]\$Schema = '([^']+)'/.exec(ps1Text)?.[1]
  const shCatalog = /^CATALOG=(\S+)$/m.exec(shText)?.[1]
  const ps1Catalog = /\[string\]\$Catalog = '([^']+)'/.exec(ps1Text)?.[1]
  const where = keyStoreLocation({ TOOLS_CATALOG: yamlValue('TOOLS_CATALOG'), TOOLS_SCHEMA: yamlValue('TOOLS_SCHEMA') })
  assert.equal(shSchema, ps1Schema)
  assert.equal(shSchema, yamlValue('TOOLS_SCHEMA'))
  assert.equal(shSchema, where.schema)
  assert.equal(shSchema, keyStoreLocation({}).schema, 'and the app\'s own default when app.yaml says nothing')
  assert.equal(shCatalog, ps1Catalog)
  assert.equal(shCatalog, yamlValue('TOOLS_CATALOG'))
  assert.equal(shCatalog, where.catalog)
})
