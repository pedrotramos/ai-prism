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
print(f(acl, SP, lambda: set()))
acl2 = acl + [{'service_principal_name': SP, 'all_permissions': [{'permission_level': 'CAN_READ', 'inherited': True}]}]
print(f(acl2, SP, lambda: set()))
acl3 = acl + [{'service_principal_name': SP, 'all_permissions': [{'permission_level': 'CAN_EDIT', 'inherited': False}, {'permission_level': 'CAN_RUN', 'inherited': True}]}]
print(f(acl3, SP, lambda: set()))
`)
  assert.equal(out, "[]\n['CAN_READ']\n['CAN_EDIT', 'CAN_RUN']")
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

test('auto_config fails closed when it cannot read the folder ACL', () => {
  const ac = acSource()
  const start = ac.indexOf('if app_sp_client_id and "_sched_id" in globals() and _sched_id:')
  const end = ac.indexOf('# COMMAND ----------', start)
  assert.ok(start >= 0 && end > start)
  const block = ac.slice(start, end)
  const out = runPy(`
block = ${JSON.stringify(block)}
def fail_call(*args): raise RuntimeError('403')
ns = {'app_sp_client_id': 'sp-1', '_sched_id': 'folder-1', '_sched_dir': '/Workspace/schedules', '_sched_call': fail_call, '_sched_sp_levels': lambda acl, sp: []}
try: exec(block, ns)
except RuntimeError: print('refused')
else: raise AssertionError('unreadable ACL must fail closed')
`)
  assert.equal(out, 'refused')
})

const extractAll = `
import re
src = open(${JSON.stringify(root + 'bundle/auto_config.py')}, encoding='utf-8').read()
ns = {'quote': __import__('urllib.parse', fromlist=['quote']).quote}
for name in ('_sched_sp_levels', '_sched_resolve_groups'):
    m = re.search(r'^def ' + name + r'\\(.*?(?=^\\S)', src, re.S | re.M)
    assert m, 'auto_config.py has no ' + name
    exec(m.group(0), ns)
f, resolve = ns['_sched_sp_levels'], ns['_sched_resolve_groups']
SP = 'sp-1'
owner = {'user_name': 'me', 'all_permissions': [{'permission_level': 'IS_OWNER', 'inherited': False}]}
def g(name, level, inh=False): return {'group_name': name, 'all_permissions': [{'permission_level': level, 'inherited': inh}]}
`

test('a group grant the app SP gets through a group it belongs to counts, however deep; our own users CAN_RUN does not', () => {
  const out = runPy(extractAll + `
print(f([owner, g('users', 'CAN_RUN')], SP, lambda: set()))
print(f([owner, g('devs', 'CAN_EDIT')], SP, lambda: {'devs'}))
print(f([owner, g('Devs', 'CAN_EDIT')], SP, lambda: {'devs'}))
print(f([owner, g('devs', 'CAN_EDIT')], SP, lambda: {'other'}))
print(f([owner, g('admins', 'CAN_MANAGE', True)], SP, lambda: {'admins'}))
print(f([owner, g('users', 'CAN_EDIT')], SP, lambda: {'users'}))
print(f([owner, g('users', 'CAN_RUN')], SP, lambda: set()))
`)
  assert.equal(out, "[]\n['CAN_EDIT']\n['CAN_EDIT']\n[]\n['CAN_MANAGE']\n['CAN_EDIT']\n[]")
})

test('membership that cannot be resolved fails; so does a malformed or empty ACL', () => {
  const out = runPy(extractAll + `
def boom(): raise RuntimeError('scim 403')
for label, acl, grp in [('unresolvable', [owner, g('devs', 'CAN_RUN')], boom), ('no resolver', [owner, g('devs', 'CAN_RUN')], None), ('empty', [], lambda: set()),
                        ('not a list', None, lambda: set()), ('entry not a dict', [owner, 'x'], lambda: set()), ('no perms', [owner, {'group_name': 'a'}], lambda: set()),
                        ('perms not a list', [owner, {'group_name': 'a', 'all_permissions': 3}], lambda: set())]:
    try: f(acl, SP, grp)
    except Exception: print(label, 'refused')
    else: print(label, 'ACCEPTED')
