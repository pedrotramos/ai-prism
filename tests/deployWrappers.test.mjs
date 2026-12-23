// Behaviour of the deploy wrappers (deploy.sh, deploy.ps1) around the steps that
// no workspace call can check for us: they must build the artifacts before
// `bundle deploy`, run the post-deploy smoke after the auto-config, and fail the
// whole run when either of those fails.
//
// Each test copies the wrapper and app.yaml into a temp directory (the wrapper
// edits app.yaml and writes .databricks/ next to itself) and runs it with a PATH
// that holds only a fake `databricks` CLI, a fake `npm` and the few system tools
// the wrapper uses. The fakes append every call to a log file; the assertions
// read that log. Nothing here talks to a workspace.
//
// deploy.ps1 runs under `pwsh` (PowerShell 7). GitHub's ubuntu runners ship it;
// locally set PWSH=/path/to/pwsh when it is not on PATH.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { requirePgPort } from './helpers/requirePgPort.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const APP_URL = 'https://ai-prism-1234.aws.databricksapps.com'
const FAKE_TOKEN = 'fake-oauth-token-never-printed'
const FAKE_PG_TOKEN = 'fake-pg-credential-never-printed'
const PT_LINE = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
const FAKE_SP = '00000000-1111-2222-3333-444444444444'

function which(bin) {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}

const PWSH = process.env.PWSH || which('pwsh')

// The fake CLI: logs `databricks <args>` and answers the calls the wrappers make.
// FAKE_DB_FAIL="<word>" makes any call whose arguments contain <word> exit 1.
const FAKE_DATABRICKS = `#!/bin/bash
echo "databricks $*" >> "$FAKE_LOG"
if [ -n "$FAKE_DB_FAIL" ] && [[ " $* " == *" $FAKE_DB_FAIL "* ]]; then echo "fake failure: $*" >&2; exit 1; fi
# FAKE_APP_GET_FAIL_AT=<n>: fail the nth \`apps get\`, used to exercise a missing
# deployment-status response during the poll (the second \`apps get\` in this flow).
# FAKE_APP_GET_MALFORMED_AT=<n>: return invalid JSON on the nth \`apps get\`.
if [ "$1 $2" = "apps get" ] && { [ -n "$FAKE_APP_GET_FAIL_AT" ] || [ -n "$FAKE_APP_GET_MALFORMED_AT" ]; }; then
  gets=$(cat "$FAKE_LOG.gets" 2>/dev/null || echo 0)
  gets=$((gets + 1)); echo "$gets" > "$FAKE_LOG.gets"
  if [ "$gets" = "$FAKE_APP_GET_FAIL_AT" ]; then echo "fake apps get unavailable" >&2; exit 1; fi
  if [ "$gets" = "$FAKE_APP_GET_MALFORMED_AT" ]; then echo '{invalid json'; exit 0; fi
fi
# FAKE_SUMMARY_MISMATCH=1: the CLI 1.28 workspace_id mismatch error on \`bundle summary\`.
# FAKE_DEPLOY_BUSY=<n>: the first <n> \`apps get\` calls report a deployment IN_PROGRESS, and
# \`apps deploy\` fails the way the platform does until it has cleared.
busy=0
if [ -n "$FAKE_DEPLOY_BUSY" ]; then
  n=$(cat "$FAKE_LOG.busy" 2>/dev/null || echo 0)
  if [ "$1 $2" = "apps get" ]; then n=$((n + 1)); echo "$n" > "$FAKE_LOG.busy"; fi
  if [ "$n" -le "$FAKE_DEPLOY_BUSY" ]; then busy=1; fi
fi
if [ "$1 $2" = "apps deploy" ] && [ "$busy" = 1 ]; then
  echo "Error: Cannot deploy app ai-prism as there is an active deployment in progress." >&2; exit 1
fi
# The fake WORKSPACE source: \`bundle deploy\` and \`bundle sync\` copy the local app.yaml there; \`apps deploy\` publishes THAT copy, never the local file (K1a QA r1, B1).
# It records whether the published copy has the schedules client id enabled, and with FAKE_REQUIRE_SCHEDULES_CLIENT_ID=1 refuses to publish one that has not.
if [ "$1 $2" = "bundle sync" ]; then cat app.yaml > "$FAKE_LOG.ws-app.yaml"; fi
if [ "$1 $2" = "apps deploy" ] && [ "$busy" = 0 ]; then
  if grep -Eq '^[[:space:]]*- name: OAUTH_CONNECTION_CLIENT_ID' "$FAKE_LOG.ws-app.yaml" 2>/dev/null; then echo "WS_APP_YAML_CLIENT_ID=yes" >> "$FAKE_LOG"; has=1; else echo "WS_APP_YAML_CLIENT_ID=no" >> "$FAKE_LOG"; has=0; fi
  if [ "$FAKE_REQUIRE_SCHEDULES_CLIENT_ID" = 1 ] && [ "$has" = 0 ]; then echo 'fake workspace source did not contain the schedules OAuth client ID' >&2; exit 1; fi
fi
if [ "$1 $2" = "bundle summary" ] && [ -n "$FAKE_SUMMARY_MISMATCH" ]; then
  echo "Error: workspace_id 111 in your configuration does not match the connected workspace (ID: 222); remove or correct workspace_id in your profile or bundle config to disambiguate" >&2; exit 1
fi
if [ "$1 $2" = "bundle deploy" ]; then
  cat app.yaml > "$FAKE_LOG.ws-app.yaml"
  if [ -f bundle/schedules/_app.json ]; then
    printf 'APP_JSON_AT_BUNDLE_DEPLOY=' >> "$FAKE_LOG"
    cat bundle/schedules/_app.json >> "$FAKE_LOG"
    printf '\n' >> "$FAKE_LOG"
  else
    echo 'APP_JSON_AT_BUNDLE_DEPLOY=missing' >> "$FAKE_LOG"
  fi
fi
dep='"active_deployment":{"status":{"state":"SUCCEEDED"}}'
if [ "$busy" = 1 ]; then dep='"pending_deployment":{"status":{"state":"IN_PROGRESS"}}'; fi
if [ "$1 $2" = "secrets put-secret" ]; then cat > /dev/null; fi
case "$1 $2" in
  "account custom-app-integration")
    case "$3" in
      list) echo '[]' ;;
      create) echo '{"integration_id":"int-1","client_id":"cid-fake","client_secret":"secret-fake-never-printed"}' ;;
      *) echo '{}' ;;
    esac ;;
  "auth describe") echo '{"details":{"account_id":"acct-0001"}}' ;;
  "api post") echo '{"integration_id":"int-1","client_id":"cid-fake"}' ;;
  "api get") echo '{"integration_id":"int-1","client_id":"cid-fake","is_agent":true}' ;;
  "grants get") echo '{"privilege_assignments":[]}' ;;
  "--version ") echo "Databricks CLI v\${FAKE_DB_VERSION:-1.20.0}" ;;
  "postgres get-project") exit 1 ;;
  "bundle summary") echo '{"workspace":{"file_path":"/Workspace/Users/op@example.com/.bundle/ai-prism/dev/files"},"resources":{"jobs":{"ai_prism_auto_config":{"id":"42"}}}}' ;;
  "apps get") echo '{"name":"ai-prism",'"$dep"',"url":"${APP_URL}","service_principal_client_id":"'"\${FAKE_SP_ID:-${FAKE_SP}}"'"}' ;;
  "auth token") echo '{"access_token":"${FAKE_TOKEN}","token_type":"Bearer","expires_in":3599,"expiry":"2099-01-01T00:00:00Z"}' ;;
  "postgres get-endpoint") echo '{"status":{"hosts":{"host":"fake-pg-host.example"}}}' ;;
  "postgres generate-database-credential") echo '{"token":"${FAKE_PG_TOKEN}","expire_time":"2099-01-01T00:00:00Z"}' ;;
  "current-user me") echo '{"userName":"op@example.com"}' ;;
esac
exit 0
`

