// sched-g-t8 grep guard: the jobs-based "bridge" of scheduled tasks is retired. No tracked file outside docs/, changelog.d/ and the migrations may name it.
// The few files below use the word for something else; each has its reason, and a new file needs one too.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

const JUSTIFIED = {
  // MCP Apps: the host side of @modelcontextprotocol/ext-apps is literally called AppBridge
  'client/src/lib/mcpAppHost.ts': 'MCP Apps AppBridge',
  'client/src/lib/mcpAppHost.test.ts': 'MCP Apps AppBridge',
  'client/src/components/McpAppFrame.tsx': 'MCP Apps AppBridge',
  'server/routes/mcpApps.ts': 'MCP Apps host bridge (a comment)',
  'client/e2e/mcp-apps.spec.mjs': 'MCP Apps host bridge',
  // the design system's "token bridges" (a CSS technique)
  'client/src/index.css': 'CSS token bridges',
  'client/src/styles/tokens.test.js': 'CSS token bridges',
  'CHANGELOG.md': 'history: a 1.x entry about CSS token bridges',
  // the CI TLS bridge between the Postgres suites and a Lakebase endpoint
  'scripts/ci/lakebase-branch.sh': 'CI TLS bridge to Lakebase',
  'scripts/ci/pg-tls-proxy.mjs': 'CI TLS bridge to Lakebase',
  'tests/lakebaseBranchScript.test.mjs': 'CI TLS bridge to Lakebase',
  // prose
  'server/docx-export.ts': 'prose: a bridge between formats',
  'server/pptxIngest.ts': 'prose: a bridge between formats',
  'client/src/components/Sidebar.tsx': 'prose: a delay that bridges a gap',
  // waterfall / "bridge" chart data
  'scripts/fixtures/chart-eval/core.json': 'the waterfall (bridge) chart fixture',
  'shared/chart/testFixtures.ts': 'the waterfall (bridge) chart fixture',
  'client/src/components/blocks/ChartBlock.test.ts': 'the waterfall (bridge) chart fixture',
  // the env-ignore test feeds the retired value
  'server/scheduler/schedulesIdentityIgnored.test.ts': 'the retired SCHEDULES_IDENTITY value as test input',
  // the migration tests name the dropped table
  'server/db/scheduleBridgesRetired.rls.test.ts': 'the migration test of 0061 (the dropped table)',
  'server/db/schedules.rls.test.ts': 'the 0054 down/up round trip drops the table 0054 up still creates',
  'server/rls.test.js': 'the policy count comment of 0061',
  // this file
  'tests/noScheduleBridge.test.mjs': 'the guard itself',
}

test('git grep -i bridge finds only the justified exceptions (outside docs/, changelog.d/ and migrations; build output excluded)', () => {
  let out = ''
  try {
    out = execFileSync('git', ['grep', '-il', 'bridge', '--', '.', ':!docs', ':!changelog.d', ':!server/migrations', ':!client/dist', ':!server-dist'], { cwd: root, encoding: 'utf8' })
  } catch (e) {
    if (e.status !== 1) throw e
  }
  const hits = out.split('\n').filter(Boolean)
  const unexpected = hits.filter((f) => !(f in JUSTIFIED))
  assert.deepEqual(unexpected, [], 'the schedules bridge is retired: remove these, or justify the word in JUSTIFIED')
})

test('every justified exception still has the word (the list does not rot)', () => {
  for (const f of Object.keys(JUSTIFIED)) {
    let n = 0
    try {
      n = execFileSync('git', ['grep', '-il', 'bridge', '--', f], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean).length
    } catch (e) {
      if (e.status !== 1) throw e
    }
    assert.equal(n, 1, `${f} no longer names a bridge: drop it from JUSTIFIED`)
  }
})

test('the retired files and routes are gone', async () => {
  const { existsSync } = await import('node:fs')
  for (const f of [
    'bundle/schedules', 'server/scheduler/spJobs.ts', 'server/scheduler/bridgeVerify.ts', 'server/scheduler/bridgeStore.ts', 'server/scheduler/dispatch.ts',
    'client/src/components/schedules/ActivationDialog.tsx', 'client/src/components/schedules/BridgeBanners.tsx',
  ]) assert.equal(existsSync(`${root}${f}`), false, `${f} must be deleted`)
  const { readFileSync } = await import('node:fs')
  const yml = readFileSync(`${root}databricks.yml`, 'utf8').replace(/#.*$/gm, '')
  assert.doesNotMatch(yml, /bundle\/schedules/, 'databricks.yml no longer syncs bundle/schedules')
  const sec = readFileSync(`${root}server/middleware/security.ts`, 'utf8')
  assert.doesNotMatch(sec, /\/api\/schedules\/(bridge|fire)/)
})