`)
  assert.ok(!/ACCEPTED/.test(out), out)
  assert.equal(out.split('\n').length, 7)
})

test('the group resolver walks the groups of groups and fails on anything it cannot read', () => {
  const out = runPy(extractAll + `
tree = {'g1': {'groups': [{'value': 'g2', 'display': 'parent'}]}, 'g2': {'groups': [{'value': 'g1', 'display': 'child'}]}}
def call_ok(method, path, body=None):
    if 'ServicePrincipals' in path: return {'Resources': [{'id': '5', 'groups': [{'value': 'g1', 'display': 'child'}]}]}
    return tree[path.split('/Groups/')[1].split('?')[0]]
ns['_sched_call'] = call_ok
print(sorted(resolve(SP)))
def call_none(method, path, body=None): return {'Resources': []}
ns['_sched_call'] = call_none
try: resolve(SP)
except Exception: print('no such SP refused')
def call_bad(method, path, body=None):
    if 'ServicePrincipals' in path: return {'Resources': [{'id': '5', 'groups': [{'display': 'x'}]}]}
ns['_sched_call'] = call_bad
try: resolve(SP)
except Exception: print('malformed group refused')
`)
  assert.equal(out, "['child', 'parent']\nno such SP refused\nmalformed group refused")
})

test('an unknown SP id or folder id also fails the job (absence cannot be established)', () => {
  const ac = acSource()
  const start = ac.indexOf('if app_sp_client_id and "_sched_id" in globals() and _sched_id:')
  const end = ac.indexOf('# COMMAND ----------', start)
  const out = runPy(`
block = ${JSON.stringify(ac.slice(start, end))}
for ns in ({'app_sp_client_id': '', '_sched_id': 'f'}, {'app_sp_client_id': 'sp', '_sched_id': None}, {'app_sp_client_id': 'sp'}):
    ns.update({'_sched_dir': '/x', '_sched_call': lambda *a, **k: {}, '_sched_sp_levels': lambda *a: [], '_sched_resolve_groups': lambda sp: set()})
    try: exec(block, ns)
    except RuntimeError: print('refused')
    else: print('ACCEPTED')
`)
  assert.equal(out, 'refused\nrefused\nrefused')
})

test('a users grant above CAN_RUN is caught even when SCIM omits implicit membership', () => {
  const out = runPy(extractAll + `
for level in ('CAN_EDIT', 'CAN_MANAGE'):
    print(f([owner, g('users', level)], SP, lambda: set()))
`)
  assert.equal(out, "['CAN_EDIT']\n['CAN_MANAGE']")
})

test('an unknown nonempty SP id is refused even with only the users CAN_RUN exception', () => {
  const ac = acSource()
  const start = ac.indexOf('if app_sp_client_id and "_sched_id" in globals() and _sched_id:')
  const end = ac.indexOf('# COMMAND ----------', start)
  const out = runPy(extractAll + `
block = ${JSON.stringify(ac.slice(start, end))}
def call(method, path, body=None):
    if '/permissions/directories/' in path:
        return {'access_control_list': [owner, g('users', 'CAN_RUN')]}
    if 'ServicePrincipals' in path:
        return {'Resources': []}
    raise AssertionError(path)
ns.update({'app_sp_client_id': 'unknown-sp', '_sched_id': 'folder-1', '_sched_dir': '/Workspace/schedules', '_sched_call': call})
try: exec(block, ns)
except Exception: print('refused')
else: print('accepted')
`)
  assert.equal(out, 'refused')
})

test('a folder ACL entry with empty all_permissions is malformed and refused', () => {
  const out = runPy(extractAll + `
try: f([owner, {'service_principal_name': SP, 'all_permissions': []}], SP, lambda: set())
except Exception: print('refused')
else: print('accepted')
`)
  assert.equal(out, 'refused')
})

test('a folder ACL entry without exactly one principal, or with a non-list or non-string permission, is refused; users CAN_RUN plus anything else counts', () => {
  const out = runPy(extractAll + `