// The fake npm: logs the script name, the APP_URL it got and whether a token was
// passed (never the token itself). FAKE_NPM_FAIL="<script>" makes that script fail.
const FAKE_NPM = `#!/bin/bash
if [ -n "$DATABRICKS_TOKEN" ]; then tok=set; else tok=unset; fi
if [ "$DATABRICKS_TOKEN" = "${FAKE_TOKEN}" ]; then tok=expected; fi
echo "npm $* APP_URL=\${APP_URL:-} TOKEN=$tok" >> "$FAKE_LOG"
if [ -n "$FAKE_NPM_FAIL" ] && [ "$2" = "$FAKE_NPM_FAIL" ]; then echo "fake npm failure: $2" >&2; exit 1; fi
exit 0
`

// The fake node: logs its arguments and the Postgres connection it was given
// (whether the password is the minted credential, never the value itself).
// FAKE_NODE_FAIL="<subcommand> [...]" makes `node scripts/migrate.mjs <subcommand>`
// exit FAKE_NODE_EXIT (default 1) without doing anything.
// With REAL_NODE set, every other call runs the REAL scripts/migrate.mjs against
// the REAL_PG* database (QA round 2 harness), and FAKE_NODE_FAIL_AFTER="<subcommand>"
// makes that subcommand exit 1 AFTER the real one has committed its work.
// FAKE_NODE_KILL_PARENT="<subcommand>" sends SIGTERM to the wrapper after running it.
const FAKE_NODE = `#!/bin/bash
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then echo "\${FAKE_NODE_VERSION:-v22.11.0}"; exit 0; fi
if [ "$PGPASSWORD" = "${FAKE_PG_TOKEN}" ]; then pw=expected; elif [ -n "$PGPASSWORD" ]; then pw=set; else pw=unset; fi
echo "node $* PGHOST=\${PGHOST:-} PGUSER=\${PGUSER:-} PGDATABASE=\${PGDATABASE:-} PGSSLMODE=\${PGSSLMODE:-} PGPASSWORD=$pw" >> "$FAKE_LOG"
if [ -n "$FAKE_NODE_FAIL" ] && [[ " $FAKE_NODE_FAIL " == *" $2 "* ]]; then echo "fake node failure: $2" >&2; exit \${FAKE_NODE_EXIT:-1}; fi
rc=0
if [ -n "$REAL_NODE" ]; then
  PGHOST="$REAL_PGHOST" PGPORT="$REAL_PGPORT" PGUSER="$REAL_PGUSER" PGPASSWORD="$REAL_PGPASSWORD" \\
    PGDATABASE="$REAL_PGDATABASE" PGSSLMODE=disable AI_PRISM_OWNER_ROLE="$REAL_OWNER_ROLE" "$REAL_NODE" "$@" || rc=$?
fi
if [ -n "$FAKE_NODE_KILL_PARENT" ] && [ "$2" = "$FAKE_NODE_KILL_PARENT" ]; then kill -TERM "$PPID"; fi
if [ -n "$FAKE_NODE_FAIL_AFTER" ] && [ "$2" = "$FAKE_NODE_FAIL_AFTER" ]; then echo "fake failure after $2 committed" >&2; exit 1; fi
exit $rc
`

const SYSTEM_TOOLS = ['bash', 'sh', 'sed', 'awk', 'mktemp', 'rm', 'dirname', 'cat', 'env', 'python3', 'mkdir', 'grep', 'tr', 'head', 'sleep']

