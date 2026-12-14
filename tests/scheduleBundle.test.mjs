// The bundle side of the scheduling bridge (design-schedules-jobs.md 5.6, 14.2, 14.3 T2 criteria 4 and 5): what the bundle may grant,
// where the bridge files are synced, how _app.json is written. Static checks over databricks.yml, the deploy scripts and the
// installer; the live checks (the SP gets 403 on the bundle folder and a home) are in the PR body.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFileSync(`${root}${p}`, 'utf8')
const yml = read('databricks.yml')

/** The entries of `user_api_scopes:` of the app resource, comments stripped. */
function userApiScopes(text) {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => /^\s+user_api_scopes:\s*$/.test(l))
  assert.ok(at >= 0, 'databricks.yml has no user_api_scopes')
  const indent = lines[at].match(/^\s*/)[0].length
  const out = []
  for (const l of lines.slice(at + 1)) {
    if (/^\s*#/.test(l) || !l.trim()) continue
    if (l.match(/^\s*/)[0].length <= indent && !/^\s*-/.test(l)) break
    const m = l.match(/^\s*-\s*([^\s#]+)/)
    if (m) out.push(m[1])
    else if (!/^\s{2,}\S/.test(l) || !/^\s*#/.test(l)) {
      if (l.match(/^\s*/)[0].length <= indent) break
    }
  }
  return out
}

test('user_api_scopes never gains a scope that would hand the app a path into the user (workspace.workspace, jobs, all-apis)', () => {
  const scopes = userApiScopes(yml)
  assert.ok(scopes.length >= 8, `parsed ${scopes.length} scopes`)
  assert.ok(scopes.includes('sql') && scopes.includes('genie'), 'the parser reads the real list')
  for (const s of scopes) {
    assert.ok(!/^workspace(\.|$)/.test(s), `${s}: a workspace scope lets the app rewrite bridge.py in the user's home (N4)`)
    assert.ok(!/^jobs(\.|:|$)/.test(s), `${s}: no Apps scope covers Jobs, and the app must never create jobs as the user`)
    assert.notEqual(s, 'all-apis')
    assert.notEqual(s, 'sandbox', 'N3 was rejected: the app would run arbitrary code as the user')
  }
})

test('the lint itself catches the scopes it forbids', () => {
  const doc = (extra) => `resources:\n  apps:\n    a:\n      user_api_scopes:\n        - sql\n        - ${extra}   # c\n      resources:\n        - name: x\n`
  assert.deepEqual(userApiScopes(doc('workspace.workspace')), ['sql', 'workspace.workspace'])
  assert.deepEqual(userApiScopes(doc('jobs')), ['sql', 'jobs'])
})

test('the bridge folder is synced to the workspace and is never /Workspace/Shared', () => {
  assert.ok(/^sync:\s*$/m.test(yml), 'databricks.yml has a top-level sync block')
  assert.ok(/include:\s*\n(?:\s+-\s+.*\n)*?\s+-\s+bundle\/schedules\/\*/m.test(yml), 'sync.include lists bundle/schedules/*')
  assert.ok(!/\/Workspace\/Shared/.test(yml.replace(/#.*$/gm, '')), 'no live reference to /Workspace/Shared')
  for (const f of ['bridge.py', 'activation.py', 'activate.ipynb', 'deactivate.ipynb']) assert.ok(existsSync(`${root}bundle/schedules/${f}`), f)
})

test('the folder grants the users run rights through the post-deploy step, and never the app SP', () => {
  const ac = read('bundle/auto_config.py')
  assert.ok(/schedules/.test(ac) && /CAN_RUN/.test(ac), 'auto_config sets CAN_RUN on the schedules folder')
  const at = ac.lastIndexOf('"permission_level": "CAN_RUN"')
  assert.ok(at > 0, 'the grant call is in the file')
  const grants = ac.slice(at - 400, at + 200)
  assert.ok(/group_name['"]?\s*[:=]\s*['"]users/.test(grants), 'the grant is to the users group')
  assert.ok(!/app_sp_client_id|service_principal_name/.test(grants), 'the app SP is not in that grant')
})

test('deploy.sh and deploy.ps1 write bundle/schedules/_app.json with APP_NAME before the bundle deploy', () => {
  const sh = read('deploy.sh')
  const ps = read('deploy.ps1')
  assert.ok(/_app\.json/.test(sh) && /APP_NAME/.test(sh))
  assert.ok(sh.indexOf('_app.json') < sh.indexOf('databricks bundle deploy'), 'deploy.sh writes it before deploying')
  assert.ok(/_app\.json/.test(ps) && /APP_NAME/.test(ps))
  assert.ok(ps.indexOf('_app.json') < ps.indexOf('Invoke-Db bundle deploy'), 'deploy.ps1 writes it before deploying')
  assert.ok(/_app\.json/.test(read('Install AI Prism.py')), 'the notebook installer writes it too')
  assert.ok(/schedules\/_app\.json/.test(read('.gitignore')), 'the generated file is not committed')
})

// design 14.4 item 5: the folder step also asserts the app SP holds NO permission on the folder and fails the job loudly if it does.
import { spawnSync } from 'node:child_process'
const acSource = () => read('bundle/auto_config.py')
function runPy(code) {
  const r = spawnSync('python3', ['-I', '-c', code], { encoding: 'utf8' })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  return r.stdout.trim()
}
const extract = `
import re
src = open(${JSON.stringify(root + 'bundle/auto_config.py')}, encoding='utf-8').read()
m = re.search(r'^def _sched_sp_levels\\(.*?(?=^\\S)', src, re.S | re.M)
assert m, 'auto_config.py has no _sched_sp_levels'
ns = {}
exec(m.group(0), ns)
f = ns['_sched_sp_levels']
SP = 'sp-1'
`

test('auto_config reads the folder ACL and finds every level the app SP holds, direct or inherited', () => {
  const out = runPy(extract + `
acl = [
  {'user_name': 'me', 'all_permissions': [{'permission_level': 'IS_OWNER', 'inherited': False}]},
  {'group_name': 'users', 'all_permissions': [{'permission_level': 'CAN_RUN', 'inherited': False}]},
]
print(f(acl, SP))
acl2 = acl + [{'service_principal_name': SP, 'all_permissions': [{'permission_level': 'CAN_READ', 'inherited': True}]}]
print(f(acl2, SP))
acl3 = acl + [{'service_principal_name': SP, 'all_permissions': [{'permission_level': 'CAN_EDIT', 'inherited': False}, {'permission_level': 'CAN_RUN', 'inherited': True}]}]
print(f(acl3, SP))
print(f(acl3, ''))
print(f([], SP))
`)
  assert.equal(out, "[]\n['CAN_READ']\n['CAN_EDIT', 'CAN_RUN']\n[]\n[]")
})

test('auto_config fails the job loudly when the app SP has any permission on the folder, outside the non-fatal grant', () => {
  const ac = acSource()
  const at = ac.indexOf('_sched_sp_levels(')
  assert.ok(at > 0)
  const tail = ac.slice(ac.indexOf('def _sched_sp_levels'))
  assert.ok(/raise RuntimeError\(/.test(tail.slice(0, 2500)), 'a RuntimeError is raised when the SP is on the folder')
  assert.ok(/permissions\/directories\/\{_sched_id\}/.test(tail), 'the ACL is read back from the folder')
  // the raise must not sit inside the grant's `try: ... except Exception` that only warns
  const grant = ac.slice(ac.indexOf('try:\n    _sched_id'), ac.indexOf('except Exception as e:  # non-fatal'))
  assert.ok(!/raise RuntimeError/.test(grant), 'the assertion is not swallowed by the non-fatal grant')
})
