// Advisory-lock keys: one registry (server/lockKeys.ts), checked two ways.
//
//   1. runtime: every key exported by lockKeys.ts is distinct, compared as a BigInt (a number and a BigInt of the same
//      value, a negative, a parenthesised or exponent literal all collapse to one value before the comparison);
//   2. source: no other file in server/ takes an advisory lock with anything but a key imported from lockKeys.ts
//      (a literal, a local const, arithmetic, a template interpolation all fail). Hash-derived keys come from a
//      helper that lockKeys.ts exports.
//
// Two lock calls that share a key skip each other (the try-variant returns false for the second caller), so one
// silently never runs while the other holds it. The share sweep used to share 0x41505234 ("APR4") with the agent
// scheduler claim.
//
//   node --test server/retentionLockKeys.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as lockKeys from './lockKeys.ts'
import { RETENTION_LOCK_KEY, EPHEMERAL_LOCK_KEY, SHARE_SWEEP_LOCK_KEY } from './retention.ts'
import { MIGRATION_LOCK_KEY } from './db/migrate.ts'

const SERVER = path.dirname(fileURLToPath(import.meta.url))
// migrate, retention x3, agent scheduler, bootstrap audit
const MIN_EXPECTED = 6

// ---- 1. runtime distinctness ------------------------------------------------------------------------------------------

function duplicateKeys(keys: Record<string, number | bigint>): string[] {
  const seen = new Map<bigint, string>()
  const dups: string[] = []
  for (const [name, raw] of Object.entries(keys)) {
    assert.ok(typeof raw === 'bigint' || Number.isInteger(raw), `${name} is not an integer`)
    const value = BigInt(raw)
    assert.ok(value >= -(2n ** 63n) && value < 2n ** 63n, `${name} does not fit a Postgres bigint`)
    const prev = seen.get(value)
    if (prev) dups.push(`lock key ${value} is shared by ${prev} and ${name}`)
    else seen.set(value, name)
  }
  return dups
}

test('every key in lockKeys.ts is distinct, and there are at least as many as today', () => {
  const keys = lockKeys.LOCK_KEYS
  assert.ok(Object.keys(keys).length >= MIN_EXPECTED, `only ${Object.keys(keys).length} keys; one was dropped`)
  assert.deepEqual(duplicateKeys(keys), [])
})

test('every exported *_LOCK_KEY constant of lockKeys.ts is in LOCK_KEYS (none is left out of the check)', () => {
  const exported = Object.entries(lockKeys).filter(([n]) => /_LOCK_KEY$/.test(n))
  assert.ok(exported.length >= MIN_EXPECTED)
  assert.deepEqual(
    exported.map(([n, v]) => [n, BigInt(v as number)]).sort(),
    Object.entries(lockKeys.LOCK_KEYS).map(([n, v]) => [n, BigInt(v)]).sort()
  )
})

test('duplicateKeys compares values: negative, BigInt, parenthesised and exponent forms (QA r2 bypasses)', () => {
  assert.equal(duplicateKeys({ FIRST_LOCK_KEY: -1, SECOND_LOCK_KEY: -1 }).length, 1)
  assert.equal(duplicateKeys({ BASE_LOCK_KEY: 1095782965, BIGINT_LOCK_KEY: 0x41505235n }).length, 1)
  assert.equal(duplicateKeys({ BASE_LOCK_KEY: 0x41505235, PAREN_LOCK_KEY: (1095782965) }).length, 1)
  assert.equal(duplicateKeys({ BASE_LOCK_KEY: 1095782965, EXPONENT_LOCK_KEY: 1.095782965e9 }).length, 1)
  assert.deepEqual(duplicateKeys({ A_LOCK_KEY: 1, B_LOCK_KEY: 2, C_LOCK_KEY: -1 }), [])
})

test('every key keeps its value; the old export names still resolve to them; the share sweep is "APR5"', () => {
  assert.equal(lockKeys.MIGRATION_LOCK_KEY, 0x41505231)
  assert.equal(lockKeys.RETENTION_LOCK_KEY, 0x41505232)
  assert.equal(lockKeys.EPHEMERAL_LOCK_KEY, 0x41505233)
  assert.equal(lockKeys.AGENT_SCHEDULER_LOCK_KEY, 0x41505234)
  assert.equal(lockKeys.SHARE_SWEEP_LOCK_KEY, 0x41505235)
  assert.equal(lockKeys.BOOTSTRAP_AUDIT_LOCK_KEY, 0x41495052_0817)
  assert.equal(MIGRATION_LOCK_KEY, lockKeys.MIGRATION_LOCK_KEY)
  assert.equal(RETENTION_LOCK_KEY, lockKeys.RETENTION_LOCK_KEY)
  assert.equal(EPHEMERAL_LOCK_KEY, lockKeys.EPHEMERAL_LOCK_KEY)
  assert.equal(SHARE_SWEEP_LOCK_KEY, 0x41505235)
})