function sandbox(script, { npm = true, node = true, fakeSleep = false, appYaml = null, git = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ai-prism-deploy-'))
  const bin = path.join(dir, 'bin')
  mkdirSync(bin)
  for (const tool of git ? [...SYSTEM_TOOLS, 'git'] : SYSTEM_TOOLS) {
    if (tool === 'sleep' && fakeSleep) {
      writeFileSync(path.join(bin, tool), '#!/bin/bash\necho "sleep $*" >> "$FAKE_LOG"\n')
      chmodSync(path.join(bin, tool), 0o755)
      continue
    }
    const p = which(tool)
    if (p) symlinkSync(realpathSync(p), path.join(bin, tool))
  }
  writeFileSync(path.join(bin, 'databricks'), FAKE_DATABRICKS)
  chmodSync(path.join(bin, 'databricks'), 0o755)
  if (npm) {
    writeFileSync(path.join(bin, 'npm'), FAKE_NPM)
    chmodSync(path.join(bin, 'npm'), 0o755)
  }
  if (node) {
    writeFileSync(path.join(bin, 'node'), FAKE_NODE)
    chmodSync(path.join(bin, 'node'), 0o755)
  }
  copyFileSync(path.join(ROOT, script), path.join(dir, script))
  // appYaml: (text) => text lets a test set TOOLS_SCHEMA / SCHEDULES_KEY_SCHEMA the way an operator would
  writeFileSync(path.join(dir, 'app.yaml'), appYaml ? appYaml(readFileSync(path.join(ROOT, 'app.yaml'), 'utf8')) : readFileSync(path.join(ROOT, 'app.yaml'), 'utf8'))
  symlinkSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'))
  const log = path.join(dir, 'calls.log')
  writeFileSync(log, '')
  if (git) makeGitCheckout(dir, git)
  return { dir, bin, log }
}

// A customer checkout: a git repo whose tracked files are the sandbox's source (bin/ and the call log are
// ignored, like node_modules or build output). `git.untracked` are files created afterwards and NOT ignored
// (a local notes file); `git.modifyAppYaml` is the customer editing app.yaml locally (tracked, modified).
function makeGitCheckout(dir, git) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  const g = (...a) => {
    const r = spawnSync(which('git'), a, { cwd: dir, env, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`)
  }
  writeFileSync(path.join(dir, '.gitignore'), 'bin/\ncalls.log*\nignored-local.txt\n.submodule-source/\n')
  g('init', '-q')
  g('add', '-A')
  g('commit', '-q', '-m', 'checkout')
  if (git.modifyAppYaml) writeFileSync(path.join(dir, 'app.yaml'), `${readFileSync(path.join(dir, 'app.yaml'), 'utf8')}\n# edited locally by the customer\n`)
  writeFileSync(path.join(dir, 'ignored-local.txt'), 'ignored: stays out of git and out of the guard\n')
  if (git.ignoredDirectory) {
    writeFileSync(path.join(dir, '.gitignore'), `${readFileSync(path.join(dir, '.gitignore'), 'utf8')}ignored-dir/\n`)
    mkdirSync(path.join(dir, 'ignored-dir'))
    writeFileSync(path.join(dir, 'ignored-dir', 'local.txt'), 'ignored directory content\n')
  }
  if (git.symlink) symlinkSync(path.join(dir, 'ignored-local.txt'), path.join(dir, 'untracked-link'))
  if (git.submodule) {
    const source = path.join(dir, '.submodule-source')
    mkdirSync(source)
    const subgit = (...args) => {
      const r = spawnSync(which('git'), args, { cwd: source, env, encoding: 'utf8' })
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    }
    subgit('init', '-q')
    writeFileSync(path.join(source, 'tracked.txt'), 'tracked submodule content\n')
    subgit('add', '-A')
    subgit('commit', '-q', '-m', 'submodule')
    g('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'nested-module')
    g('commit', '-q', '-m', 'add submodule')
    writeFileSync(path.join(dir, 'nested-module', 'local-note.txt'), 'untracked submodule content\n')
  }
  for (const f of git.untracked || []) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    writeFileSync(path.join(dir, f), 'local only\n')
  }
}

function cleanEnv(extra) {
  const env = {}
  for (const k of ['HOME', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[k]) env[k] = process.env[k]
  return { ...env, ...extra }
}

function runSh(args = [], { env = {}, npm = true, node = true, timeoutMs = 60_000, fakeSleep = false, appYaml = null, git = null } = {}) {
  const box = sandbox('deploy.sh', { npm, node, fakeSleep, appYaml, git })
  const r = spawnSync(path.join(box.bin, 'bash'), [path.join(box.dir, 'deploy.sh'), ...args], {
    cwd: box.dir,
    encoding: 'utf8',
    env: cleanEnv({ PATH: box.bin, FAKE_LOG: box.log, ...env }),
    timeout: timeoutMs,
  })
  return finish(box, r)
}

function runPs1(args = [], { env = {}, npm = true, node = true, timeoutMs = 120_000, appYaml = null, fakeSleep = false, git = null } = {}) {
  const box = sandbox('deploy.ps1', { npm, node, appYaml, git })
  const r = spawnSync(PWSH, ['-NoProfile', '-NonInteractive', '-File', path.join(box.dir, 'deploy.ps1'), ...args], {
    cwd: box.dir,
    encoding: 'utf8',
    env: cleanEnv({ PATH: box.bin, FAKE_LOG: box.log, ...(fakeSleep ? { AI_PRISM_TEST_SLEEP_LOG: box.log } : {}), ...env }),
    timeout: timeoutMs,
  })
  return finish(box, r)
}

function finish(box, r) {
  const calls = readFileSync(box.log, 'utf8').split('\n').filter(Boolean)
  rmSync(box.dir, { recursive: true, force: true })
  return { code: r.status, error: r.error?.code, out: `${r.stdout || ''}${r.stderr || ''}`, calls }
}

/** Index of the first logged call that starts with `prefix` (-1 when absent). */
function at(calls, prefix) {
  return calls.findIndex((c) => c.startsWith(prefix))
}

function assertBuildDeploySmokeOrder(res) {
  assert.equal(res.code, 0, res.out)
  const build = at(res.calls, 'npm run bundle')
  const deploy = at(res.calls, 'databricks bundle deploy')
  const appsDeploy = at(res.calls, 'databricks apps deploy')
  const autoConfig = at(res.calls, 'databricks bundle run')
  const smoke = at(res.calls, 'npm run smoke')
  assert.ok(build >= 0, `npm run bundle never ran:\n${res.calls.join('\n')}`)
  const install = at(res.calls, 'npm ci --include=dev')
  assert.ok(install >= 0 && install < build, `npm ci --include=dev must run before the build (.npmrc has omit=dev):\n${res.calls.join('\n')}`)
  assert.ok(build < deploy, 'the build must run before bundle deploy')
  // W1-5: the auto-config (SP role + owner hand-off) runs BEFORE the new code is
  // published, so the first request of the new code can move the schema
  assert.ok(deploy < autoConfig && autoConfig < appsDeploy, 'deploy order changed')
  assert.ok(smoke > appsDeploy, 'the smoke must run after the code is published')
  // QA round 1: success requires the owner hand-off opened right before the code
  // is published and closed (grants) after the smoke; a skipped step cannot pass
  const prepare = at(res.calls, 'node scripts/migrate.mjs prepare')
  const close = at(res.calls, 'node scripts/migrate.mjs up')
  assert.ok(prepare > autoConfig && prepare < appsDeploy, `prepare must open the hand-off before apps deploy:\n${res.calls.join('\n')}`)
  assert.ok(close > smoke, `migrate up --role must close the hand-off after the smoke:\n${res.calls.join('\n')}`)
  assert.match(res.calls[smoke], new RegExp(`APP_URL=${APP_URL.replace(/[.]/g, '\\.')} TOKEN=expected`))
  assert.ok(!res.out.includes(FAKE_TOKEN), 'the OAuth token must never be printed')
}

const SHELLS = [
  { name: 'deploy.sh', run: runSh, skipSmoke: ['--skip-smoke'], account: ['--account-profile'], keyStore: '--key-store', only: ['--schedules-oauth-only'], skip: false },
  { name: 'deploy.ps1', run: runPs1, skipSmoke: ['-SkipSmoke'], account: ['-AccountProfile'], keyStore: '-KeyStore', only: ['-SchedulesOauthOnly'], skip: !PWSH && 'pwsh not installed (set PWSH=/path/to/pwsh)' },
]

for (const sh of SHELLS) {
  const t = (name, fn) => test(`${sh.name}: ${name}`, { skip: sh.skip }, fn)
  // same as t, with a block body: `void` marks the promise as deliberately unawaited, so the lint ratchet does not count each new case
  const tn = (name, fn) => { void test(`${sh.name}: ${name}`, { skip: sh.skip }, fn) }

  t('builds before bundle deploy and runs the smoke against the app URL after the auto-config', () => {
    assertBuildDeploySmokeOrder(sh.run(['DEV']))
  })

  // FU-5: the bundle source is `./`, so `bundle deploy` publishes the working tree. An untracked, not-ignored file (a local
  // notes file) would land in the workspace and the app. The wrapper refuses first, before the build and any CLI call.
  tn('refuses to deploy while untracked, not-ignored files sit in the source tree, naming them and the override', () => {
    const res = sh.run(['DEV'], { git: { untracked: ['notes-local.md', 'scratch/todo.txt'] } })
    assert.notEqual(res.code, 0, res.out)
    assert.ok(res.out.includes('notes-local.md') && res.out.includes('scratch/todo.txt'), res.out)
    assert.ok(res.out.includes('AI_PRISM_ALLOW_UNTRACKED=1'), res.out)
    assert.ok(!res.out.includes('ignored-local.txt'), 'ignored files are not listed')
    assert.equal(res.calls.filter((c) => c.startsWith('npm') || c.startsWith('databricks bundle') || c.startsWith('databricks apps deploy')).length, 0, `nothing may run:\n${res.calls.join('\n')}`)
  })

  tn('refuses before invoking any Databricks CLI command for an untracked source file', () => {
    const res = sh.run(['DEV'], { git: { untracked: ['notes-local.md'] } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(res.calls.filter((call) => call.startsWith('databricks ')).length, 0, `no CLI preflight may run:\n${res.calls.join('\n')}`)
  })

  tn('refuses when a tracked submodule contains an untracked file', () => {
    const res = sh.run(['DEV'], { git: { submodule: true } })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /nested-module\/local-note\.txt/, res.out)
  })

  tn('refuses unusual untracked names including spaces, newlines, Unicode and a leading dash', () => {
    const names = ['space name.txt', 'line\nbreak.txt', 'unicøde.txt', '-leading.txt']
    const res = sh.run(['DEV'], { git: { untracked: names } })
    assert.notEqual(res.code, 0, res.out)
    assert.ok(res.out.includes('-leading.txt') && res.out.includes('space name.txt'), res.out)
    assert.ok(res.out.includes('line\\nbreak.txt') && res.out.includes('unic\\303\\270de.txt'), res.out)
  })

  tn('ignores an ignored directory while refusing a non-ignored directory', () => {
    const res = sh.run(['DEV'], { git: { ignoredDirectory: true, untracked: ['visible/local.txt'] } })
    assert.notEqual(res.code, 0, res.out)
    assert.ok(res.out.includes('visible/local.txt'), res.out)
    assert.ok(!res.out.includes('ignored-dir/local.txt'), res.out)
  })

  tn('refuses an untracked symlink even when its target is ignored', () => {
    const res = sh.run(['DEV'], { git: { symlink: true } })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /untracked-link/, res.out)
  })

  tn('lists at most 20 untracked paths, then reports that more exist', () => {
    const files = Array.from({ length: 24 }, (_, i) => `scratch-${String(i + 1).padStart(2, '0')}.txt`)
    const res = sh.run(['DEV'], { git: { untracked: files } })
    assert.notEqual(res.code, 0, res.out)
    for (const file of files.slice(0, 20)) assert.ok(res.out.includes(file), `missing ${file}:\n${res.out}`)
    for (const file of files.slice(20)) assert.ok(!res.out.includes(file), `unexpected ${file}:\n${res.out}`)
    assert.ok(res.out.includes('... and more'), res.out)
  })

  tn('AI_PRISM_ALLOW_UNTRACKED=1 is the explicit override: the deploy goes ahead with the untracked file', () => {
    const res = sh.run(['DEV'], { git: { untracked: ['notes-local.md'] }, env: { AI_PRISM_ALLOW_UNTRACKED: '1' } })
    assertBuildDeploySmokeOrder(res)
    assert.ok(res.out.includes('notes-local.md'), 'the override still names what will be published')
  })

  tn('a clean checkout, with app.yaml edited locally and an ignored file, still deploys', () => {
    assertBuildDeploySmokeOrder(sh.run(['DEV'], { git: { modifyAppYaml: true } }))
  })

  tn('without git metadata (a downloaded zip) the guard stays out of the way', () => {
    assertBuildDeploySmokeOrder(sh.run(['DEV']))
  })

  t('without an account profile the deploy completes, prints the one pt line and makes no account call', () => {
    const res = sh.run(['DEV'])
    assert.equal(res.code, 0, res.out)
    assert.ok(res.out.includes(PT_LINE), res.out)
    assert.equal(res.out.split(PT_LINE).length - 1, 1)
    assert.equal(res.calls.filter((c) => c.startsWith('databricks account') || c.startsWith('databricks secrets')).length, 0)
  })

  // K1a (design §15.20.6): the account step needs the app (it exists after `bundle deploy`) AND the schema (the auto-config creates it), and still runs before
  // `apps deploy`, so the app.yaml it edits is what gets published. A first deploy is ONE pass.
  t('first deploy is one pass: the UC grant comes after the auto-config and before apps deploy, on <catalog>.default; no second bundle deploy, no secrets', () => {
    const res = sh.run([...sh.account, 'ACCT', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' } })
    assert.equal(res.code, 0, res.out)
    assert.ok(!res.out.includes(PT_LINE))
    const firstDeploy = at(res.calls, 'databricks bundle deploy')
    const autoConfig = at(res.calls, 'databricks bundle run')
    const list = at(res.calls, 'databricks account custom-app-integration list')
    const catalogGrant = at(res.calls, 'databricks grants update catalog ai_prism ')
    const grant = at(res.calls, 'databricks grants update schema ai_prism.default ')
    const appsDeploy = at(res.calls, 'databricks apps deploy')
    assert.ok(firstDeploy >= 0 && autoConfig > firstDeploy, res.calls.join('\n'))
    assert.ok(list > autoConfig, `the account step must run AFTER the auto-config (it creates the schema):\n${res.calls.join('\n')}`)
    assert.ok(catalogGrant > autoConfig && grant > list && grant < appsDeploy, res.calls.join('\n'))
    assert.equal(at(res.calls, 'databricks grants update schema ai_prism.ai_prism'), -1, 'the app schema is `default`, never ai_prism')
    assert.equal(res.calls.filter((c) => c.startsWith('databricks account custom-app-integration list')).length, 1, 'one pass, not a second --schedules-oauth-only run')
    assert.equal(res.calls.filter((c) => c.startsWith('databricks bundle deploy')).length, 1, 'zero-ops: there are no new bundle resources, so no second bundle deploy')
    assert.equal(res.calls.filter((c) => c.startsWith('databricks secrets')).length, 0)
    assert.ok(!res.out.includes('secret-fake-never-printed'))
  })

  // K1a QA r1, B1: `bundle deploy` syncs the source to the workspace, the account step then edits the LOCAL app.yaml (the client id), and `apps deploy` publishes the
  // WORKSPACE copy: without a re-sync the published app has no client id. One `bundle sync` after the step (only when app.yaml changed), never a second `bundle deploy`.
  t('first deploy publishes the schedules client id: the workspace copy of app.yaml that apps deploy publishes has it enabled', () => {
    const res = sh.run([...sh.account, 'ACCT', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1', FAKE_REQUIRE_SCHEDULES_CLIENT_ID: '1' } })
    assert.equal(res.code, 0, res.out)
    assert.ok(res.calls.includes('WS_APP_YAML_CLIENT_ID=yes'), res.calls.join('\n'))
  })

  t('the re-sync is ONE `bundle sync`, after the account step and before apps deploy; still one bundle deploy and one pass', () => {
    const res = sh.run([...sh.account, 'ACCT', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' } })
    assert.equal(res.code, 0, res.out)
    const syncs = res.calls.filter((c) => c.startsWith('databricks bundle sync'))
    assert.equal(syncs.length, 1, res.calls.join('\n'))
    assert.match(syncs[0], /-p DEV -t dev /, 'the same profile and target as bundle deploy')
    assert.match(syncs[0], /--var tools_catalog=ai_prism/, 'the same variables, so the bundle resolves')
    const grant = at(res.calls, 'databricks grants update schema ai_prism.default ')
    const sync = at(res.calls, 'databricks bundle sync')
    assert.ok(grant >= 0 && sync > grant && sync < at(res.calls, 'databricks apps deploy') && sync < at(res.calls, 'node scripts/migrate.mjs prepare'), res.calls.join('\n'))
    assert.equal(res.calls.filter((c) => c.startsWith('databricks bundle deploy')).length, 1)
    assert.equal(res.calls.filter((c) => c.startsWith('databricks account custom-app-integration list')).length, 1)
  })

  t('--schedules-oauth-only publishes the client id too (the same re-sync, no auto-config, database or smoke)', () => {
    const res = sh.run([...sh.account, 'ACCT', ...sh.only, 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1', FAKE_REQUIRE_SCHEDULES_CLIENT_ID: '1' } })
    assert.equal(res.code, 0, res.out)
    assert.ok(res.calls.includes('WS_APP_YAML_CLIENT_ID=yes'), res.calls.join('\n'))
    assert.equal(res.calls.filter((c) => c.startsWith('databricks bundle sync')).length, 1)
  })

  t('nothing written to app.yaml, nothing re-synced: a deploy without an account profile makes no `bundle sync`', () => {
    const res = sh.run(['DEV'])
    assert.equal(res.code, 0, res.out)
    assert.equal(res.calls.filter((c) => c.startsWith('databricks bundle sync')).length, 0, res.calls.join('\n'))
    assert.ok(res.calls.includes('WS_APP_YAML_CLIENT_ID=no'))
  })

  t('a failing re-sync fails the deploy before apps deploy (never a silent publish without the client id)', () => {
    const res = sh.run([...sh.account, 'ACCT', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1', FAKE_DB_FAIL: 'sync' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'databricks apps deploy'), -1, res.calls.join('\n'))
    assert.match(res.out, /sync/i)
  })

  t('the account step runs before the database hand-off opens (a failure there leaves nothing open)', () => {
    const res = sh.run([...sh.account, 'ACCT', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' } })
    assert.equal(res.code, 0, res.out)
    const grant = at(res.calls, 'databricks grants update schema ai_prism.default ')
    assert.ok(grant >= 0 && grant < at(res.calls, 'node scripts/migrate.mjs prepare'), res.calls.join('\n'))
  })

  t('the grant targets the schema of app.yaml: TOOLS_SCHEMA, and SCHEDULES_KEY_SCHEMA / SCHEDULES_KEY_CATALOG win when set (what keyStoreLocation() reads)', () => {
    const tools = sh.run([...sh.account, 'ACCT', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' }, appYaml: (t) => t.replace(/(name: TOOLS_SCHEMA\r?\n\s*value: )'[^']*'/, "$1'myschema'") })
    assert.equal(tools.code, 0, tools.out)
    assert.ok(at(tools.calls, 'databricks grants update schema ai_prism.myschema ') >= 0, tools.calls.join('\n'))
    const key = sh.run([...sh.account, 'ACCT', 'DEV'], {
      env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' },
      appYaml: (t) => t.replace(/(name: TOOLS_SCHEMA\r?\n\s*value: )'[^']*'/, "$1'myschema'").replace('  - name: TOOLS_CATALOG', "  - name: SCHEDULES_KEY_CATALOG\n    value: 'keycat'\n  - name: SCHEDULES_KEY_SCHEMA\n    value: 'keyschema'\n  - name: TOOLS_CATALOG"),
    })
    assert.equal(key.code, 0, key.out)
    assert.ok(at(key.calls, 'databricks grants update schema keycat.keyschema ') >= 0, key.calls.join('\n'))
    assert.equal(at(key.calls, 'databricks grants update schema ai_prism.myschema '), -1)
  })

  // K1b: the key ladder lives in scripts/schedules-oauth.*; the deploy passes the override through and never lets a previous run's OUTPUT steer the next run's input
  t('--key-store secret_scope reaches the script: no grant, and the chosen backend is printed', () => {
    const res = sh.run([...sh.account, 'ACCT', sh.keyStore, 'secret_scope', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' } })
    assert.equal(res.code, 0, res.out)
    assert.equal(res.calls.filter((c) => c.startsWith('databricks grants update')).length, 0, res.calls.join('\n'))
    assert.match(res.out, /key store: secret_scope/i)
  })

  t('--key-store uc reaches the script: the grant is made as usual', () => {
    const res = sh.run([...sh.account, 'ACCT', sh.keyStore, 'uc', 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' } })
    assert.equal(res.code, 0, res.out)
    assert.ok(at(res.calls, 'databricks grants update schema ai_prism.default ') >= 0, res.calls.join('\n'))
    assert.match(res.out, /key store: uc/i)
  })

  t('--key-store with a bad value, or without an account profile, is a usage error before any call', () => {
    const bad = sh.run([...sh.account, 'ACCT', sh.keyStore, 'vault', 'DEV'])
    assert.notEqual(bad.code, 0)
    assert.equal(bad.calls.filter((c) => c.startsWith('databricks bundle deploy')).length, 0)
    const noAccount = sh.run([sh.keyStore, 'uc', 'DEV'])
    assert.notEqual(noAccount.code, 0)
    assert.match(noAccount.out, /account/i)
    assert.equal(noAccount.calls.filter((c) => c.startsWith('databricks bundle deploy')).length, 0)
  })

  t('a previous run\'s block output (SCHEDULES_KEY_SCHEMA=ai_prism_keys inside the schedules-oauth block) never changes where rung 1 grants', () => {
    const res = sh.run([...sh.account, 'ACCT', 'DEV'], {
      env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' },
      appYaml: (t) => {
        const out = t.replace(/# - name: SCHEDULES_KEY_SCHEMA(\r?\n)(\s*)# {3}value: ''/, "- name: SCHEDULES_KEY_SCHEMA$1$2  value: 'ai_prism_keys'")
        if (out === t) throw new Error('app.yaml has no SCHEDULES_KEY_SCHEMA entry in the schedules-oauth block')
        return out
      },
    })
    assert.equal(res.code, 0, res.out)
    assert.ok(at(res.calls, 'databricks grants update schema ai_prism.default ') >= 0, res.calls.join('\n'))
    assert.equal(at(res.calls, 'databricks grants update schema ai_prism.ai_prism_keys'), -1)
  })

  t('--schedules-oauth-only runs just the account setup and the publish: it builds first, no auto-config, database or smoke', () => {
    const res = sh.run([...sh.account, 'ACCT', ...sh.only, 'DEV'], { env: { SCHEDULES_OAUTH_SKIP_VERIFY: '1' } })
    assert.equal(res.code, 0, res.out)
    assert.ok(at(res.calls, 'databricks account custom-app-integration list') >= 0)
    assert.ok(at(res.calls, 'databricks apps deploy') > at(res.calls, 'databricks account custom-app-integration list'))
    const install = at(res.calls, 'npm ci --include=dev'), build = at(res.calls, 'npm run bundle'), deploy = at(res.calls, 'databricks bundle deploy')
    assert.ok(install >= 0 && install < build && build < deploy, `build must precede every bundle deploy:\n${res.calls.join('\n')}`)
    for (const never of ['npm run smoke', 'databricks bundle run', 'node scripts/migrate.mjs']) assert.equal(at(res.calls, never), -1, never)
  })

  t('--schedules-oauth-only without an account profile is a usage error', () => {
    const res = sh.run([...sh.only, 'DEV'])
    assert.notEqual(res.code, 0)
    assert.match(res.out, /account/i)
    assert.equal(res.calls.filter((c) => c.startsWith('databricks bundle deploy')).length, 0)
  })

  // Setup gap 1: CLI 1.28 rejects \`bundle summary\` when the profile's workspace_id
  // is stale; the raw error does not say how to fix it.
  t('a workspace_id mismatch from bundle summary prints the ~/.databrickscfg fix (with the right id) and stops before apps deploy', () => {
    const res = sh.run(['DEV'], { env: { FAKE_SUMMARY_MISMATCH: '1' } })
    assert.notEqual(res.code, 0, res.out)
    // `auth login` does not rewrite a stale workspace_id: the fix is in ~/.databrickscfg
    assert.match(res.out, /~\/\.databrickscfg/)
    assert.match(res.out, /correct or remove the workspace_id line/)
    assert.match(res.out, /connected workspace is 222/)
    assert.doesNotMatch(res.out, /auth login/)
    assert.equal(at(res.calls, 'databricks apps deploy'), -1, 'apps deploy ran after the summary failed')
  })

  // Setup gap 2: \`apps start\` triggers a deployment; \`apps deploy\` fails while it runs.
  t('waits for the in-progress deployment to clear before apps deploy', () => {
    const res = sh.run(['DEV'], { env: { FAKE_DEPLOY_BUSY: '4', AI_PRISM_DEPLOY_POLL_SECS: '0', AI_PRISM_DEPLOY_WAIT_SECS: '30' } })
    assert.equal(res.code, 0, res.out)
    assert.ok(at(res.calls, 'databricks apps deploy') >= 0, res.calls.join('\n'))
    assert.match(res.out, /deployment in progress|waiting/i)
  })

  t('fails closed when deployment status cannot be read during the poll', () => {
    const res = sh.run(['DEV'], { env: { FAKE_APP_GET_FAIL_AT: '2', AI_PRISM_DEPLOY_POLL_SECS: '0' } })
    assert.equal(
      at(res.calls, 'databricks apps deploy'),
      -1,
      `apps deploy ran without confirming the deployment was idle:\n${res.calls.join('\n')}`
    )
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /deployment status|apps get|could not read/i)
  })

  t('fails closed when deployment status JSON is malformed during the poll', () => {
    const res = sh.run(['DEV'], { env: { FAKE_APP_GET_MALFORMED_AT: '2', AI_PRISM_DEPLOY_POLL_SECS: '0' } })
    assert.equal(
      at(res.calls, 'databricks apps deploy'),
      -1,
      `apps deploy ran without parsing deployment status:\n${res.calls.join('\n')}`
    )
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /deployment status|apps get|could not read/i)
  })

  // Timing is counted, not measured (team rule: perf/timing tests count work). deploy.sh runs against a stub `sleep` and deploy.ps1 through its
  // AI_PRISM_TEST_SLEEP_LOG seam (Invoke-DeploySleep); both record each call and return at once, so the poll loop ends in simulated time. Only a
  // generous hang detector remains as a real-time guard.
  const sleepCalls = (res) => res.calls.filter((c) => c.startsWith('sleep '))
  const HANG_GUARD_MS = 60_000

  t('uses the default 5-second poll interval for non-numeric input', () => {
    const res = sh.run(['DEV'], {
      env: {
        FAKE_DEPLOY_BUSY: '100000',
        AI_PRISM_DEPLOY_POLL_SECS: 'not-a-number',
        AI_PRISM_DEPLOY_WAIT_SECS: '1',
      },
      fakeSleep: true,
      timeoutMs: HANG_GUARD_MS,
    })
    assert.notEqual(res.error, 'ETIMEDOUT', 'the wrapper hung')
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /still in progress after 1s/)
    // limit 1s, step 5s: exactly one poll sleep, and it is the default 5 seconds
    assert.deepEqual(sleepCalls(res), ['sleep 5'], res.calls.join('\n'))
    assert.equal(at(res.calls, 'databricks apps deploy'), -1)
  })

  t('gives up with a clear message when the deployment never clears', () => {
    const res = sh.run(['DEV'], { env: { FAKE_DEPLOY_BUSY: '100000', AI_PRISM_DEPLOY_POLL_SECS: '1', AI_PRISM_DEPLOY_WAIT_SECS: '2' }, fakeSleep: true, timeoutMs: HANG_GUARD_MS })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /still in progress after \d+s/)
    assert.deepEqual(sleepCalls(res), ['sleep 1', 'sleep 1'], res.calls.join('\n'))
    assert.equal(at(res.calls, 'databricks apps deploy'), -1, 'apps deploy must not run while a deployment is active')
  })

  t('the timeout remains bounded when the poll interval is zero', () => {
    const res = sh.run(['DEV'], {
      env: { FAKE_DEPLOY_BUSY: '100000', AI_PRISM_DEPLOY_POLL_SECS: '0', AI_PRISM_DEPLOY_WAIT_SECS: '2' },
      fakeSleep: true,
      timeoutMs: HANG_GUARD_MS,
    })
    assert.notEqual(res.error, 'ETIMEDOUT', 'the wrapper hung instead of enforcing its deployment wait limit')
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /still in progress after 2s/)
    // interval 0 is clamped to 1s, so the 2s limit is reached after exactly two simulated sleeps
    assert.deepEqual(sleepCalls(res), ['sleep 1', 'sleep 1'], res.calls.join('\n'))
    assert.equal(at(res.calls, 'databricks apps deploy'), -1, 'apps deploy must not run while a deployment is active')
  })

  t('a negative wait limit means no waiting: it stops at once, with the same message', () => {
    const res = sh.run(['DEV'], {
      env: { FAKE_DEPLOY_BUSY: '100000', AI_PRISM_DEPLOY_POLL_SECS: '1', AI_PRISM_DEPLOY_WAIT_SECS: '-5' },
      timeoutMs: 20_000,
    })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /still in progress after 0s/)
    assert.equal(at(res.calls, 'databricks apps deploy'), -1)
  })

  t('a failed build stops the run before anything is deployed and points to the setup guide, not to a skip flag', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NPM_FAIL: 'bundle' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'databricks bundle deploy'), -1, 'bundle deploy ran after a failed build')
    assert.doesNotMatch(res.out, /skip-?build/i)
    assert.match(res.out, /docs\/setup\.md/)
  })

  t('a failed npm ci stops the run before the build and before anything is deployed', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NPM_FAIL: '--include=dev' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'npm run bundle'), -1, 'the build ran after a failed npm ci')
    assert.equal(at(res.calls, 'databricks bundle deploy'), -1, 'bundle deploy ran after a failed npm ci')
    assert.match(res.out, /docs\/setup\.md/)
  })

  t('a failed smoke makes the run exit non-zero after the deploy', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NPM_FAIL: 'smoke' } })
    assert.notEqual(res.code, 0, res.out)
    assert.ok(at(res.calls, 'databricks bundle run') >= 0, 'the deploy should have completed')
    assert.match(res.out, /smoke/i)
    assert.match(res.out, /skip-?smoke/i)
  })

  t('--skip-smoke turns off only the smoke: the build still runs', () => {
    const res = sh.run([...sh.skipSmoke, 'DEV'])
    assert.equal(res.code, 0, res.out)
    assert.ok(at(res.calls, 'npm ci --include=dev') >= 0 && at(res.calls, 'npm run bundle') >= 0, res.calls.join('\n'))
    assert.equal(at(res.calls, 'npm run smoke'), -1)
    assert.ok(at(res.calls, 'databricks bundle deploy') >= 0)
  })

  t('the skip-build flag and AI_PRISM_SKIP_BUILD are gone: the build always runs', () => {
    const flag = sh.run([sh.name === 'deploy.sh' ? '--skip-build' : '-SkipBuild', 'DEV'])
    assert.notEqual(flag.code, 0, flag.out)
    assert.equal(at(flag.calls, 'databricks bundle deploy'), -1)
    const env = sh.run(['DEV'], { env: { AI_PRISM_SKIP_BUILD: '1' } })
    assert.equal(env.code, 0, env.out)
    assert.ok(at(env.calls, 'npm run bundle') >= 0, 'AI_PRISM_SKIP_BUILD must not skip the build any more')
  })

  t('a Databricks CLI older than 1.20 fails before deploying and names the minimum', () => {
    const res = sh.run(['DEV'], { env: { FAKE_DB_VERSION: '1.19.0' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'databricks bundle deploy'), -1, `deployed:\n${res.calls.join('\n')}`)
    assert.match(res.out, /1\.20/)
  })

  t('Databricks CLI 1.20.0 and 1.28.0 are accepted (the minor is compared as a number, not as text)', () => {
    for (const v of ['1.20.0', '1.28.0']) {
      const res = sh.run(['DEV'], { env: { FAKE_DB_VERSION: v } })
      assert.equal(res.code, 0, `CLI ${v}: ${res.out}`)
      assert.notEqual(at(res.calls, 'databricks bundle deploy'), -1, `CLI ${v} did not deploy:\n${res.calls.join('\n')}`)
    }
  })

  t('without npm on PATH it fails before deploying and points to the setup guide (no skip flag)', () => {
    const res = sh.run(['DEV'], { npm: false })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'databricks bundle deploy'), -1)
    assert.match(res.out, /npm/)
    assert.match(res.out, /docs\/setup\.md/)
    assert.doesNotMatch(res.out, /skip-?build/i)
  })

  t('Node older than 22 fails before deploying with a clear message', () => {
    for (const v of ['v20.18.0', 'v18.0.0', 'v21.7.3']) {
      const res = sh.run(['DEV'], { env: { FAKE_NODE_VERSION: v } })
      assert.notEqual(res.code, 0, `${v}: ${res.out}`)
      assert.equal(at(res.calls, 'databricks bundle deploy'), -1, `${v} deployed:\n${res.calls.join('\n')}`)
      assert.match(res.out, /Node 22/)
      assert.ok(res.out.includes(v.replace(/^v/, '')) || res.out.includes(v), `the message names the version found (${v}): ${res.out}`)
    }
  })

  t('Node 22 and newer are accepted (the major is compared as a number)', () => {
    for (const v of ['v22.0.0', 'v22.11.0', 'v24.1.0']) {
      const res = sh.run(['DEV'], { env: { FAKE_NODE_VERSION: v } })
      assert.equal(res.code, 0, `${v}: ${res.out}`)
    }
  })

  // W1-5: after the smoke, the deploying identity (the table owner) runs
  // `migrate.mjs up --role <app SP>`, which applies the least-privilege grants
  // and closes the owner hand-off. Credentials are minted with the CLI and only
  // reach node's environment.
  // W1-5 / QA round 1: the wrapper owns the whole hand-off lifecycle. It opens
  // the SP's membership (migrate.mjs prepare) right before publishing the code
  // and, on every path after that, closes it (migrate.mjs up --role: grants, or
  // the revoke alone when 0002 is still deferred). Success only when closed.
  t('opens the hand-off before apps deploy and closes it after the smoke, without printing the credential', () => {
    const res = sh.run(['DEV'])
    assert.equal(res.code, 0, res.out)
    const prepare = at(res.calls, 'node scripts/migrate.mjs prepare')
    const close = at(res.calls, 'node scripts/migrate.mjs up')
    for (const i of [prepare, close]) {
      const call = res.calls[i]
      assert.match(call, new RegExp(`--role ${FAKE_SP}`))
      assert.match(call, /PGHOST=fake-pg-host\.example /)
      assert.match(call, /PGUSER=op@example\.com /)
      assert.match(call, /PGDATABASE=databricks_postgres /)
      assert.match(call, /PGSSLMODE=require /)
      assert.match(call, /PGPASSWORD=expected/)
    }
    assert.ok(
      res.calls.some((c) => c.startsWith('databricks postgres generate-database-credential projects/ai-prism/branches/production/endpoints/primary')),
      res.calls.join('\n')
    )
    assert.ok(!res.out.includes(FAKE_PG_TOKEN), 'the database credential must never be printed')
    assert.ok(!res.out.includes(FAKE_TOKEN))
    assert.match(res.out, /Done:/)
  })

  t('migrate up --role exit 3 (0002 deferred, hand-off closed) is a failure, not a warning', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NODE_FAIL: 'up', FAKE_NODE_EXIT: '3' } })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /deferred/)
    assert.match(res.out, /deploy\.(sh|ps1)/)
    assert.doesNotMatch(res.out, /Done:/)
  })

  t('migrate up --role exit 4 (hand-off could not be closed) is a failure naming the recovery', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NODE_FAIL: 'up', FAKE_NODE_EXIT: '4' } })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /hand-off/)
    assert.match(res.out, /migrate\.mjs up --role/)
    assert.doesNotMatch(res.out, /Done:/)
  })

  t('a failed migrate up --role makes the run exit non-zero and names the manual command', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NODE_FAIL: 'up' } })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /migrate\.mjs up --role/)
    assert.ok(!res.out.includes(FAKE_PG_TOKEN))
  })

  // QA round 2: prepare may have committed the membership before it failed (or
  // before its success reached the wrapper), so the cleanup is armed BEFORE it runs.
  // Before the code is published the cleanup only revokes (`close`): `up` could move
  // the schema under the old release that is still serving.
  t('a failed prepare stops before publishing and still attempts the revoke', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NODE_FAIL: 'prepare' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'databricks apps deploy'), -1, 'apps deploy ran after a failed prepare')
    assert.ok(at(res.calls, 'node scripts/migrate.mjs close') > at(res.calls, 'node scripts/migrate.mjs prepare'), res.calls.join('\n'))
    assert.equal(at(res.calls, 'node scripts/migrate.mjs up'), -1, 'no migration before the new code is published')
    assert.doesNotMatch(res.out, /Done:/)
  })

  t('a failed prepare whose revoke also fails is a failure naming the recovery', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NODE_FAIL: 'prepare close', FAKE_NODE_EXIT: '4' } })
    assert.notEqual(res.code, 0, res.out)
    assert.match(res.out, /still OPEN|may still be open/)
    assert.match(res.out, /migrate\.mjs close --role/)
  })

  t('no database credential: stops before opening the hand-off and before publishing', () => {
    const res = sh.run(['DEV'], { env: { FAKE_DB_FAIL: 'generate-database-credential' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'node '), -1)
    assert.equal(at(res.calls, 'databricks apps deploy'), -1)
  })

  t('a failed apps deploy after prepare still closes the hand-off, then fails', () => {
    const res = sh.run(['DEV'], { env: { FAKE_DB_FAIL: '--source-code-path' } })
    assert.notEqual(res.code, 0, res.out)
    assert.ok(at(res.calls, 'node scripts/migrate.mjs prepare') >= 0)
    assert.ok(at(res.calls, 'node scripts/migrate.mjs close') > at(res.calls, 'databricks apps deploy'), res.calls.join('\n'))
    assert.equal(at(res.calls, 'node scripts/migrate.mjs up'), -1, 'the old release is still serving: revoke only')
    assert.doesNotMatch(res.out, /Done:/)
  })

  if (sh.name === 'deploy.sh') {
    // an interrupt (SIGTERM) right after prepare committed: the EXIT path still revokes
    t('an interrupt right after prepare still attempts the revoke', () => {
      const res = sh.run(['DEV'], { env: { FAKE_NODE_KILL_PARENT: 'prepare' } })
      assert.notEqual(res.code, 0, res.out)
      assert.ok(at(res.calls, 'node scripts/migrate.mjs close') > at(res.calls, 'node scripts/migrate.mjs prepare'), res.calls.join('\n'))
      assert.equal(at(res.calls, 'databricks apps deploy'), -1)
    })
  }

  t('a failed smoke still closes the hand-off, then fails', () => {
    const res = sh.run(['DEV'], { env: { FAKE_NPM_FAIL: 'smoke' } })
    assert.notEqual(res.code, 0, res.out)
    assert.ok(at(res.calls, 'node scripts/migrate.mjs up') > at(res.calls, 'npm run smoke'), res.calls.join('\n'))
    assert.match(res.out, /smoke/i)
    assert.doesNotMatch(res.out, /Done:/)
  })

  t('without node it fails before anything is deployed (the build needs Node 22), naming the setup guide', () => {
    const res = sh.run(['DEV'], { node: false })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'node '), -1)
    assert.equal(at(res.calls, 'databricks bundle deploy'), -1, 'nothing may be deployed without Node')
    assert.match(res.out, /Node 22/)
    assert.match(res.out, /docs\/setup\.md/)
    assert.doesNotMatch(res.out, /Done:/)
  })

  t('no OAuth token for the smoke is a failure, not a silent pass', () => {
    const res = sh.run(['DEV'], { env: { FAKE_DB_FAIL: 'token' } })
    assert.notEqual(res.code, 0, res.out)
    assert.equal(at(res.calls, 'npm run smoke'), -1)
    assert.ok(at(res.calls, 'node scripts/migrate.mjs up') >= 0, 'the hand-off is closed even when the smoke cannot run')
    assert.match(res.out, /skip-?smoke/i)
  })
}

