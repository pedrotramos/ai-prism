// Static gate for `${resources.<type>.<key>.<field>}` references in databricks.yml.
//
// Why: `${resources.dashboards.<key>.url}` passed `databricks bundle validate`
// but failed `bundle deploy` on a fresh install, on CLI v1.19.0 in BOTH engines
// (direct: "cannot resolve"; terraform: `Unsupported attribute "url"`). Validate
// does not resolve references to output-only fields, so only a plan/deploy sees it.
//
// What this CAN catch offline: any reference to a (type, field) pair that has not
// been proven to resolve, and references to resource keys that do not exist.
// What it CANNOT catch: a new field that is valid for the CLI but not on the
// allowlist (false positive: prove it with `databricks bundle plan` against a
// workspace, in both engines, then add it below), or a field that is allowlisted
// but breaks in a future CLI. CI's `bundle-validate` job also runs `bundle plan`
// when workspace credentials exist; without them this allowlist is the only gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = readFileSync(path.join(ROOT, 'databricks.yml'), 'utf8')

// Fields proven to resolve with `bundle plan`/`deploy` on CLI v1.19.0, both engines.
export const ALLOWED_FIELDS = {
  sql_warehouses: ['id'],
  dashboards: ['id'],
  apps: ['service_principal_client_id'],
  postgres_projects: ['project_id'],
  postgres_endpoints: ['status.hosts.host'],
}

/** Every `${resources.a.b.c...}` reference, with its 1-based line. */
export function resourceRefs(yml) {
  const out = []
  yml.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/\$\{resources\.([A-Za-z_]\w*)\.([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)\}/g)) {
      out.push({ line: i + 1, type: m[1], key: m[2], field: m[3].replace(/^\./, '') })
    }
  })
  return out
}

/** Resource keys declared under the top-level `resources:` block, by type. */
export function declaredResources(yml) {
  const out = {}
  const block = yml.match(/^resources:\n((?: {2,}.*\n|\s*\n)+)/m)
  if (!block) return out
  let type = null
  for (const line of block[1].split('\n')) {
    const t = line.match(/^ {2}(\w+):\s*$/)
    if (t) {
      type = t[1]
      out[type] = new Set()
      continue
    }
    const k = line.match(/^ {4}(\w+):\s*$/)
    if (type && k) out[type].add(k[1])
  }
  return out
}

test('every ${resources.*} reference uses an allowlisted, resolvable field', () => {
  const refs = resourceRefs(BUNDLE)
  assert.ok(refs.length > 0, 'expected databricks.yml to contain resource references')
  const bad = refs.filter((r) => !(ALLOWED_FIELDS[r.type] || []).includes(r.field))
  assert.deepEqual(
    bad.map((r) => `databricks.yml:${r.line} \${resources.${r.type}.${r.key}.${r.field}}`),
    [],
    'unsupported interpolation: validate passes but plan/deploy fails. ' +
      'Use an allowlisted field (e.g. dashboards: build the URL from ${workspace.host}/sql/dashboardsv3/<id>).',
  )
})

test('every ${resources.*} reference points at a declared resource', () => {
  const declared = declaredResources(BUNDLE)
  const missing = resourceRefs(BUNDLE).filter((r) => !declared[r.type]?.has(r.key))
  assert.deepEqual(
    missing.map((r) => `databricks.yml:${r.line} ${r.type}.${r.key}`),
    [],
  )
})

test('the checker flags the reference that broke the fresh install', () => {
  const refs = resourceRefs('x: ${resources.dashboards.ai_prism_telemetry.url}')
  assert.equal(refs.length, 1)
  assert.ok(!ALLOWED_FIELDS[refs[0].type].includes(refs[0].field))
})