test('hash-derived locks: documented names, distinct namespaces, same strings as before', () => {
  assert.equal(lockKeys.agentsLockName('a@b.c'), 'agents:a@b.c')
  assert.equal(lockKeys.MODEL_CATALOG_REMOVE_LOCK_NAME, 'ai_prism.model_catalog_overrides.remove')
  assert.ok(!lockKeys.MODEL_CATALOG_REMOVE_LOCK_NAME.startsWith('agents:'))
  assert.notEqual(lockKeys.agentsLockName('x'), lockKeys.agentsLockName('y'))
})

// ---- 2. source guard --------------------------------------------------------------------------------------------------

type Src = { where: string; text: string }

// Comments are not code: every comment is blanked (newlines kept, so offsets and lines hold), and the code before and
// after it on the same line is still scanned. A small scanner, not a regex: a comment opener inside a string
// ('a/*b', "x--y") is not a comment. Strings are kept as they are, since the SQL of a lock call lives in one.
// `sql` files use `--` line comments; the rest use `//`. ' and " end at a newline; a backtick string may span lines.
function code(text: string, sql = false): string {
  let out = ''
  let i = 0
  let quote = ''
  while (i < text.length) {
    const ch = text[i]!
    const two = text.slice(i, i + 2)
    if (quote) {
      out += ch
      if (ch === '\\' && !sql && i + 1 < text.length) out += text[++i]!
      else if (ch === quote) quote = ''
      else if (ch === '\n' && quote !== '`') quote = ''
      i++
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2)
      const stop = end < 0 ? text.length : end + 2
      out += text.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
    } else if (two === (sql ? '--' : '//')) {
      while (i < text.length && text[i] !== '\n') (out += ' '), i++
    } else {
      if (ch === "'" || ch === '"' || (ch === '`' && !sql)) quote = ch
      out += ch
      i++
    }
  }
  return out
}

const ANY_LOCK_CALL = /pg_(?:try_)?advisory_(?:xact_)?(?:un)?lock\w*/gi
// the one allowed shape: the call takes $1 (or the hash of $1), and the query's parameter is `[IDENT]` / `[IDENT(...)]`
const ALLOWED_CALL =
  /pg_(?:try_)?advisory_(?:xact_)?(?:un)?lock\(\s*(?:\$1|hashtextextended\(\s*\$1\s*,\s*0\s*\))\s*\)[^`'"]*[`'"]\s*,\s*\[\s*([A-Za-z_$][\w$]*)\s*(?:\([^\]]*\))?\s*\]/gi
const LOCKKEYS_IMPORT = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"](?:\.\.?\/)+(?:[\w.-]+\/)*lockKeys(?:\.ts|\.js)?['"]/g

function importedFromLockKeys(text: string): Set<string> {
  const names = new Set<string>()
  for (const m of text.matchAll(LOCKKEYS_IMPORT)) {
    for (const part of m[1]!.split(',')) {
      const local = part.trim().split(/\s+as\s+/).pop()!.trim()
      if (local) names.add(local)
    }
  }
  return names
}

function lockCallViolations(files: Src[]): string[] {
  const out: string[] = []
  for (const f of files) {
    if (path.basename(f.where) === 'lockKeys.ts') continue
    const text = code(f.text, f.where.endsWith('.sql'))
    const imported = importedFromLockKeys(text)
    const ok = new Set<number>()
    for (const m of text.matchAll(ALLOWED_CALL)) if (imported.has(m[1]!)) ok.add(m.index!)
    for (const m of text.matchAll(ANY_LOCK_CALL)) {
      if (!ok.has(m.index!)) out.push(`${f.where}: ${m[0]} must take a key imported from lockKeys.ts (not a literal, local const or expression)`)
    }
  }
  return out
}

function sourceFiles(dir: string): Src[] {
  const out: Src[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...sourceFiles(p))
    else if (/\.(ts|js|mjs|mts|cjs|sql)$/.test(e.name) && !/\.test\./.test(e.name)) {
      out.push({ where: path.relative(SERVER, p), text: fs.readFileSync(p, 'utf8') })
    }
  }
  return out
}

test('no file in server/ takes an advisory lock with a key that is not imported from lockKeys.ts', () => {
  const files = sourceFiles(SERVER)
  const callers = files.filter((f) => [...code(f.text, f.where.endsWith('.sql')).matchAll(ANY_LOCK_CALL)].length > 0)
  assert.ok(callers.length >= 4, `the guard saw only ${callers.length} files that take a lock; the pattern drifted`)
  assert.deepEqual(lockCallViolations(files), [])
})