test('deploy.sh: clamps a negative numeric poll interval to one second', () => {
  const res = runSh(['DEV'], {
    env: { FAKE_DEPLOY_BUSY: '100000', AI_PRISM_DEPLOY_POLL_SECS: '-1', AI_PRISM_DEPLOY_WAIT_SECS: '1' },
    fakeSleep: true,
  })
  assert.notEqual(res.code, 0, res.out)
  assert.match(res.out, /still in progress after 1s/)
  assert.ok(res.calls.includes('sleep 1'), `expected a one-second clamp:\n${res.calls.join('\n')}`)
  assert.equal(at(res.calls, 'databricks apps deploy'), -1)
})

test('deploy.sh: parses a leading-zero poll interval as base 10', () => {
  const res = runSh(['DEV'], {
    env: { FAKE_DEPLOY_BUSY: '100000', AI_PRISM_DEPLOY_POLL_SECS: '08', AI_PRISM_DEPLOY_WAIT_SECS: '1' },
    fakeSleep: true,
  })
  assert.notEqual(res.code, 0, res.out)
  assert.match(res.out, /still in progress after 1s/)
  assert.ok(res.calls.includes('sleep 8'), `expected decimal interval 8:\n${res.calls.join('\n')}`)
  assert.equal(at(res.calls, 'databricks apps deploy'), -1)
})

