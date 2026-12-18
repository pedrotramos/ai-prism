// The bundle side of scheduled tasks: what the bundle may grant. A static check over databricks.yml (sched-g-t8 removed the old jobs-based folder checks).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
    assert.ok(!/^workspace(\.|$)/.test(s), `${s}: a workspace scope lets the app write files in the user's home (N4)`)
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

test('the bundle no longer syncs a schedules folder or writes an activation file', () => {
  assert.ok(!/bundle\/schedules/.test(yml.replace(/#.*$/gm, '')), 'sync.include of bundle/schedules is gone')
  assert.ok(!/_app\.json/.test(read('deploy.sh')) && !/_app\.json/.test(read('deploy.ps1')), 'the deploy scripts no longer write _app.json')
  assert.ok(!/CAN_RUN/.test(read('bundle/auto_config.py')), 'auto_config no longer grants a schedules folder')
})