const IMPORT = `import { OK_LOCK_KEY, lockName } from './lockKeys.ts'\n`
const bad = (body: string, header = IMPORT) => lockCallViolations([{ where: 'x.ts', text: header + body }])

test('the guard accepts imported keys and imported hash helpers, and ignores comments', () => {
  assert.deepEqual(bad("await c.query('SELECT pg_advisory_xact_lock($1)', [OK_LOCK_KEY])"), [])
  assert.deepEqual(bad('await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [OK_LOCK_KEY])'), [])
  assert.deepEqual(bad('await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockName(email)])'), [])
  assert.deepEqual(bad("import { A as OK2 } from '../lockKeys.ts'\nawait c.query('SELECT pg_advisory_unlock($1)', [OK2])"), [])
  assert.deepEqual(bad('// pg_advisory_lock(1) is mentioned here\n/* and pg_try_advisory_lock(2)\n here */\nconst x = 1'), [])
})

test('the guard rejects case-folded PostgreSQL function names', () => {
  assert.equal(bad("await c.query('SELECT PG_ADVISORY_XACT_LOCK(123)')").length, 1)
})

test('the guard scans executable code after a same-line block comment', () => {
  assert.equal(bad("/* comment */ await c.query('SELECT pg_advisory_xact_lock(123)')").length, 1)
})

function assertSourceExtensionIsGuarded(extension: string): void {
  const name = `__qa_lock_guard_${process.pid}.${extension}`
  const target = path.join(SERVER, name)
  fs.writeFileSync(target, "const q = 'SELECT pg_advisory_xact_lock(123)'\n")
  try {
    assert.ok(lockCallViolations(sourceFiles(SERVER)).some((v) => v.startsWith(name)), `${extension} was skipped`)
  } finally {
    fs.rmSync(target, { force: true })
  }
}

test('the source guard scans CommonJS server files', () => {
  assertSourceExtensionIsGuarded('cjs')
})

test('the source guard scans SQL server files', () => {
  assertSourceExtensionIsGuarded('sql')
})

test('the guard fails a literal, a local const, arithmetic, an interpolation, a foreign import, and the QA r2 value forms', () => {
  const q = (arg: string) => `await c.query('SELECT pg_try_advisory_lock($1)', [${arg}])`
  assert.equal(bad(q('0x41505235')).length, 1) // literal parameter
  assert.equal(bad('await c.query(`SELECT pg_advisory_lock(1095782965)`)').length, 1) // literal in the SQL
  assert.equal(bad('await c.query(`SELECT pg_advisory_lock(${OK_LOCK_KEY})`)').length, 1) // interpolated
  assert.equal(bad(q('OK_LOCK_KEY + 1')).length, 1) // arithmetic
  assert.equal(bad(q('LOCAL_LOCK_KEY'), '').length, 1) // not imported at all
  assert.equal(bad(`const LOCAL_LOCK_KEY = 0x41505235\n${q('LOCAL_LOCK_KEY')}`).length, 1) // local const
  assert.equal(bad(`const LOCAL_LOCK_KEY: number = 0x41505235\n${q('LOCAL_LOCK_KEY')}`).length, 1) // typed, unexported
  assert.equal(bad(`const NEG_LOCK_KEY = -1\n${q('NEG_LOCK_KEY')}`).length, 1) // negative
  assert.equal(bad(`const BIG_LOCK_KEY = 0x41505235n\n${q('BIG_LOCK_KEY')}`).length, 1) // BigInt
  assert.equal(bad(`const PAREN_LOCK_KEY = (1095782965)\n${q('PAREN_LOCK_KEY')}`).length, 1) // parenthesised
  assert.equal(bad(`const EXP_LOCK_KEY = 1.095782965e9\n${q('EXP_LOCK_KEY')}`).length, 1) // exponent
  assert.equal(bad(q('OK_LOCK_KEY'), "import { OK_LOCK_KEY } from './other.ts'\n").length, 1) // imported from elsewhere
  assert.equal(bad("await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['agents:' + email])").length, 1) // hash of a local string
  assert.equal(bad("await c.query('SELECT pg_advisory_xact_lock_shared($1)', [OK_LOCK_KEY])").length, 1) // variants are not allowed shapes
})

test('the comment scanner: a comment opener inside a string is not a comment; sql uses -- comments', () => {
  assert.equal(bad("const g = 'a/*b'; await c.query('SELECT pg_advisory_xact_lock(1)') /* x */").length, 1)
  assert.equal(lockCallViolations([{ where: 'm.sql', text: '-- pg_advisory_lock(1) in a comment\nSELECT 1;\n' }]).length, 0)
  assert.equal(lockCallViolations([{ where: 'm.sql', text: 'SELECT 1; -- ok\nSELECT pg_advisory_lock(1);\n' }]).length, 1)
})