test('deploy.sh --help documents --skip-smoke and no longer mentions the build skip', () => {
  const res = runSh(['--help'])
  assert.equal(res.code, 0, res.out)
  assert.match(res.out, /--skip-smoke/)
  assert.match(res.out, /AI_PRISM_SKIP_SMOKE/)
  assert.doesNotMatch(res.out, /skip-?build/i)
  assert.doesNotMatch(res.out, /AI_PRISM_SKIP_BUILD/)
  assert.match(res.out, /docs\/setup\.md/)
  assert.equal(res.calls.length, 0, '--help must not call anything')
})

// ---- QA round 2: the real prepare commits, then node reports failure ------------
// The fake node runs the REAL scripts/migrate.mjs against a scratch database, so
// the membership really is committed before the failure the wrapper sees. Same
// local Postgres as server/schemaAiPrism.test.js (skipped without one).
const PG = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(requirePgPort()),
  user: process.env.PGUSER || 'ai_prism',
  password: process.env.PGPASSWORD || 'ai_prism',
  database: process.env.PGDATABASE || 'ai_prism',
}
async function pgQuery(sql, database = PG.database) {
  const c = new pg.Client({ ...PG, database, ssl: false, connectionTimeoutMillis: 10_000 })
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
const PG_SKIP = await (async () => {
  if (!['127.0.0.1', 'localhost', '::1'].includes(PG.host) && process.env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${PG.host} is not local`
  // one retry: this file starts many wrapper processes, a busy machine can be slow to accept
  for (let attempt = 1; ; attempt++) {
    try {
      await pgQuery('SELECT 1')
      return false
    } catch (e) {
      if (attempt >= 2) return `no Postgres at ${PG.host}:${PG.port} (${e.code || e.message})`
    }
  }
})()
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
let dbSeq = 0

// deployer (database owner, CREATEROLE), app SP and owner role names are stamped
async function handoffFixture() {
  const n = `${stamp}_${++dbSeq}`
  const f = { dep: `w15w_dep_${n}`, sp: `w15w_sp_${n}`, owner: `w15w_owner_${n}`, db: `w15w_db_${n}` }
  await pgQuery(`CREATE ROLE ${f.dep} LOGIN CREATEROLE PASSWORD '${PG.password}'`)
  await pgQuery(`CREATE ROLE ${f.sp} LOGIN`)
  await pgQuery(`CREATE DATABASE ${f.db} OWNER ${f.dep}`)
  f.env = {
    REAL_NODE: process.execPath,
    REAL_PGHOST: PG.host,
    REAL_PGPORT: String(PG.port),
    REAL_PGUSER: f.dep,
    REAL_PGPASSWORD: PG.password,
    REAL_PGDATABASE: f.db,
    REAL_OWNER_ROLE: f.owner,
    FAKE_SP_ID: f.sp,
  }
  f.member = async () => (await pgQuery(`SELECT pg_has_role('${f.sp}', oid, 'MEMBER') AS m FROM pg_roles WHERE rolname = '${f.owner}'`)).rows[0]?.m ?? false
  f.drop = async () => {
    await pgQuery(`DROP DATABASE IF EXISTS ${f.db} WITH (FORCE)`).catch(() => {})
    for (const r of [f.owner, f.sp, f.dep]) await pgQuery(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
  }
  return f
}

for (const sh of SHELLS) {
  const skip = sh.skip || PG_SKIP
  test(`${sh.name}: prepare commits then reports failure → the wrapper revokes; the SP is not left a member`, { skip }, async () => {
    const f = await handoffFixture()
    try {
      const res = sh.run(['DEV'], { env: { ...f.env, FAKE_NODE_FAIL_AFTER: 'prepare' } })
      assert.notEqual(res.code, 0, res.out)
      assert.ok(at(res.calls, 'node scripts/migrate.mjs close') >= 0, `no revoke attempted:\n${res.calls.join('\n')}`)
      assert.equal(at(res.calls, 'databricks apps deploy'), -1)
      assert.equal(await f.member(), false, 'the SP is still a member of the owner role')
    } finally {
      await f.drop()
    }
  })

  test(`${sh.name}: prepare commits, then the revoke cannot run → non-zero, residual state reported`, { skip }, async () => {
    const f = await handoffFixture()
    try {
      const res = sh.run(['DEV'], { env: { ...f.env, FAKE_NODE_FAIL_AFTER: 'prepare', FAKE_NODE_FAIL: 'close', FAKE_NODE_EXIT: '1' } })
      assert.notEqual(res.code, 0, res.out)
      assert.match(res.out, /may still be open|still OPEN/)
      assert.match(res.out, /migrate\.mjs close --role/)
      assert.equal(await f.member(), true, 'precondition of this case: the membership was really committed')
    } finally {
      await f.drop()
    }
  })
}

test('CI has pwsh, so the deploy.ps1 tests never skip there', () => {
  if (!process.env.CI) return
  assert.ok(PWSH && existsSync(PWSH), 'CI must run the deploy.ps1 tests: install PowerShell 7 or set PWSH')
})

// FU-5: dev-only artifacts never ship in the app, tracked or not (the bundle syncs the working tree).
void test('databricks.yml sync excludes dev-only artifacts and still includes the build output', () => {
  const yml = readFileSync(path.join(ROOT, 'databricks.yml'), 'utf8')
  const sync = yml.match(/^sync:\n((?:[ ]+.*\n|\n)+)/m)?.[1] || ''
  const list = (key) => (sync.match(new RegExp(`^  ${key}:\\n((?:    - .*\\n)+)`, 'm'))?.[1] || '').split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  assert.deepEqual(list('include'), ['client/dist/**', 'server-dist/**'])
  const exclude = list('exclude')
  for (const p of ['.worktrees/**', '.kilobrain/**', '**/*.bak', '**/*.log', '.env*', 'agents-t*.md']) {
    assert.ok(exclude.includes(p), `sync.exclude must list ${p}; has ${exclude.join(', ')}`)
  }
})