P = [{'permission_level': 'CAN_RUN', 'inherited': False}]
bad = {'no principal': {'all_permissions': P}, 'two principals': {'user_name': 'a', 'group_name': 'b', 'all_permissions': P},
       'empty principal': {'user_name': '', 'all_permissions': P}, 'perms not a list': {'user_name': 'a', 'all_permissions': 'x'},
       'perm not a dict': {'user_name': 'a', 'all_permissions': ['CAN_RUN']}, 'level not a string': {'user_name': 'a', 'all_permissions': [{'permission_level': 3}]}}
for label, e in bad.items():
    try: f([owner, e], SP, lambda: set())
    except Exception: print(label, 'refused')
    else: print(label, 'ACCEPTED')
print(f([owner, {'group_name': 'users', 'all_permissions': [{'permission_level': 'CAN_RUN'}, {'permission_level': 'CAN_READ'}]}], SP, lambda: set()))
`)
  assert.ok(!/ACCEPTED/.test(out), out)
  assert.equal(out.split('\n').length, 7)
  assert.ok(out.endsWith("['CAN_RUN', 'CAN_READ']"), out)
})

// sched-t8: deploy wiring (design 14.5 item 1, 7.1). The activation link and the flag reach the app only if they are declared here.
const appYaml = read('app.yaml')
const live = (t) => t.replace(/^\s*#.*$/gm, '')

test('the activation path reaches the app through _app.json (synced source), not through config.env, which does not reach the runtime', () => {
  assert.ok(!/^\s*-\s*name:\s*SCHEDULES_ACTIVATE_PATH/m.test(live(yml)), 'databricks.yml config.env is not relied on')
  const sh = read('deploy.sh')
  const ps = read('deploy.ps1')
  // both scripts write the resolved files root + /bundle/schedules/activate (no extension) into _app.json, before bundle deploy
  assert.ok(/SCHEDULES_ACTIVATE_PATH/.test(sh) && /\/bundle\/schedules\/activate'/.test(sh), 'deploy.sh writes it')
  assert.ok(sh.indexOf('SCHEDULES_ACTIVATE_PATH') < sh.indexOf('databricks bundle deploy'), 'deploy.sh writes it before deploying')
  assert.ok(/workspace'\]\['file_path'\]/.test(sh), 'deploy.sh takes the root from the bundle summary')
  assert.ok(/SCHEDULES_ACTIVATE_PATH/.test(ps) && /\/bundle\/schedules\/activate'/.test(ps), 'deploy.ps1 writes it')
  assert.ok(ps.indexOf('SCHEDULES_ACTIVATE_PATH') < ps.indexOf('Invoke-Db bundle deploy'), 'deploy.ps1 writes it before deploying')
  assert.ok(/workspace\.file_path/.test(ps))
  assert.ok(/SCHEDULES_ACTIVATE_PATH/.test(read('Install AI Prism.py')), 'the installer documents that deploy.sh adds it')
  assert.ok(existsSync(`${root}bundle/schedules/activate.ipynb`), 'the path names a notebook that is synced')
})

test('app.yaml documents SCHEDULES_ENABLED with its default (off) and the activation path is not set there', () => {
  assert.ok(/#\s*-\s*name:\s*SCHEDULES_ENABLED\s*\n\s*#\s*value:\s*'1'/.test(appYaml), 'a commented SCHEDULES_ENABLED line with value 1, like AGENTS_ENABLED')
  assert.ok(!/^\s*-\s*name:\s*SCHEDULES_ENABLED/m.test(appYaml), 'off by default: the live line is not present')
  assert.ok(/docs\/schedules\.md/.test(appYaml))
  assert.ok(!/^\s*-\s*name:\s*SCHEDULES_ACTIVATE_PATH/m.test(appYaml), 'the path comes from the bundle, never hardcoded here')
})

test('the scopes lint still passes with the new config.env', () => {
  const scopes = userApiScopes(yml)
  assert.ok(scopes.length >= 8)
  for (const s of scopes) assert.ok(!/^workspace(\.|$)|^jobs|^all-apis$/.test(s), s)
})
