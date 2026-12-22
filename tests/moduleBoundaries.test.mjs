// RS-15: the server module rules (design-2-1 §2.1, CONTRIBUTING "Server module map"), checked on the
// real import graph of server/**:
//   R1 a domain imports another domain only through server/domains/<d>/index.ts;
//   R2 core (everything under server/ outside server/domains/) imports no domain.
// Today's violations live in tests/fixtures/moduleBoundaries.allowlist.json. It is a ratchet: a NEW
// violation fails the test, and so does an allowlisted entry that no longer exists, so the list can only
// shrink. Fix a violation, then delete its line (UPDATE_MODULE_BOUNDARIES=1 rewrites the file; use it
// only to REMOVE entries, never to add one).
// Scope: non-test source files. The cross-cutting suites (server/isolation*.test.js, server/rls.test.js,
// *.rls.test.ts) legitimately reach across domains and stay out of scope. Type-only imports count.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = path.join(ROOT, 'server')
const ALLOWLIST = path.join(ROOT, 'tests', 'fixtures', 'moduleBoundaries.allowlist.json')
const SRC = /\.(ts|tsx|js|mjs|cjs)$/
const TEST = /\.(test|spec)\.|[/\\]__fixtures__[/\\]|\.pg\.test\./

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (SRC.test(name) && !TEST.test(p)) out.push(p)
  }
  return out
}

// `from '...'`, bare `import '...'`, `import('...')`, `export ... from '...'`; comments are stripped first.
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g
function specifiers(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
  const out = []
  for (const m of code.matchAll(SPEC)) out.push(m[2])
  return out
}

function resolve(from, spec) {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(from), spec)
  const cands = [base, base.replace(/\.js$/, '.ts'), base.replace(/\.m?js$/, '.mjs'), `${base}.ts`, `${base}.js`, path.join(base, 'index.ts')]
  return cands.find((c) => existsSync(c) && statSync(c).isFile()) ?? null
}

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')
const domainOf = (p) => {
  const m = rel(p).match(/^server\/domains\/([^/]+)\//)
  return m ? m[1] : null
}

function findViolations() {
  const found = new Set()
  for (const file of walk(SERVER)) {
    const from = domainOf(file)
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      const target = resolve(file, spec)
      if (!target || !rel(target).startsWith('server/')) continue
      const to = domainOf(target)
      if (!to) continue
      if (from === null) found.add(`core-imports-domain | ${rel(file)} -> ${rel(target)}`)
      else if (from !== to && rel(target) !== `server/domains/${to}/index.ts`) found.add(`domain-deep-import | ${rel(file)} -> ${rel(target)}`)
    }
  }
  return [...found].sort()
}

void test('the module rules hold, except for the allowlisted violations (which can only shrink)', () => {
  const allowed = JSON.parse(readFileSync(ALLOWLIST, 'utf8')).violations
  const found = findViolations()
  if (process.env.UPDATE_MODULE_BOUNDARIES === '1') {
    writeFileSync(ALLOWLIST, JSON.stringify({ violations: found.filter((v) => allowed.includes(v)) }, null, 2) + '\n')
    return
  }
  const fresh = found.filter((v) => !allowed.includes(v))
  const stale = allowed.filter((v) => !found.includes(v))
  assert.deepEqual(fresh, [], `new module-boundary violations (import through domains/<d>/index.ts, or keep core free of domains):\n${fresh.join('\n')}`)
  assert.deepEqual(stale, [], `allowlisted violations that no longer exist: delete these lines from tests/fixtures/moduleBoundaries.allowlist.json (UPDATE_MODULE_BOUNDARIES=1 does it):\n${stale.join('\n')}`)
  assert.deepEqual(allowed, [...allowed].sort(), 'the allowlist is kept sorted')
})

void test('the checker sees the graph (guards against a vacuous pass)', () => {
  const files = walk(SERVER)
  assert.ok(files.length > 300, `only ${files.length} source files scanned`)
  assert.ok(files.some((f) => domainOf(f) === 'chat'))
  assert.deepEqual(specifiers("import a from './x.ts'\nconst b = await import('../y.ts')\nexport { c } from \"./z.ts\"\n// import q from './no.ts'"), ['./x.ts', '../y.ts', './z.ts'])
})
