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
import { BASE_SCOPES, OFFLINE_SCOPES } from '../shared/schedulesOauth.ts'
import { APP_URL, installFakeCli } from './helpers/fakeAccountCli.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const which = (bin) => {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}
const PWSH = process.env.PWSH || which('pwsh')
const SYSTEM_TOOLS = ['bash', 'sh', 'sed', 'awk', 'mktemp', 'rm', 'dirname', 'cat', 'env', 'python3', 'mkdir', 'grep', 'tr', 'head', 'cp', 'cmp', 'diff', 'sleep']
const PT_LINE = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
const NAME = 'AI Prism · ai-prism · agendamentos'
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
  copyFileSync(path.join(ROOT, 'bundle/optional/schedules-oauth.yml.example'), path.join(work, 'bundle/optional/schedules-oauth.yml.example'))
  return { dir, work, ...fake }
}

function run(b, flavor, args, env = {}) {
  const script = path.join(b.work, 'scripts', 'schedules-oauth.sh')
  if (flavor === 'ps1') args = args.map((x) => ({ '--account-profile': '-AccountProfile', '--rotate-client-secret': '-RotateClientSecret', '--verify-only': '-VerifyOnly' })[x] || x)
  const base = { PATH: b.bin, HOME: b.dir, FAKE_DIR: b.dir, SCHEDULES_OAUTH_SKIP_VERIFY: '1', LANG: 'C.UTF-8', ...env }
  const r = flavor === 'ps1'
    ? spawnSync(PWSH, ['-NoProfile', '-NonInteractive', '-File', path.join(b.work, 'scripts', 'schedules-oauth.ps1'), ...args], { cwd: b.work, encoding: 'utf8', env: base, timeout: 120_000 })
    : spawnSync(path.join(b.bin, 'bash'), env.BASH_XTRACE === '1' ? ['-x', script, ...args] : [script, ...args], { cwd: b.work, encoding: 'utf8', env: base, timeout: 60_000 })
  const calls = existsSync(b.calls) ? readFileSync(b.calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  const jf = (f, d) => (existsSync(path.join(b.state, f)) ? JSON.parse(readFileSync(path.join(b.state, f), 'utf8')) : d)
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, calls, integrations: jf('integrations.json', []), secrets: jf('secrets.json', {}) }
}
const cmd = (c) => c.argv.join(' ')
const accountCalls = (res, verb) => res.calls.filter((c) => c.argv[0] === 'account' && c.argv[2] === verb)
const putSecrets = (res) => res.calls.filter((c) => c.argv[0] === 'secrets' && c.argv[1] === 'put-secret')

