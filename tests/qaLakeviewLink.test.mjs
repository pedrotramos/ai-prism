import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../databricks.yml', import.meta.url)
const bundle = readFileSync(fileURLToPath(root), 'utf8')

// The bundle creates the telemetry dashboard as a DRAFT (bundle/auto_config.py only
// publishes the cost dashboard), so the documented draft route is the right link.
test('alert descriptions use the documented Lakeview draft dashboard route', () => {
  const documentedDraftUrl =
    /\$\{workspace\.host\}\/sql\/dashboardsv3\/\$\{resources\.dashboards\.ai_prism_telemetry\.id\}/g
  assert.equal((bundle.match(documentedDraftUrl) || []).length, 2)
})