for (const flavor of ['sh', 'ps1']) {
  const skip = flavor === 'ps1' && !PWSH && 'pwsh not installed'
  const t = (name, fn) => test(`[${flavor}] ${name}`, { skip }, () => {
    const b = box()
    try { fn(b, (args, env) => run(b, flavor, args, env)) } finally { rmSync(b.dir, { recursive: true, force: true }) }
  })
  const ARGS = ['--account-profile', 'ACCT', 'WS']

  t('a first run creates the confidential integration with the scope allowlist and no user_authorized_scopes', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(res.integrations.length, 1)
    const i = res.integrations[0]
    assert.equal(i.name, NAME)
    assert.equal(i.confidential, true)
    assert.deepEqual(i.redirect_urls, [REDIRECT])
    assert.deepEqual([...i.scopes].sort(), WANT_SCOPES)
    assert.equal('user_authorized_scopes' in i, false)
    assert.deepEqual(i.token_access_policy, { access_token_ttl_in_minutes: 60, refresh_token_ttl_in_minutes: 43200, enable_single_use_refresh_tokens: true, absolute_session_lifetime_in_minutes: 525600 })
  })

  t('secrets reach the CLI on stdin only: argv never holds a value, nothing is printed', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(res.secrets['ai-prism-schedules/client-id'], 'cid-1')
    assert.equal(res.secrets['ai-prism-schedules/client-secret'], 'SECRET-1')
    assert.match(res.secrets['ai-prism-schedules/token-keys'], /^k1:[A-Za-z0-9+/]{43}=$/)
    assert.equal(putSecrets(res).length, 3)
    for (const c of putSecrets(res)) {
      assert.ok(c.stdinBytes > 0, `${cmd(c)} got no stdin`)
      assert.equal(c.argv.some((a) => a.startsWith('--string-value') || a.startsWith('--bytes-value')), false, cmd(c))
    }
    const values = Object.values(res.secrets)
    for (const c of res.calls) for (const a of c.argv) for (const v of values) assert.ok(!a.includes(v), `a secret value is in argv: ${cmd(c).slice(0, 80)}`)
    for (const v of values) assert.ok(!res.out.includes(v), 'a secret value was printed')
    assert.ok(!res.out.includes('SECRET-'), res.out)
  })

  if (flavor === 'sh') t('bash xtrace does not print secret values', (b, go) => {
    const res = go(ARGS, { BASH_XTRACE: '1' })
    assert.equal(res.code, 0, res.out)
    for (const value of Object.values(res.secrets)) assert.ok(!res.out.includes(value), 'a secret value was printed under bash xtrace')
  })

  // QA r1 (blocker): the CLI may echo what it was given on stdin. No call that received a secret, or returned one, has its stdout or stderr forwarded.
  for (const key of ['client-id', 'client-secret', 'token-keys']) {
    t(`a failed write of ${key} prints a fixed message (step, exit code), never what the CLI echoed`, (b, go) => {
      const res = go(ARGS, { FAKE_ECHO_STDIN_ON_FAIL: key })
      assert.notEqual(res.code, 0)
      const echoed = readFileSync(path.join(b.state, 'echoed.txt'), 'utf8')
      assert.ok(echoed.length > 0)
      assert.ok(!res.out.includes(echoed), res.out)
      assert.ok(!res.out.includes('SECRET-1') && !res.out.includes('fake failure echoed'), res.out)
      assert.match(res.out, new RegExp(`put-secret ai-prism-schedules ${key}.*exit code 1|${key}.*exit code 1`))
    })
  }

  t('a failed create prints a fixed message, never the CLI output', (b, go) => {
    const res = go(ARGS, { FAKE_FAIL_CREATE_NTH: '1' })
    assert.notEqual(res.code, 0)
    assert.ok(!res.out.includes('SECRET-LEAK-PROBE'), res.out)
    assert.match(res.out, /create.*exit code 1/)
  })

  t('rotation: the warning is printed before the delete, and a create that fails afterwards prints the exact recovery command', (b, go) => {
    go(ARGS)
    const del = go(['--rotate-client-secret', ...ARGS], { FAKE_FAIL: 'delete' })
    assert.notEqual(del.code, 0)
    assert.match(del.out, /authorize again/i, 'the warning must come before the delete call')
    const res = go(['--rotate-client-secret', ...ARGS], { FAKE_FAIL_CREATE_NTH: '2' })
    assert.notEqual(res.code, 0)
    assert.ok(!res.out.includes('SECRET-LEAK-PROBE'), res.out)
    const recover = flavor === 'ps1' ? 'scripts/schedules-oauth.ps1 -AccountProfile ACCT -App ai-prism WS' : 'scripts/schedules-oauth.sh --account-profile ACCT --app ai-prism WS'
    assert.ok(res.out.includes(recover), res.out)
  })

  t('post-create secret write failure does not claim the rotated integration was not created', (b, go) => {
    go(ARGS)
    const res = go(['--rotate-client-secret', ...ARGS], { FAKE_ECHO_STDIN_ON_FAIL: 'client-secret' })
    assert.notEqual(res.code, 0)
    assert.ok(!res.out.includes('SECRET-2'), res.out)
    assert.ok(!res.out.includes('new one was NOT created'), res.out)
  })

  t('a policy-only drift (redirect and scopes right) is one update with the full desired policy', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: true, redirect_urls: [REDIRECT], scopes: WANT_SCOPES, token_access_policy: { access_token_ttl_in_minutes: 5 } }]))
    writeFileSync(path.join(b.state, 'secrets.json'), JSON.stringify({ 'ai-prism-schedules/client-id': 'cid-9', 'ai-prism-schedules/client-secret': 'S9', 'ai-prism-schedules/token-keys': 'k1:keep' }))
    writeFileSync(path.join(b.state, 'scopes.json'), JSON.stringify({ 'ai-prism-schedules': true }))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'update').length, 1)
    assert.deepEqual(res.integrations[0].token_access_policy, { access_token_ttl_in_minutes: 60, refresh_token_ttl_in_minutes: 43200, enable_single_use_refresh_tokens: true, absolute_session_lifetime_in_minutes: 525600 })
  })

  t('a second run is a no-op: no create, no update, no secret rewritten', (b, go) => {
    go(ARGS)
    const before = readFileSync(path.join(b.state, 'secrets.json'), 'utf8')
    const n = readFileSync(b.calls, 'utf8').split('\n').filter(Boolean).length
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    const again = res.calls.slice(n)
    assert.equal(again.filter((c) => c.argv[2] === 'create' || c.argv[2] === 'update' || c.argv[2] === 'delete').length, 0, again.map(cmd).join('\n'))
    assert.equal(again.filter((c) => c.argv[1] === 'put-secret').length, 0)
    assert.equal(readFileSync(path.join(b.state, 'secrets.json'), 'utf8'), before)
    assert.equal(res.integrations.length, 1)
  })

  t('drift (redirect URL, scopes) is reconciled by an update; nothing is recreated or rotated', (b, go) => {
    writeFileSync(path.join(b.state, 'integrations.json'), JSON.stringify([{ integration_id: 'int-9', client_id: 'cid-9', name: NAME, confidential: true, redirect_urls: ['https://old.example/cb'], scopes: ['all-apis', 'openid'] }]))
    // the secrets already exist (a previous run), so only the integration drifted
    writeFileSync(path.join(b.state, 'secrets.json'), JSON.stringify({ 'ai-prism-schedules/client-id': 'cid-9', 'ai-prism-schedules/client-secret': 'S9', 'ai-prism-schedules/token-keys': 'k1:keep' }))
    writeFileSync(path.join(b.state, 'scopes.json'), JSON.stringify({ 'ai-prism-schedules': true }))
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    assert.equal(accountCalls(res, 'create').length, 0)
    assert.equal(accountCalls(res, 'update').length, 1)
    const i = res.integrations[0]
    assert.deepEqual(i.redirect_urls, [REDIRECT])
    assert.deepEqual([...i.scopes].sort(), WANT_SCOPES)
    assert.equal(putSecrets(res).length, 0)
    assert.equal(res.secrets['ai-prism-schedules/token-keys'], 'k1:keep')
  })

  t('--rotate-client-secret replaces the client secret and keeps the token keys', (b, go) => {
    go(ARGS)
    const keys = JSON.parse(readFileSync(path.join(b.state, 'secrets.json'), 'utf8'))['ai-prism-schedules/token-keys']
    const res = go(['--rotate-client-secret', ...ARGS])
    assert.equal(res.code, 0, res.out)
    assert.equal(res.integrations.length, 1)
    assert.equal(res.secrets['ai-prism-schedules/client-secret'], 'SECRET-2')
    assert.equal(res.secrets['ai-prism-schedules/client-id'], 'cid-2')
    assert.equal(res.secrets['ai-prism-schedules/token-keys'], keys)
    assert.ok(!res.out.includes('SECRET-'), res.out)
  })

  t('writes bundle/optional/schedules-oauth.yml and enables the app.yaml env, once', (b, go) => {
    const res = go(ARGS)
    assert.equal(res.code, 0, res.out)
    const yml = readFileSync(path.join(b.work, 'bundle', 'optional', 'schedules-oauth.yml'), 'utf8')
    for (const k of ['client-id', 'client-secret', 'token-keys']) assert.match(yml, new RegExp(`key: ${k}\\b`))
    assert.match(yml, /scope: ai-prism-schedules/)
    assert.doesNotMatch(yml, /k1:|SECRET|cid-1/)
    const app = readFileSync(path.join(b.work, 'app.yaml'), 'utf8')
    assert.match(app, /^\s*- name: AI_PRISM_TOKEN_KEYS\n\s*valueFrom: 'schedules-oauth-token-keys'/m)
    assert.match(app, /^\s*- name: OAUTH_CONNECTION_CLIENT_ID\n\s*valueFrom: 'schedules-oauth-client-id'/m)
    const first = [yml, app]
    go(ARGS)
    assert.deepEqual([readFileSync(path.join(b.work, 'bundle', 'optional', 'schedules-oauth.yml'), 'utf8'), readFileSync(path.join(b.work, 'app.yaml'), 'utf8')], first)
  })

  t('without an account profile: exit 0, the one pt line, no account call, no secret', (b, go) => {
    const res = go(['WS'])
    assert.equal(res.code, 0, res.out)
    assert.ok(res.out.includes(PT_LINE), res.out)
    assert.equal(res.calls.filter((c) => c.argv[0] === 'account' || c.argv[0] === 'secrets').length, 0)
    assert.equal(existsSync(path.join(b.work, 'bundle', 'optional', 'schedules-oauth.yml')), false)
  })

  t('an account call that fails stops the run non-zero and writes nothing', (b, go) => {
    const res = go(ARGS, { FAKE_FAIL: 'create' })
    assert.notEqual(res.code, 0)
    assert.equal(putSecrets(res).length, 0)
    assert.equal(existsSync(path.join(b.work, 'bundle', 'optional', 'schedules-oauth.yml')), false)
  })

  t('--verify-only never prints the token and a failing verify only warns', (b, go) => {
    const res = go(['--verify-only', 'WS'], { SCHEDULES_OAUTH_SKIP_VERIFY: '', SCHEDULES_OAUTH_VERIFY_URL: 'http://127.0.0.1:9' })
    assert.equal(res.code, 0, res.out)
    assert.ok(!res.out.includes('fake-oauth-token-never-printed'))
    assert.match(res.out, /verify/i)
  })
}

test('the example file exists and is a copy of the generated shape', () => {
  const ex = readFileSync(path.join(ROOT, 'bundle/optional/schedules-oauth.yml.example'), 'utf8')
  for (const k of ['client-id', 'client-secret', 'token-keys']) assert.match(ex, new RegExp(`key: ${k}\\b`))
  assert.match(ex, /scope: ai-prism-schedules/)
})

test('app.yaml ships the schedules-oauth env block commented out', () => {
  const app = readFileSync(path.join(ROOT, 'app.yaml'), 'utf8')
  assert.match(app, /# BEGIN schedules-oauth/)
  assert.match(app, /# END schedules-oauth/)
  const block = app.slice(app.indexOf('# BEGIN schedules-oauth'), app.indexOf('# END schedules-oauth'))
  assert.doesNotMatch(block, /^\s*- name:/m, 'the block must be commented by default')
})
